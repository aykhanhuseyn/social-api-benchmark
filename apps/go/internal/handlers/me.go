package handlers

import (
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"socialapi/internal/auth"
	"socialapi/internal/httpx"
	"socialapi/internal/model"
	"socialapi/internal/pdf"
)

func userCacheKey(id int64) string { return "cache:user:" + strconv.FormatInt(id, 10) }

func (a *API) getMe(w http.ResponseWriter, r *http.Request, uid int64) error {
	me, err := a.loadMe(r.Context(), `SELECT `+meCols+` FROM users WHERE id = $1`, uid)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, me)
}

type patchMeReq struct {
	DisplayName *string `json:"display_name"`
	Bio         *string `json:"bio"`
}

func (a *API) patchMe(w http.ResponseWriter, r *http.Request, uid int64) error {
	var req patchMeReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	var display, bio *string
	if req.DisplayName != nil {
		v, err := text(*req.DisplayName, 1, 50, "display_name")
		if err != nil {
			return err
		}
		display = &v
	}
	if req.Bio != nil {
		v, err := text(*req.Bio, 0, 280, "bio")
		if err != nil {
			return err
		}
		bio = &v
	}
	ctx := r.Context()
	me, err := a.loadMe(ctx,
		`UPDATE users SET display_name = COALESCE($2, display_name), bio = COALESCE($3, bio) WHERE id = $1 RETURNING `+meCols,
		uid, display, bio)
	if err != nil {
		return err
	}
	a.cache.Del(ctx, userCacheKey(uid))
	return httpx.JSON(w, http.StatusOK, me)
}

type passwordReq struct {
	CurrentPassword *string `json:"current_password"`
	NewPassword     *string `json:"new_password"`
}

func (a *API) changePassword(w http.ResponseWriter, r *http.Request, uid int64) error {
	var req passwordReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	if req.CurrentPassword == nil {
		return httpx.BadRequest("current_password is required")
	}
	if !validPassword(req.NewPassword) {
		return httpx.BadRequest("new_password must be 8..72 characters")
	}
	ctx := r.Context()
	var hash string
	err := a.db.QueryRow(ctx, `SELECT password_hash FROM users WHERE id = $1`, uid).Scan(&hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound("user not found")
	}
	if err != nil {
		return err
	}
	if !auth.CheckPassword(hash, *req.CurrentPassword) {
		return httpx.Forbidden("current password is wrong")
	}
	newHash, err := auth.HashPassword(*req.NewPassword)
	if err != nil {
		return err
	}
	if _, err := a.db.Exec(ctx, `UPDATE users SET password_hash = $2 WHERE id = $1`, uid, newHash); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) myBookmarks(w http.ResponseWriter, r *http.Request, uid int64) error {
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlMyBookmarks, uid, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) myLikes(w http.ResponseWriter, r *http.Request, uid int64) error {
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlMyLikes, uid, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) exportPDF(w http.ResponseWriter, r *http.Request, uid int64) error {
	ctx := r.Context()
	me, err := a.loadMe(ctx, `SELECT `+meCols+` FROM users WHERE id = $1`, uid)
	if err != nil {
		return err
	}
	data := pdf.Data{
		Username:    me.Username,
		DisplayName: me.DisplayName,
		Bio:         me.Bio,
		Followers:   me.FollowerCount,
		Following:   me.FollowingCount,
		Posts:       me.PostCount,
		Generated:   model.FormatTime(time.Now()),
		Recent:      make([]pdf.Post, 0, 100),
	}
	rows, err := a.db.Query(ctx,
		`SELECT body, created_at, like_count, comment_count FROM posts WHERE user_id = $1 ORDER BY id DESC LIMIT 100`, uid)
	if err != nil {
		return err
	}
	for rows.Next() {
		var p pdf.Post
		if err := rows.Scan(&p.Body, &p.CreatedAt, &p.Likes, &p.Comments); err != nil {
			rows.Close()
			return err
		}
		data.Recent = append(data.Recent, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	var buf bytes.Buffer
	if err := pdf.Render(&buf, data); err != nil {
		return err
	}
	h := w.Header()
	h.Set("Content-Type", "application/pdf")
	h.Set("Content-Disposition", `attachment; filename="export-`+me.Username+`.pdf"`)
	h.Set("Content-Length", strconv.Itoa(buf.Len()))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
	return nil
}
