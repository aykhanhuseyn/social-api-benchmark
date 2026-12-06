// Package handlers implements the 58 endpoints of SPEC §4.
package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"

	"socialapi/internal/auth"
	"socialapi/internal/cache"
	"socialapi/internal/flight"
	"socialapi/internal/httpx"
	"socialapi/internal/storage"
)

type API struct {
	db    *pgxpool.Pool
	cache *cache.Cache
	store *storage.Store
	auth  *auth.Auth
	// imgSem bounds concurrent image decodes. Worst case for one 4096×4096
	// upload: a progressive JPEG keeps ~192 MiB of DCT coefficients plus the
	// 48 MiB image, a 16-bit RGBA PNG is 128 MiB. The work is CPU-bound, so one
	// slot per CPU gives full throughput and keeps the worst case inside 1 GiB.
	imgSem chan struct{}
	// flights is the per-key single-flight for cache misses (SPEC §6 v1.1).
	flights flight.Group
}

func New(db *pgxpool.Pool, c *cache.Cache, s *storage.Store, a *auth.Auth) *API {
	return &API{db: db, cache: c, store: s, auth: a, imgSem: make(chan struct{}, runtime.GOMAXPROCS(0))}
}

// Routes builds the router. Go 1.22 patterns: the more specific pattern wins.
func (a *API) Routes() http.Handler {
	mux := http.NewServeMux()
	pub := httpx.Handle
	priv := a.auth.Require

	// System
	mux.Handle("GET /health", http.HandlerFunc(health))
	mux.Handle("GET /health/ready", pub(a.ready))

	// Auth
	mux.Handle("POST /api/auth/register", pub(a.register))
	mux.Handle("POST /api/auth/login", pub(a.login))
	mux.Handle("POST /api/auth/refresh", priv(a.refresh))

	// Me
	mux.Handle("GET /api/me", priv(a.getMe))
	mux.Handle("PATCH /api/me", priv(a.patchMe))
	mux.Handle("PUT /api/me/password", priv(a.changePassword))
	mux.Handle("POST /api/me/avatar", priv(a.uploadAvatar))
	mux.Handle("GET /api/me/bookmarks", priv(a.myBookmarks))
	mux.Handle("GET /api/me/likes", priv(a.myLikes))
	mux.Handle("GET /api/me/export.pdf", priv(a.exportPDF))

	// Users. "GET /api/users/by-username/{username}" overlaps every
	// "GET /api/users/{id}/<x>" pattern, which ServeMux rejects as a conflict,
	// so all GET /api/users/{id}/{sub} routes go through one small dispatcher.
	mux.Handle("GET /api/users/suggestions", priv(a.suggestions))
	mux.Handle("GET /api/users/{id}", priv(a.getUser))
	userSubs := map[string]http.Handler{
		"posts":         priv(a.userPosts),
		"followers":     priv(a.followers),
		"following":     priv(a.following),
		"relationship":  priv(a.relationship),
		"mutuals":       priv(a.mutuals),
		"stats":         priv(a.userStats),
		"avatar":        pub(a.avatar),
		"identicon.png": pub(a.identicon),
		"activity.png":  priv(a.activity),
	}
	byUsername := priv(a.userByUsername)
	mux.Handle("GET /api/users/{id}/{sub}", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("id") == "by-username" {
			byUsername.ServeHTTP(w, r)
			return
		}
		if h, ok := userSubs[r.PathValue("sub")]; ok {
			h.ServeHTTP(w, r)
			return
		}
		notFound(w, r)
	}))
	mux.Handle("POST /api/users/{id}/follow", priv(a.follow))
	mux.Handle("DELETE /api/users/{id}/follow", priv(a.unfollow))

	// Posts
	mux.Handle("POST /api/posts", priv(a.createPost))
	mux.Handle("GET /api/posts/{id}", priv(a.getPost))
	mux.Handle("PATCH /api/posts/{id}", priv(a.editPost))
	mux.Handle("DELETE /api/posts/{id}", priv(a.deletePost))
	mux.Handle("POST /api/posts/{id}/like", priv(a.like))
	mux.Handle("DELETE /api/posts/{id}/like", priv(a.unlike))
	mux.Handle("GET /api/posts/{id}/likes", priv(a.postLikers))
	mux.Handle("GET /api/posts/{id}/comments", priv(a.listComments))
	mux.Handle("POST /api/posts/{id}/comments", priv(a.createComment))
	mux.Handle("DELETE /api/comments/{id}", priv(a.deleteComment))
	mux.Handle("POST /api/posts/{id}/bookmark", priv(a.bookmark))
	mux.Handle("DELETE /api/posts/{id}/bookmark", priv(a.unbookmark))

	// Feeds & trending
	mux.Handle("GET /api/feed", priv(a.homeFeed))
	mux.Handle("GET /api/feed/global", priv(a.globalFeed))
	mux.Handle("GET /api/trending/posts", priv(a.trendingPosts))

	// Search & hashtags
	mux.Handle("GET /api/search/posts", priv(a.searchPosts))
	mux.Handle("GET /api/search/users", priv(a.searchUsers))
	mux.Handle("GET /api/hashtags/{tag}/posts", priv(a.hashtagPosts))
	mux.Handle("GET /api/trending/hashtags", priv(a.trendingHashtags))

	// Notifications
	mux.Handle("GET /api/notifications", priv(a.notifications))
	mux.Handle("GET /api/notifications/unread-count", priv(a.unreadCount))
	mux.Handle("POST /api/notifications/read-all", priv(a.readAll))

	// Messages
	mux.Handle("GET /api/conversations", priv(a.conversations))
	mux.Handle("GET /api/conversations/{userId}/messages", priv(a.thread))
	mux.Handle("POST /api/conversations/{userId}/messages", priv(a.sendMessage))
	mux.Handle("POST /api/conversations/{userId}/read", priv(a.markRead))

	// Media
	mux.Handle("POST /api/media", priv(a.uploadMedia))
	mux.Handle("GET /api/media/{id}", priv(a.getMedia))
	mux.Handle("GET /api/media/{id}/raw", pub(a.mediaRaw))
	mux.Handle("GET /api/media/{id}/thumb", pub(a.mediaThumb))

	// Stats
	mux.Handle("GET /api/stats", priv(a.stats))
	mux.Handle("GET /api/leaderboard", priv(a.leaderboard))

	// Everything else (also wrong methods) -> 404 JSON.
	mux.Handle("/", http.HandlerFunc(notFound))

	return httpx.Recover(mux)
}

func notFound(w http.ResponseWriter, _ *http.Request) {
	httpx.Error(w, http.StatusNotFound, "not_found", "route not found")
}

var healthBody = []byte(`{"status":"ok"}`)

func health(w http.ResponseWriter, _ *http.Request) { httpx.Raw(w, http.StatusOK, healthBody) }

// flightTimeout bounds one recomputation; it matches statement_timeout.
const flightTimeout = 30 * time.Second

// cached implements cache-aside (SPEC §6): the stored value is the exact body.
// On a miss, at most one request per key recomputes (single-flight); the
// others wait for its result. Waiters also get X-Cache: MISS (they did not
// read the value from Redis).
func (a *API) cached(w http.ResponseWriter, r *http.Request, key string, ttl time.Duration,
	build func(ctx context.Context) (any, error)) error {
	ctx := r.Context()
	if b, ok := a.cache.Get(ctx, key); ok {
		httpx.SetCacheHeader(w, true)
		httpx.Raw(w, http.StatusOK, b)
		return nil
	}
	httpx.SetCacheHeader(w, false)
	b, err := a.flights.Do(ctx, key, func() ([]byte, error) {
		// The result is shared with the waiters, so the work must not stop
		// when the first client goes away.
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), flightTimeout)
		defer cancel()
		v, err := build(fctx)
		if err != nil {
			return nil, err // errors are not cached
		}
		b, err := json.Marshal(v)
		if err != nil {
			return nil, err
		}
		// Set before the flight ends, so a request that comes after it hits Redis.
		a.cache.Set(fctx, key, b, ttl)
		return b, nil
	})
	if err != nil {
		return err
	}
	httpx.Raw(w, http.StatusOK, b)
	return nil
}

// text trims s and checks its length in code points. NUL is rejected because
// PostgreSQL text cannot store it.
func text(s string, minLen, maxLen int, field string) (string, error) {
	s = strings.TrimSpace(s)
	n := utf8.RuneCountInString(s)
	if n < minLen || n > maxLen || strings.IndexByte(s, 0) >= 0 {
		return "", httpx.BadRequest(field + " has invalid length")
	}
	return s, nil
}

// requiredText is text() for a JSON field that must be present.
func requiredText(p *string, minLen, maxLen int, field string) (string, error) {
	if p == nil {
		return "", httpx.BadRequest(field + " is required")
	}
	return text(*p, minLen, maxLen, field)
}

// isWord reports whether s matches ^[A-Za-z0-9_]{min,max}$.
func isWord(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}
