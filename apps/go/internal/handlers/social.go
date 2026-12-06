package handlers

import (
	"context"
	"net/http"
	"time"

	"socialapi/internal/db"
	"socialapi/internal/httpx"
	"socialapi/internal/model"
)

// ---- notifications --------------------------------------------------------

func (a *API) notifications(w http.ResponseWriter, r *http.Request, uid int64) error {
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	rows, err := a.db.Query(r.Context(), `SELECT n.id, n.type, n.post_id, n.created_at, n.read_at IS NOT NULL AS read,
       u.id, u.username, u.display_name, u.avatar_key
FROM notifications n JOIN users u ON u.id = n.actor_id
WHERE n.user_id = $1 AND ($2::bigint IS NULL OR n.id < $2)
ORDER BY n.id DESC LIMIT $3`, uid, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	defer rows.Close()
	page := model.Page[model.Notification]{Items: make([]model.Notification, 0, pg.Limit)}
	for rows.Next() {
		var (
			n       model.Notification
			created time.Time
		)
		if n.Actor, err = scanSummaryAfter(rows, &n.ID, &n.Type, &n.PostID, &created, &n.Read); err != nil {
			return err
		}
		n.CreatedAt = model.Time(created)
		page.Items = append(page.Items, n)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if c := len(page.Items); c > 0 {
		page.NextCursor = httpx.NextCursor(c, pg.Limit, page.Items[c-1].ID)
	}
	return httpx.JSON(w, http.StatusOK, page)
}

func (a *API) unreadCount(w http.ResponseWriter, r *http.Request, uid int64) error {
	var c model.Count
	if err := a.db.QueryRow(r.Context(),
		`SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL`, uid).Scan(&c.Count); err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, c)
}

func (a *API) readAll(w http.ResponseWriter, r *http.Request, uid int64) error {
	if _, err := a.db.Exec(r.Context(),
		`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, uid); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

// ---- messages -------------------------------------------------------------

func (a *API) conversations(w http.ResponseWriter, r *http.Request, uid int64) error {
	rows, err := a.db.Query(r.Context(), `WITH mine AS (
  SELECT id, sender_id, recipient_id, body, created_at, read_at,
         CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS other_id
  FROM messages WHERE sender_id = $1 OR recipient_id = $1
), last AS (
  SELECT DISTINCT ON (other_id) * FROM mine ORDER BY other_id, id DESC
)
SELECT l.id, l.sender_id, l.recipient_id, l.body, l.created_at, l.read_at,
       u.id AS user_id, u.username, u.display_name, u.avatar_key,
       (SELECT count(*) FROM messages m
         WHERE m.sender_id = l.other_id AND m.recipient_id = $1 AND m.read_at IS NULL) AS unread_count
FROM last l JOIN users u ON u.id = l.other_id
ORDER BY l.id DESC LIMIT 50`, uid)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := make([]model.Conversation, 0, 16)
	for rows.Next() {
		var (
			c       model.Conversation
			created time.Time
			readAt  *time.Time
			m       = &c.LastMessage
			key     *string
		)
		if err := rows.Scan(&m.ID, &m.SenderID, &m.RecipientID, &m.Body, &created, &readAt,
			&c.User.ID, &c.User.Username, &c.User.DisplayName, &key, &c.UnreadCount); err != nil {
			return err
		}
		m.CreatedAt = model.Time(created)
		m.ReadAt = model.TimePtr(readAt)
		c.User.AvatarURL = model.AvatarURL(c.User.ID, key)
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return httpx.JSON(w, http.StatusOK, model.List[model.Conversation]{Items: items})
}

func (a *API) thread(w http.ResponseWriter, r *http.Request, uid int64) error {
	other, err := httpx.PathID(r, "userId")
	if err != nil {
		return err
	}
	pg, err := httpx.ParsePage(r.URL.Query())
	if err != nil {
		return err
	}
	rows, err := a.db.Query(r.Context(), `SELECT id, sender_id, recipient_id, body, created_at, read_at FROM messages
WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))
  AND ($3::bigint IS NULL OR id < $3)
ORDER BY id DESC LIMIT $4`, uid, other, pg.Before, pg.Limit)
	if err != nil {
		return err
	}
	defer rows.Close()
	page := model.Page[model.Message]{Items: make([]model.Message, 0, pg.Limit)}
	for rows.Next() {
		var (
			m       model.Message
			created time.Time
			readAt  *time.Time
		)
		if err := rows.Scan(&m.ID, &m.SenderID, &m.RecipientID, &m.Body, &created, &readAt); err != nil {
			return err
		}
		m.CreatedAt = model.Time(created)
		m.ReadAt = model.TimePtr(readAt)
		page.Items = append(page.Items, m)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if c := len(page.Items); c > 0 {
		page.NextCursor = httpx.NextCursor(c, pg.Limit, page.Items[c-1].ID)
	}
	return httpx.JSON(w, http.StatusOK, page)
}

type messageReq struct {
	Body *string `json:"body"`
}

func (a *API) sendMessage(w http.ResponseWriter, r *http.Request, uid int64) error {
	other, err := httpx.PathID(r, "userId")
	if err != nil {
		return err
	}
	var req messageReq
	if err := httpx.DecodeJSON(w, r, &req); err != nil {
		return err
	}
	body, err := requiredText(req.Body, 1, 1000, "body")
	if err != nil {
		return err
	}
	if other == uid {
		return httpx.BadRequest("cannot message yourself")
	}
	m := model.Message{SenderID: uid, RecipientID: other, Body: body}
	var created time.Time
	err = a.db.QueryRow(r.Context(),
		`INSERT INTO messages (sender_id, recipient_id, body) VALUES ($1, $2, $3) RETURNING id, created_at`,
		uid, other, body).Scan(&m.ID, &created)
	if db.IsForeignKeyViolation(err) {
		return httpx.NotFound("user not found")
	}
	if err != nil {
		return err
	}
	m.CreatedAt = model.Time(created)
	return httpx.JSON(w, http.StatusCreated, m)
}

func (a *API) markRead(w http.ResponseWriter, r *http.Request, uid int64) error {
	other, err := httpx.PathID(r, "userId")
	if err != nil {
		return err
	}
	if _, err := a.db.Exec(r.Context(),
		`UPDATE messages SET read_at = now() WHERE sender_id = $1 AND recipient_id = $2 AND read_at IS NULL`,
		other, uid); err != nil {
		return err
	}
	return httpx.NoContent(w)
}

// ---- health ---------------------------------------------------------------

var (
	readyOK   = []byte(`{"status":"ok"}`)
	readyFail = []byte(`{"status":"unavailable"}`)
)

func (a *API) ready(w http.ResponseWriter, r *http.Request) error {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	var one int
	if err := a.db.QueryRow(ctx, `SELECT 1`).Scan(&one); err != nil {
		httpx.Raw(w, http.StatusServiceUnavailable, readyFail)
		return nil
	}
	if err := a.cache.Ping(ctx); err != nil {
		httpx.Raw(w, http.StatusServiceUnavailable, readyFail)
		return nil
	}
	if err := a.store.Ping(ctx); err != nil {
		httpx.Raw(w, http.StatusServiceUnavailable, readyFail)
		return nil
	}
	httpx.Raw(w, http.StatusOK, readyOK)
	return nil
}
