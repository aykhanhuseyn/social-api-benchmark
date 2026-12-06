package handlers

import (
	"context"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"socialapi/internal/httpx"
	"socialapi/internal/model"
)

func (a *API) homeFeed(w http.ResponseWriter, r *http.Request, uid int64) error {
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlHomeFeed, uid, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) globalFeed(w http.ResponseWriter, r *http.Request, uid int64) error {
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlGlobalFeed, uid, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) trendingPosts(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.cached(w, r, "cache:trending:posts", 30*time.Second, func(ctx context.Context) (any, error) {
		rows, err := a.db.Query(ctx, sqlTrendingPosts)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		items := make([]model.PublicPost, 0, 20)
		for rows.Next() {
			p, err := scanPost(rows, false)
			if err != nil {
				return nil, err
			}
			items = append(items, p.PublicPost)
		}
		return model.List[model.PublicPost]{Items: items}, rows.Err()
	})
}

func (a *API) searchPosts(w http.ResponseWriter, r *http.Request, uid int64) error {
	query := r.URL.Query()
	q := query.Get("q")
	// Invalid UTF-8 (e.g. ?q=%FF) or NUL would make PostgreSQL fail with a 500.
	if n := utf8.RuneCountInString(q); n < 1 || n > 100 || strings.IndexByte(q, 0) >= 0 || !utf8.ValidString(q) {
		return httpx.BadRequest("q must be 1..100 characters")
	}
	pg, err := httpx.ParsePage(query)
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlSearchPosts, uid, q, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

// likeEscaper makes q a literal LIKE prefix ('\' is PostgreSQL's default escape).
var likeEscaper = strings.NewReplacer(`\`, `\\`, `_`, `\_`, `%`, `\%`)

func (a *API) searchUsers(w http.ResponseWriter, r *http.Request, _ int64) error {
	q := r.URL.Query().Get("q")
	if !isWord(q, 1, 30) {
		return httpx.BadRequest("q must match ^[A-Za-z0-9_]{1,30}$")
	}
	items, err := a.summaries(r.Context(), 20, `SELECT id, username, display_name, avatar_key FROM users
WHERE lower(username) LIKE lower($1) || '%' ORDER BY lower(username) LIMIT 20`, likeEscaper.Replace(q))
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.List[model.UserSummary]{Items: items})
}

func (a *API) hashtagPosts(w http.ResponseWriter, r *http.Request, uid int64) error {
	tag := r.PathValue("tag")
	if !isWord(tag, 1, 50) {
		return httpx.BadRequest("invalid tag")
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	page, err := a.postPage(r.Context(), pg.Limit, sqlTagPosts, uid, strings.ToLower(tag), pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) trendingHashtags(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.cached(w, r, "cache:trending:hashtags", 60*time.Second, func(ctx context.Context) (any, error) {
		rows, err := a.db.Query(ctx, `SELECT h.tag, count(*) AS post_count
FROM post_hashtags ph JOIN posts p ON p.id = ph.post_id JOIN hashtags h ON h.id = ph.hashtag_id
WHERE p.created_at > now() - interval '7 days'
GROUP BY h.tag ORDER BY post_count DESC, h.tag ASC LIMIT 10`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		items := make([]model.TrendingTag, 0, 10)
		for rows.Next() {
			var t model.TrendingTag
			if err := rows.Scan(&t.Tag, &t.PostCount); err != nil {
				return nil, err
			}
			items = append(items, t)
		}
		return model.List[model.TrendingTag]{Items: items}, rows.Err()
	})
}

func (a *API) stats(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.cached(w, r, "cache:stats", 30*time.Second, func(ctx context.Context) (any, error) {
		var s model.Stats
		err := a.db.QueryRow(ctx, `SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM posts), (SELECT count(*) FROM comments),
       (SELECT count(*) FROM likes), (SELECT count(*) FROM follows)`).
			Scan(&s.Users, &s.Posts, &s.Comments, &s.Likes, &s.Follows)
		s.GeneratedAt = model.FormatTime(time.Now())
		return s, err
	})
}

func (a *API) leaderboard(w http.ResponseWriter, r *http.Request, _ int64) error {
	return a.cached(w, r, "cache:leaderboard", 60*time.Second, func(ctx context.Context) (any, error) {
		rows, err := a.db.Query(ctx, `SELECT `+meCols+` FROM users ORDER BY follower_count DESC, id ASC LIMIT 20`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		items := make([]model.UserPublic, 0, 20)
		for rows.Next() {
			m, err := scanMe(rows)
			if err != nil {
				return nil, err
			}
			items = append(items, m.UserPublic)
		}
		return model.List[model.UserPublic]{Items: items}, rows.Err()
	})
}
