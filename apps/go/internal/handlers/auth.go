package handlers

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"socialapi/internal/auth"
	"socialapi/internal/db"
	"socialapi/internal/httpx"
	"socialapi/internal/model"
)

var emailRe = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

const (
	loginLimit  = 10
	loginWindow = 60 * time.Second
)

func validPassword(p *string) bool {
	if p == nil {
		return false
	}
	n := utf8.RuneCountInString(*p)
	return n >= 8 && n <= 72
}

type registerReq struct {
	Username    *string `json:"username"`
	Email       *string `json:"email"`
	Password    *string `json:"password"`
	DisplayName *string `json:"display_name"`
}

func (a *API) register(w http.ResponseWriter, r *http.Request) error {
	var req registerReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	if req.Username == nil || !isWord(*req.Username, 3, 30) {
		return httpx.BadRequest("username must match ^[A-Za-z0-9_]{3,30}$")
	}
	if req.Email == nil || utf8.RuneCountInString(*req.Email) > 254 || !emailRe.MatchString(*req.Email) ||
		strings.IndexByte(*req.Email, 0) >= 0 {
		return httpx.BadRequest("invalid email")
	}
	if !validPassword(req.Password) {
		return httpx.BadRequest("password must be 8..72 characters")
	}
	display := *req.Username
	if req.DisplayName != nil {
		var err error
		if display, err = text(*req.DisplayName, 1, 50, "display_name"); err != nil {
			return err
		}
	}
	hash, err := auth.HashPassword(*req.Password)
	if err != nil {
		return err
	}
	me, err := scanMe(a.db.QueryRow(r.Context(),
		`INSERT INTO users (username, email, password_hash, display_name) VALUES ($1, $2, $3, $4) RETURNING `+meCols,
		*req.Username, strings.ToLower(*req.Email), hash, display))
	if err != nil {
		if db.IsUniqueViolation(err) {
			return httpx.Conflict("username or email already taken")
		}
		return err
	}
	token, err := a.auth.Sign(me.ID)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusCreated, model.AuthResponse{Token: token, User: me})
}

// loginReq uses `any` so that a wrong JSON type (e.g. a number) is a failed
// login (401), not a bad request (SPEC §4).
type loginReq struct {
	Username any `json:"username"`
	Password any `json:"password"`
}

func (a *API) login(w http.ResponseWriter, r *http.Request) error {
	var req loginReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	// SPEC §4: a username that fails the register regex, or a password that is
	// not a 1..72 character string, is a 401 at once with no Redis or DB call.
	// This keeps rate-limit keys small and keeps junk (NUL, invalid UTF-8) away
	// from PostgreSQL.
	username, _ := req.Username.(string)
	password, ok := req.Password.(string)
	if n := utf8.RuneCountInString(password); !isWord(username, 3, 30) || !ok || n < 1 || n > 72 {
		return httpx.Unauthorized("invalid username or password")
	}
	ctx := r.Context()

	// Rate limit first (fails open if Redis is down). username is ASCII here.
	if n, err := a.cache.Incr(ctx, "rl:login:"+strings.ToLower(username), loginWindow); err == nil && n > loginLimit {
		return httpx.RateLimited("too many login attempts")
	}

	var hash string
	me, err := scanMe(a.db.QueryRow(ctx,
		`SELECT `+meCols+`, password_hash FROM users WHERE lower(username) = lower($1)`, username), &hash)
	if errors.Is(err, pgx.ErrNoRows) {
		auth.CheckPassword(auth.DummyHash, password) // equal timing for unknown users
		return httpx.Unauthorized("invalid username or password")
	}
	if err != nil {
		return err
	}
	if !auth.CheckPassword(hash, password) {
		return httpx.Unauthorized("invalid username or password")
	}
	token, err := a.auth.Sign(me.ID)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.AuthResponse{Token: token, User: me})
}

func (a *API) refresh(w http.ResponseWriter, _ *http.Request, uid int64) error {
	token, err := a.auth.Sign(uid)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.TokenResponse{Token: token})
}
