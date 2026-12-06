package handlers

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"socialapi/internal/httpx"
	"socialapi/internal/model"
)

// All SQL is static text with $n parameters (SPEC §8). Nothing from the
// request is concatenated into a query.

const meCols = `id, username, email, display_name, bio, avatar_key, follower_count, following_count, post_count, created_at`

// Post projection; $1 is always the viewer ($me).
const postCols = `SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
       u.id AS author_id, u.username, u.display_name, u.avatar_key,
       m.id AS media_id, m.width AS media_width, m.height AS media_height,
       EXISTS (SELECT 1 FROM likes l     WHERE l.post_id = p.id AND l.user_id = $1) AS liked_by_me,
       EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id AND b.user_id = $1) AS bookmarked_by_me
`

const postSelect = postCols + `FROM posts p
JOIN users u ON u.id = p.user_id
LEFT JOIN media m ON m.id = p.media_id
`

// Home feed (SPEC §8 fan-in): newest $3 post ids per followed user (and me) via posts_user_id, then merge.
const sqlHomeFeed = postCols + `FROM (
  SELECT fp.id FROM (SELECT $1::bigint AS uid UNION ALL SELECT followee_id FROM follows WHERE follower_id = $1) f
  CROSS JOIN LATERAL (
    SELECT id FROM posts WHERE user_id = f.uid AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3
  ) fp
  ORDER BY fp.id DESC LIMIT $3
) ids
JOIN posts p ON p.id = ids.id
JOIN users u ON u.id = p.user_id
LEFT JOIN media m ON m.id = p.media_id
ORDER BY p.id DESC`

const (
	sqlPostByID    = postSelect + `WHERE p.id = $2`
	sqlUserPosts   = postSelect + `WHERE p.user_id = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4`
	sqlGlobalFeed  = postSelect + `WHERE ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3`
	sqlSearchPosts = postSelect + `WHERE p.search @@ plainto_tsquery('english', $2) AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4`
	sqlTagPosts    = postSelect + `JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id WHERE h.tag = $2 AND ($3::bigint IS NULL OR p.id < $3) ORDER BY p.id DESC LIMIT $4`
	sqlMyLikes     = postSelect + `JOIN likes lk ON lk.post_id = p.id WHERE lk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3`
	sqlMyBookmarks = postSelect + `JOIN bookmarks bk ON bk.post_id = p.id WHERE bk.user_id = $1 AND ($2::bigint IS NULL OR p.id < $2) ORDER BY p.id DESC LIMIT $3`

	sqlTrendingPosts = `SELECT p.id, p.body, p.created_at, p.updated_at, p.like_count, p.comment_count,
       u.id AS author_id, u.username, u.display_name, u.avatar_key,
       m.id AS media_id, m.width AS media_width, m.height AS media_height
FROM posts p
JOIN users u ON u.id = p.user_id
LEFT JOIN media m ON m.id = p.media_id
WHERE p.created_at > now() - interval '7 days' ORDER BY p.like_count DESC, p.id DESC LIMIT 20`
)

func scanMe(row pgx.Row, extra ...any) (model.Me, error) {
	var (
		m       model.Me
		key     *string
		created time.Time
	)
	dest := []any{&m.ID, &m.Username, &m.Email, &m.DisplayName, &m.Bio, &key,
		&m.FollowerCount, &m.FollowingCount, &m.PostCount, &created}
	if err := row.Scan(append(dest, extra...)...); err != nil {
		return m, err
	}
	m.AvatarURL = model.AvatarURL(m.ID, key)
	m.CreatedAt = model.Time(created)
	return m, nil
}

// loadMe runs a Me query and maps "no rows" to 404.
func (a *API) loadMe(ctx context.Context, sql string, args ...any) (model.Me, error) {
	m, err := scanMe(a.db.QueryRow(ctx, sql, args...))
	if errors.Is(err, pgx.ErrNoRows) {
		return m, httpx.NotFound("user not found")
	}
	return m, err
}

// scanPost scans the post projection; withViewer adds the two EXISTS columns.
func scanPost(row pgx.Row, withViewer bool) (model.Post, error) {
	var (
		p       model.Post
		created time.Time
		updated *time.Time
		key     *string
		mediaID *int64
		mw, mh  *int32
	)
	dest := make([]any, 0, 15)
	dest = append(dest, &p.ID, &p.Body, &created, &updated, &p.LikeCount, &p.CommentCount,
		&p.Author.ID, &p.Author.Username, &p.Author.DisplayName, &key,
		&mediaID, &mw, &mh)
	if withViewer {
		dest = append(dest, &p.LikedByMe, &p.BookmarkedByMe)
	}
	if err := row.Scan(dest...); err != nil {
		return p, err
	}
	p.CreatedAt = model.Time(created)
	p.UpdatedAt = model.TimePtr(updated)
	p.Author.AvatarURL = model.AvatarURL(p.Author.ID, key)
	if mediaID != nil && mw != nil && mh != nil {
		ms := model.NewMediaSummary(*mediaID, *mw, *mh)
		p.Media = &ms
	}
	return p, nil
}

func (a *API) loadPost(ctx context.Context, me, id int64) (model.Post, error) {
	p, err := scanPost(a.db.QueryRow(ctx, sqlPostByID, me, id), true)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, httpx.NotFound("post not found")
	}
	return p, err
}

// postPage runs a paged post query.
func (a *API) postPage(ctx context.Context, limit int, sql string, args ...any) (model.Page[model.Post], error) {
	page := model.Page[model.Post]{Items: make([]model.Post, 0, limit)}
	rows, err := a.db.Query(ctx, sql, args...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		p, err := scanPost(rows, true)
		if err != nil {
			return page, err
		}
		page.Items = append(page.Items, p)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	if n := len(page.Items); n > 0 {
		page.NextCursor = httpx.NextCursor(n, limit, page.Items[n-1].ID)
	}
	return page, nil
}

func scanSummary(row pgx.Row, extra ...any) (model.UserSummary, error) {
	var (
		u   model.UserSummary
		key *string
	)
	dest := []any{&u.ID, &u.Username, &u.DisplayName, &key}
	if err := row.Scan(append(dest, extra...)...); err != nil {
		return u, err
	}
	u.AvatarURL = model.AvatarURL(u.ID, key)
	return u, nil
}

// summaries runs a query whose columns are (id, username, display_name, avatar_key).
func (a *API) summaries(ctx context.Context, capacity int, sql string, args ...any) ([]model.UserSummary, error) {
	items := make([]model.UserSummary, 0, capacity)
	rows, err := a.db.Query(ctx, sql, args...)
	if err != nil {
		return items, err
	}
	defer rows.Close()
	for rows.Next() {
		u, err := scanSummary(rows)
		if err != nil {
			return items, err
		}
		items = append(items, u)
	}
	return items, rows.Err()
}

// summaryPage is summaries() with cursor = user id.
func (a *API) summaryPage(ctx context.Context, limit int, sql string, args ...any) (model.Page[model.UserSummary], error) {
	items, err := a.summaries(ctx, limit, sql, args...)
	page := model.Page[model.UserSummary]{Items: items}
	if err != nil {
		return page, err
	}
	if n := len(items); n > 0 {
		page.NextCursor = httpx.NextCursor(n, limit, items[n-1].ID)
	}
	return page, nil
}
