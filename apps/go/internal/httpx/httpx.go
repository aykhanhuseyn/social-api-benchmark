// Package httpx holds the HTTP plumbing shared by all handlers: the SPEC error
// body, JSON read/write helpers, path/query parsing and panic recovery.
package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// APIError is an error that maps to a SPEC §2.1 response.
type APIError struct {
	Status int
	Code   string
	Msg    string
}

func (e *APIError) Error() string { return e.Code + ": " + e.Msg }

func BadRequest(msg string) error   { return &APIError{http.StatusBadRequest, "bad_request", msg} }
func Unauthorized(msg string) error { return &APIError{http.StatusUnauthorized, "unauthorized", msg} }
func Forbidden(msg string) error    { return &APIError{http.StatusForbidden, "forbidden", msg} }
func NotFound(msg string) error     { return &APIError{http.StatusNotFound, "not_found", msg} }
func Conflict(msg string) error     { return &APIError{http.StatusConflict, "conflict", msg} }
func TooLarge(msg string) error {
	return &APIError{http.StatusRequestEntityTooLarge, "payload_too_large", msg}
}
func Unsupported(msg string) error {
	return &APIError{http.StatusUnsupportedMediaType, "unsupported_media_type", msg}
}
func RateLimited(msg string) error { return &APIError{http.StatusTooManyRequests, "rate_limited", msg} }

// HandlerFunc is a handler that returns an error instead of writing it.
type HandlerFunc func(w http.ResponseWriter, r *http.Request) error

// AuthedFunc is a HandlerFunc that also gets the authenticated user id.
type AuthedFunc func(w http.ResponseWriter, r *http.Request, uid int64) error

// Handle adapts a HandlerFunc to http.Handler.
func Handle(fn HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			WriteErr(w, r, err)
		}
	})
}

type errBody struct {
	Error errDetail `json:"error"`
}
type errDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Error writes the SPEC error body.
func Error(w http.ResponseWriter, status int, code, msg string) {
	b, _ := json.Marshal(errBody{errDetail{code, msg}})
	Raw(w, status, b)
}

// IsBodyTooLarge reports whether err comes from http.MaxBytesReader.
func IsBodyTooLarge(err error) bool {
	var mbe *http.MaxBytesError
	return errors.As(err, &mbe) || (err != nil && strings.Contains(err.Error(), "request body too large"))
}

// WriteErr maps any error to a response. Unknown errors are logged and become
// a generic 500 (never leak internals).
func WriteErr(w http.ResponseWriter, r *http.Request, err error) {
	var ae *APIError
	switch {
	case errors.As(err, &ae):
		Error(w, ae.Status, ae.Code, ae.Msg)
	case IsBodyTooLarge(err):
		Error(w, http.StatusRequestEntityTooLarge, "payload_too_large", "body too large")
	case r.Context().Err() != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)):
		// client went away; nothing useful to send
	default:
		log.Printf("ERROR %s %s: %v", r.Method, r.URL.Path, err)
		Error(w, http.StatusInternalServerError, "internal", "internal server error")
	}
}

var (
	jsonCT = []string{"application/json"}
	cacheH = "X-Cache"
	hitV   = []string{"HIT"}
	missV  = []string{"MISS"}
)

// Raw writes a pre-encoded JSON body.
func Raw(w http.ResponseWriter, status int, b []byte) {
	h := w.Header()
	h["Content-Type"] = jsonCT
	h["Content-Length"] = []string{strconv.Itoa(len(b))}
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

// JSON encodes v and writes it.
func JSON(w http.ResponseWriter, status int, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	Raw(w, status, b)
	return nil
}

// SetCacheHeader sets X-Cache: HIT or MISS.
func SetCacheHeader(w http.ResponseWriter, hit bool) {
	if hit {
		w.Header()[cacheH] = hitV
	} else {
		w.Header()[cacheH] = missV
	}
}

// NoContent writes 204.
func NoContent(w http.ResponseWriter) error {
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// MaxJSON is the JSON body limit (SPEC §2).
const MaxJSON = 64 << 10

// DecodeJSON reads at most MaxJSON bytes and unmarshals them into dst.
func DecodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	if r.ContentLength > MaxJSON {
		return TooLarge("body too large")
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxJSON))
	if err != nil {
		if IsBodyTooLarge(err) {
			return TooLarge("body too large")
		}
		return BadRequest("cannot read body")
	}
	if len(data) == 0 {
		return BadRequest("empty body")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return BadRequest("invalid JSON body")
	}
	return nil
}

// ParseID parses a strictly positive base-10 int64 (digits only).
func ParseID(s string) (int64, bool) {
	if len(s) == 0 || len(s) > 19 {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// PathID reads a positive int64 path value.
func PathID(r *http.Request, name string) (int64, error) {
	id, ok := ParseID(r.PathValue(name))
	if !ok {
		return 0, BadRequest("invalid " + name)
	}
	return id, nil
}

// Page holds cursor-pagination parameters (SPEC §2.2).
type Page struct {
	Limit  int
	Before *int64
}

// ParsePage reads ?limit= and ?before=.
func ParsePage(q url.Values) (Page, error) {
	p := Page{Limit: 20}
	if vs, ok := q["limit"]; ok {
		n, ok := ParseID(vs[0])
		if !ok || n > 100 {
			return p, BadRequest("limit must be an integer in 1..100")
		}
		p.Limit = int(n)
	}
	if vs, ok := q["before"]; ok {
		b, ok := ParseID(vs[0])
		if !ok {
			return p, BadRequest("before must be a positive integer")
		}
		p.Before = &b
	}
	return p, nil
}

// NextCursor returns the cursor of the last item when the page is full.
func NextCursor(n, limit int, last int64) *int64 {
	if n == limit && n > 0 {
		return &last
	}
	return nil
}

// Recover turns a panic into a 500 JSON response.
func Recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				log.Printf("PANIC %s %s: %v", r.Method, r.URL.Path, v)
				Error(w, http.StatusInternalServerError, "internal", "internal server error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}
