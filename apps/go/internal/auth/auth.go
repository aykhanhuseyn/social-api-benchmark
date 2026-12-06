// Package auth implements stateless JWT (HS256 only) and bcrypt helpers.
package auth

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"

	"socialapi/internal/httpx"
)

const (
	tokenTTL   = 24 * time.Hour
	leeway     = 30 * time.Second
	bcryptCost = 10
	// bcrypt only uses the first 72 bytes; x/crypto refuses longer input, so we truncate.
	bcryptMaxBytes = 72
)

// DummyHash is compared for unknown users so login time does not leak existence.
// It is the seed hash of "password123".
const DummyHash = "$2a$10$xIxD3YB8JV3fkp9RFpNGVu0KaPXiN3mAd6hGFEKTVYsifVUoJI01y"

type Auth struct {
	secret  []byte
	parser  *jwt.Parser
	keyFunc jwt.Keyfunc
}

func New(secret []byte) *Auth {
	a := &Auth{secret: secret}
	a.parser = jwt.NewParser(
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithLeeway(leeway),
		jwt.WithExpirationRequired(),
	)
	a.keyFunc = func(*jwt.Token) (any, error) { return a.secret, nil }
	return a
}

// Sign issues a token for uid: {"sub":"<id>","iat":now,"exp":now+86400}.
func (a *Auth) Sign(uid int64) (string, error) {
	now := time.Now()
	claims := jwt.RegisteredClaims{
		Subject:   strconv.FormatInt(uid, 10),
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(now.Add(tokenTTL)),
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(a.secret)
}

// Verify checks alg (HS256 only), signature (hmac.Equal, constant time), exp
// (with leeway) and that sub is a positive int64.
func (a *Auth) Verify(token string) (int64, bool) {
	var claims jwt.RegisteredClaims
	t, err := a.parser.ParseWithClaims(token, &claims, a.keyFunc)
	if err != nil || !t.Valid {
		return 0, false
	}
	return httpx.ParseID(claims.Subject)
}

// FromRequest extracts and verifies the bearer token.
func (a *Auth) FromRequest(r *http.Request) (int64, bool) {
	h := r.Header.Get("Authorization")
	if len(h) < 8 || !strings.EqualFold(h[:7], "bearer ") {
		return 0, false
	}
	return a.Verify(strings.TrimSpace(h[7:]))
}

// Require wraps fn so it runs only with a valid token.
func (a *Auth) Require(fn httpx.AuthedFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uid, ok := a.FromRequest(r)
		if !ok {
			httpx.Error(w, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
			return
		}
		if err := fn(w, r, uid); err != nil {
			httpx.WriteErr(w, r, err)
		}
	})
}

func truncate(pw string) []byte {
	b := []byte(pw)
	if len(b) > bcryptMaxBytes {
		b = b[:bcryptMaxBytes]
	}
	return b
}

// HashPassword hashes with bcrypt cost 10.
func HashPassword(pw string) (string, error) {
	h, err := bcrypt.GenerateFromPassword(truncate(pw), bcryptCost)
	return string(h), err
}

// CheckPassword compares in constant time; it accepts $2a$ and $2b$ hashes.
func CheckPassword(hash, pw string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hash), truncate(pw)) == nil
}
