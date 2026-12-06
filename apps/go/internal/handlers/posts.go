package handlers

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"socialapi/internal/db"
	"socialapi/internal/httpx"
	"socialapi/internal/model"
)

const sqlInsertTags = `WITH t AS (
  INSERT INTO hashtags (tag) SELECT unnest($1::text[])
  ON CONFLICT (tag) DO UPDATE SET tag = EXCLUDED.tag RETURNING id
) INSERT INTO post_hashtags (post_id, hashtag_id) SELECT $2, id FROM t`

func isTagChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
}

// parseHashtags applies #([A-Za-z0-9_]{1,50}) globally (same semantics as a
// regex scan), lower-cases, de-duplicates, sorts and keeps the first 10 (SPEC §5).
func parseHashtags(s string) []string {
	var tags []string
	for i := 0; i < len(s); {
		if s[i] != '#' {
			i++
			continue
		}
		j := i + 1
		for j < len(s) && j-i-1 < 50 && isTagChar(s[j]) {
			j++
		}
		if j == i+1 {
			i++
			continue
		}
		tags = append(tags, strings.ToLower(s[i+1:j]))
		i = j
	}
	if len(tags) == 0 {
		return nil
	}
	slices.Sort(tags)
	tags = slices.Compact(tags)
	if len(tags) > 10 {
		tags = tags[:10]
	}
	return tags
}

type createPostReq struct {
	Body    *string `json:"body"`
	MediaID *int64  `json:"media_id"`
}

func (a *API) createPost(w http.ResponseWriter, r *http.Request, uid int64) error {
	var req createPostReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	body, err := requiredText(req.Body, 1, 500, "body")
	if err != nil {
		return err
	}
	if req.MediaID != nil && *req.MediaID <= 0 {
		return httpx.BadRequest("invalid media_id")
	}
	tags := parseHashtags(body)
	ctx := r.Context()

	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after commit

	if req.MediaID != nil {
		var one int
		err := tx.QueryRow(ctx, `SELECT 1 FROM media WHERE id = $1 AND user_id = $2`, *req.MediaID, uid).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.BadRequest("media_id does not belong to you")
		}
		if err != nil {
			return err
		}
	}
	var (
		id      int64
		created time.Time
	)
	if err := tx.QueryRow(ctx,
		`INSERT INTO posts (user_id, body, media_id) VALUES ($1, $2, $3) RETURNING id, created_at`,
		uid, body, req.MediaID).Scan(&id, &created); err != nil {
		return err
	}
	if len(tags) > 0 {
		if _, err := tx.Exec(ctx, sqlInsertTags, tags, id); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	p, err := a.loadPost(ctx, uid, id)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusCreated, p)
}

func (a *API) getPost(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	p, err := a.loadPost(r.Context(), uid, id)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, p)
}

// ownerError decides 404 vs 403 after a write matched no row.
func ownerError(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, sql string, id int64, what string) error {
	var one int64
	err := q.QueryRow(ctx, sql, id).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound(what + " not found")
	}
	if err != nil {
		return err
	}
	return httpx.Forbidden("not the owner")
}

type editPostReq struct {
	Body *string `json:"body"`
}

func (a *API) editPost(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var req editPostReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	body, err := requiredText(req.Body, 1, 500, "body")
	if err != nil {
		return err
	}
	tags := parseHashtags(body)
	ctx := r.Context()

	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after commit

	ct, err := tx.Exec(ctx, `UPDATE posts SET body = $2, updated_at = now() WHERE id = $1 AND user_id = $3`, id, body, uid)
	if err != nil {
		return err
	}
	if ct.RowsAffected() == 0 {
		return ownerError(ctx, tx, `SELECT user_id FROM posts WHERE id = $1`, id, "post")
	}
	if _, err := tx.Exec(ctx, `DELETE FROM post_hashtags WHERE post_id = $1`, id); err != nil {
		return err
	}
	if len(tags) > 0 {
		if _, err := tx.Exec(ctx, sqlInsertTags, tags, id); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	p, err := a.loadPost(ctx, uid, id)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, p)
}

func (a *API) deletePost(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	ct, err := a.db.Exec(ctx, `DELETE FROM posts WHERE id = $1 AND user_id = $2`, id, uid)
	if err != nil {
		return err
	}
	if ct.RowsAffected() == 0 {
		return ownerError(ctx, a.db, `SELECT user_id FROM posts WHERE id = $1`, id, "post")
	}
	return httpx.NoContent(w)
}

func (a *API) like(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after commit

	var postID int64
	err = tx.QueryRow(ctx,
		`INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING post_id`,
		uid, id).Scan(&postID)
	switch {
	case db.IsForeignKeyViolation(err):
		return httpx.NotFound("post not found")
	case errors.Is(err, pgx.ErrNoRows):
		// already liked
	case err != nil:
		return err
	default:
		if _, err := tx.Exec(ctx, `INSERT INTO notifications (user_id, actor_id, type, post_id)
SELECT p.user_id, $1, 'like', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1`, uid, id); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) unlike(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	if _, err := a.db.Exec(r.Context(), `DELETE FROM likes WHERE user_id = $1 AND post_id = $2`, uid, id); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) postLikers(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.summaryPage(r.Context(), pg.Limit, `SELECT u.id, u.username, u.display_name, u.avatar_key
FROM likes l JOIN users u ON u.id = l.user_id
WHERE l.post_id = $1 AND ($2::bigint IS NULL OR l.user_id < $2)
ORDER BY l.user_id DESC LIMIT $3`, id, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) listComments(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	rows, err := a.db.Query(r.Context(), `SELECT c.id, c.post_id, c.body, c.created_at,
       u.id, u.username, u.display_name, u.avatar_key
FROM comments c JOIN users u ON u.id = c.user_id
WHERE c.post_id = $1 AND ($2::bigint IS NULL OR c.id < $2)
ORDER BY c.id DESC LIMIT $3`, id, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	defer rows.Close()
	page := model.Page[model.Comment]{Items: make([]model.Comment, 0, pg.Limit)}
	for rows.Next() {
		var (
			c       model.Comment
			created time.Time
		)
		if c.Author, err = scanSummaryAfter(rows, &c.ID, &c.PostID, &c.Body, &created); err != nil {
			return err
		}
		c.CreatedAt = model.Time(created)
		page.Items = append(page.Items, c)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if n := len(page.Items); n > 0 {
		page.NextCursor = httpx.NextCursor(n, pg.Limit, page.Items[n-1].ID)
	}
	return httpx.JSON(w, http.StatusOK, page)
}

// scanSummaryAfter scans leading columns into before, then a UserSummary.
func scanSummaryAfter(row pgx.Row, before ...any) (model.UserSummary, error) {
	var (
		u   model.UserSummary
		key *string
	)
	if err := row.Scan(append(before, &u.ID, &u.Username, &u.DisplayName, &key)...); err != nil {
		return u, err
	}
	u.AvatarURL = model.AvatarURL(u.ID, key)
	return u, nil
}

type commentReq struct {
	Body *string `json:"body"`
}

func (a *API) createComment(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var req commentReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	body, err := requiredText(req.Body, 1, 300, "body")
	if err != nil {
		return err
	}
	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after commit

	// The insert returns the author summary in the same statement (no extra
	// round trip while the comment trigger holds the post row lock).
	c := model.Comment{PostID: id, Body: body}
	var created time.Time
	c.Author, err = scanSummaryAfter(tx.QueryRow(ctx, `WITH c AS (
  INSERT INTO comments (post_id, user_id, body) VALUES ($1, $2, $3) RETURNING id, created_at
)
SELECT c.id, c.created_at, u.id, u.username, u.display_name, u.avatar_key
FROM c JOIN users u ON u.id = $2`, id, uid, body), &c.ID, &created)
	if db.IsForeignKeyViolation(err) {
		return httpx.NotFound("post not found")
	}
	if err != nil {
		return err
	}
	c.CreatedAt = model.Time(created)
	if _, err := tx.Exec(ctx, `INSERT INTO notifications (user_id, actor_id, type, post_id)
SELECT p.user_id, $1, 'comment', p.id FROM posts p WHERE p.id = $2 AND p.user_id <> $1`, uid, id); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusCreated, c)
}

func (a *API) deleteComment(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	ct, err := a.db.Exec(ctx, `DELETE FROM comments c USING posts p
WHERE c.id = $1 AND p.id = c.post_id AND (c.user_id = $2 OR p.user_id = $2)`, id, uid)
	if err != nil {
		return err
	}
	if ct.RowsAffected() == 0 {
		return ownerError(ctx, a.db, `SELECT 1::bigint FROM comments WHERE id = $1`, id, "comment")
	}
	return httpx.NoContent(w)
}

func (a *API) bookmark(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	_, err = a.db.Exec(r.Context(),
		`INSERT INTO bookmarks (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, uid, id)
	if db.IsForeignKeyViolation(err) {
		return httpx.NotFound("post not found")
	}
	if err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) unbookmark(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	if _, err := a.db.Exec(r.Context(), `DELETE FROM bookmarks WHERE user_id = $1 AND post_id = $2`, uid, id); err != nil {
		return err
	}
	return httpx.NoContent(w)
}
