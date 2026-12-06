package handlers

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"socialapi/internal/db"
	"socialapi/internal/httpx"
	"socialapi/internal/imaging"
	"socialapi/internal/model"
)

const userTTL = 60 * time.Second

func (a *API) getUser(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	return a.cached(w, r, userCacheKey(id), userTTL, func(ctx context.Context) (any, error) {
		me, err := a.loadMe(ctx, `SELECT `+meCols+` FROM users WHERE id = $1`, id)
		return me.UserPublic, err
	})
}

func (a *API) userByUsername(w http.ResponseWriter, r *http.Request, _ int64) error {
	name := r.PathValue("sub")
	// Every username matches the register regex. Other input (invalid UTF-8,
	// NUL) cannot exist and would make PostgreSQL fail with a 500.
	if !isWord(name, 1, 30) {
		return httpx.NotFound("user not found")
	}
	me, err := a.loadMe(r.Context(), `SELECT `+meCols+` FROM users WHERE lower(username) = lower($1)`, name)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, me.UserPublic)
}

func (a *API) userPosts(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlUserPosts, uid, id, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

const (
	sqlFollowers = `SELECT u.id, u.username, u.display_name, u.avatar_key
FROM follows f JOIN users u ON u.id = f.follower_id
WHERE f.followee_id = $1 AND ($2::bigint IS NULL OR f.follower_id < $2)
ORDER BY f.follower_id DESC LIMIT $3`
	sqlFollowing = `SELECT u.id, u.username, u.display_name, u.avatar_key
FROM follows f JOIN users u ON u.id = f.followee_id
WHERE f.follower_id = $1 AND ($2::bigint IS NULL OR f.followee_id < $2)
ORDER BY f.followee_id DESC LIMIT $3`
)

func (a *API) followList(w http.ResponseWriter, r *http.Request, sql string) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.summaryPage(r.Context(), pg.Limit, sql, id, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) followers(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.followList(w, r, sqlFollowers)
}

func (a *API) following(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.followList(w, r, sqlFollowing)
}

func (a *API) follow(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	if id == uid {
		return httpx.BadRequest("cannot follow yourself")
	}
	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // no-op after commit

	var followee int64
	err = tx.QueryRow(ctx,
		`INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING followee_id`,
		uid, id).Scan(&followee)
	switch {
	case db.IsForeignKeyViolation(err):
		return httpx.NotFound("user not found")
	case errors.Is(err, pgx.ErrNoRows):
		// already following: idempotent
	case err != nil:
		return err
	default:
		if _, err := tx.Exec(ctx,
			`INSERT INTO notifications (user_id, actor_id, type) VALUES ($1, $2, 'follow')`, id, uid); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) unfollow(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	if _, err := a.db.Exec(r.Context(),
		`DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2`, uid, id); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

func (a *API) relationship(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var rel model.Relationship
	err = a.db.QueryRow(r.Context(),
		`SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND followee_id = $2),
       EXISTS(SELECT 1 FROM follows WHERE follower_id = $2 AND followee_id = $1)`, uid, id).
		Scan(&rel.Following, &rel.FollowedBy)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, rel)
}

func (a *API) mutuals(w http.ResponseWriter, r *http.Request, uid int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	items, err := a.summaries(r.Context(), 20, `SELECT u.id, u.username, u.display_name, u.avatar_key
FROM follows a
JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = $2
JOIN users u ON u.id = a.followee_id
WHERE a.follower_id = $1 ORDER BY u.id LIMIT 20`, uid, id)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.List[model.UserSummary]{Items: items})
}

func (a *API) suggestions(w http.ResponseWriter, r *http.Request, uid int64) error {
	rows, err := a.db.Query(r.Context(), `SELECT u.id, u.username, u.display_name, u.avatar_key, count(*) AS mutual_count
FROM follows f1
JOIN follows f2 ON f2.follower_id = f1.followee_id
JOIN users u ON u.id = f2.followee_id
WHERE f1.follower_id = $1 AND f2.followee_id <> $1
  AND NOT EXISTS (SELECT 1 FROM follows f3 WHERE f3.follower_id = $1 AND f3.followee_id = f2.followee_id)
GROUP BY u.id ORDER BY mutual_count DESC, u.id ASC LIMIT 10`, uid)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := make([]model.Suggestion, 0, 10)
	for rows.Next() {
		var s model.Suggestion
		if s.User, err = scanSummary(rows, &s.MutualCount); err != nil {
			return err
		}
		items = append(items, s)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.List[model.Suggestion]{Items: items})
}

func (a *API) userStats(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	key := "cache:user_stats:" + strconv.FormatInt(id, 10)
	return a.cached(w, r, key, userTTL, func(ctx context.Context) (any, error) {
		s := model.UserStats{UserID: id, TopHashtags: make([]model.TagCount, 0, 5)}
		err := a.db.QueryRow(ctx, `SELECT u.post_count, u.follower_count, u.following_count,
       COALESCE((SELECT sum(like_count)    FROM posts WHERE user_id = u.id), 0) AS likes_received,
       COALESCE((SELECT sum(comment_count) FROM posts WHERE user_id = u.id), 0) AS comments_received
FROM users u WHERE u.id = $1`, id).Scan(&s.Posts, &s.Followers, &s.Following, &s.LikesReceived, &s.CommentsReceived)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("user not found")
		}
		if err != nil {
			return nil, err
		}
		rows, err := a.db.Query(ctx, `SELECT h.tag, count(*) AS c FROM post_hashtags ph
JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
WHERE p.user_id = $1 GROUP BY h.tag ORDER BY c DESC, h.tag ASC LIMIT 5`, id)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var t model.TagCount
			if err := rows.Scan(&t.Tag, &t.Count); err != nil {
				return nil, err
			}
			s.TopHashtags = append(s.TopHashtags, t)
		}
		return s, rows.Err()
	})
}

func (a *API) avatar(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var key *string
	err = a.db.QueryRow(r.Context(), `SELECT avatar_key FROM users WHERE id = $1`, id).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && key == nil) {
		return httpx.NotFound("avatar not found")
	}
	if err != nil {
		return err
	}
	return a.streamObject(w, r, *key, "image/jpeg")
}

var (
	pngCT          = []string{"image/png"}
	publicDayCache = []string{"public, max-age=86400"}
	privateMinute  = []string{"private, max-age=60"}
)

func writePNG(w http.ResponseWriter, b []byte, cacheControl []string) {
	h := w.Header()
	h["Content-Type"] = pngCT
	h["Cache-Control"] = cacheControl
	h["Content-Length"] = []string{strconv.Itoa(len(b))}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

func (a *API) identicon(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var username string
	err = a.db.QueryRow(r.Context(), `SELECT username FROM users WHERE id = $1`, id).Scan(&username)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound("user not found")
	}
	if err != nil {
		return err
	}
	b, err := imaging.Identicon(username)
	if err != nil {
		return err
	}
	writePNG(w, b, publicDayCache)
	return nil
}

func (a *API) activity(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	var exists bool
	if err := a.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)`, id).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return httpx.NotFound("user not found")
	}
	rows, err := a.db.Query(ctx, `SELECT ((now() AT TIME ZONE 'UTC')::date - (created_at AT TIME ZONE 'UTC')::date) AS days_ago, count(*) AS n
FROM posts
WHERE user_id = $1 AND created_at >= (((now() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC')
GROUP BY 1`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	var counts [30]int64
	for rows.Next() {
		var daysAgo int32
		var n int64
		if err := rows.Scan(&daysAgo, &n); err != nil {
			return err
		}
		if daysAgo >= 0 && daysAgo <= 29 {
			counts[29-daysAgo] = n
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	b, err := imaging.Activity(&counts)
	if err != nil {
		return err
	}
	writePNG(w, b, privateMinute)
	return nil
}
