package handlers

import (
	"bytes"
	"context"
	"errors"
	"image"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"socialapi/internal/httpx"
	"socialapi/internal/imaging"
	"socialapi/internal/model"
	"socialapi/internal/storage"
)

const (
	maxUpload = 5 << 20 // 5 MiB file (SPEC §7)
	// maxUploadBody allows the multipart envelope around a 5 MiB file. Bigger
	// bodies are cut off by http.MaxBytesReader, so nothing is buffered unbounded.
	maxUploadBody = maxUpload + 1<<20
)

// readUpload streams the multipart body and returns the bytes of the "file" part.
func readUpload(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	if r.ContentLength > maxUploadBody {
		return nil, httpx.TooLarge("file too large")
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBody)
	mr, err := r.MultipartReader()
	if err != nil {
		return nil, httpx.BadRequest("expected multipart/form-data")
	}
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			return nil, httpx.BadRequest("missing file part")
		}
		if err != nil {
			if httpx.IsBodyTooLarge(err) {
				return nil, httpx.TooLarge("file too large")
			}
			return nil, httpx.BadRequest("invalid multipart body")
		}
		if part.FormName() != "file" {
			if _, err := io.Copy(io.Discard, part); err != nil {
				if httpx.IsBodyTooLarge(err) {
					return nil, httpx.TooLarge("file too large")
				}
				return nil, httpx.BadRequest("invalid multipart body")
			}
			continue
		}
		var buf bytes.Buffer
		// The body size is a good upper bound for the part: one allocation
		// instead of ~10 doublings. MinRead is the room ReadFrom wants at EOF.
		if r.ContentLength > 0 {
			buf.Grow(int(min(r.ContentLength, maxUpload+1)) + bytes.MinRead)
		}
		n, err := buf.ReadFrom(io.LimitReader(part, maxUpload+1))
		if err != nil {
			if httpx.IsBodyTooLarge(err) {
				return nil, httpx.TooLarge("file too large")
			}
			return nil, httpx.BadRequest("invalid multipart body")
		}
		if n > maxUpload {
			return nil, httpx.TooLarge("file too large")
		}
		return buf.Bytes(), nil
	}
}

// decodeUpload checks magic bytes, then dimensions, then decodes. The decode
// slot is held until release() is called.
func (a *API) decodeUpload(ctx context.Context, data []byte) (imaging.Kind, image.Image, func(), error) {
	kind, err := imaging.Detect(data)
	if err != nil {
		return kind, nil, nil, httpx.Unsupported("file must be JPEG or PNG")
	}
	select {
	case a.imgSem <- struct{}{}:
	case <-ctx.Done():
		return kind, nil, nil, ctx.Err()
	}
	release := func() { <-a.imgSem }
	img, err := imaging.Decode(data, kind)
	if err != nil {
		release()
		if errors.Is(err, imaging.ErrDimensions) {
			return kind, nil, nil, httpx.BadRequest("image width or height above 4096")
		}
		return kind, nil, nil, httpx.BadRequest("corrupt image")
	}
	return kind, img, release, nil
}

func (a *API) uploadMedia(w http.ResponseWriter, r *http.Request, uid int64) error {
	data, err := readUpload(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	kind, img, release, err := a.decodeUpload(ctx, data)
	if err != nil {
		return err
	}
	b := img.Bounds()
	thumb, err := imaging.EncodeJPEG(imaging.Thumbnail(img, 320), 80)
	release()
	if err != nil {
		return err
	}

	base := "media/" + strconv.FormatInt(uid, 10) + "/" + uuid.NewString()
	objKey := base + "." + kind.Ext
	thumbKey := base + "_thumb.jpg"

	thumbErr := make(chan error, 1)
	go func() { thumbErr <- a.store.Put(ctx, thumbKey, "image/jpeg", thumb) }()
	origErr := a.store.Put(ctx, objKey, kind.ContentType, data)
	if err := errors.Join(origErr, <-thumbErr); err != nil {
		return err
	}

	m := model.Media{
		MediaSummary: model.NewMediaSummary(0, int32(b.Dx()), int32(b.Dy())),
		ContentType:  kind.ContentType,
		Size:         int32(len(data)),
	}
	var created time.Time
	if err := a.db.QueryRow(ctx, `INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height)
VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`,
		uid, objKey, thumbKey, kind.ContentType, m.Size, m.Width, m.Height).Scan(&m.ID, &created); err != nil {
		return err
	}
	m.MediaSummary = model.NewMediaSummary(m.ID, m.Width, m.Height)
	m.CreatedAt = model.Time(created)
	return httpx.JSON(w, http.StatusCreated, m)
}

func (a *API) uploadAvatar(w http.ResponseWriter, r *http.Request, uid int64) error {
	data, err := readUpload(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	_, img, release, err := a.decodeUpload(ctx, data)
	if err != nil {
		return err
	}
	jpg, err := imaging.EncodeJPEG(imaging.Avatar(img, 128), 85)
	release()
	if err != nil {
		return err
	}
	key := "avatars/" + strconv.FormatInt(uid, 10) + ".jpg"
	if err := a.store.Put(ctx, key, "image/jpeg", jpg); err != nil {
		return err
	}
	me, err := a.loadMe(ctx, `UPDATE users SET avatar_key = $2 WHERE id = $1 RETURNING `+meCols, uid, key)
	if err != nil {
		return err
	}
	a.cache.Del(ctx, userCacheKey(uid))
	return httpx.JSON(w, http.StatusOK, me)
}

func (a *API) getMedia(w http.ResponseWriter, r *http.Request, _ int64) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var (
		m        model.Media
		owner    int64
		obj, thb string
		created  time.Time
	)
	err = a.db.QueryRow(r.Context(), `SELECT id, user_id, object_key, thumb_key, content_type, size_bytes, width, height, created_at
FROM media WHERE id = $1`, id).Scan(&m.ID, &owner, &obj, &thb, &m.ContentType, &m.Size, &m.Width, &m.Height, &created)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound("media not found")
	}
	if err != nil {
		return err
	}
	m.MediaSummary = model.NewMediaSummary(m.ID, m.Width, m.Height)
	m.CreatedAt = model.Time(created)
	return httpx.JSON(w, http.StatusOK, m)
}

func (a *API) mediaRaw(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var key, ct string
	err = a.db.QueryRow(r.Context(), `SELECT object_key, content_type FROM media WHERE id = $1`, id).Scan(&key, &ct)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound("media not found")
	}
	if err != nil {
		return err
	}
	return a.streamObject(w, r, key, ct)
}

func (a *API) mediaThumb(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathID(r, "id")
	if err != nil {
		return err
	}
	var key string
	err = a.db.QueryRow(r.Context(), `SELECT thumb_key FROM media WHERE id = $1`, id).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.NotFound("media not found")
	}
	if err != nil {
		return err
	}
	return a.streamObject(w, r, key, "image/jpeg")
}

// streamObject copies an S3 object to the response without buffering it.
func (a *API) streamObject(w http.ResponseWriter, r *http.Request, key, contentType string) error {
	obj, err := a.store.Get(r.Context(), key)
	if errors.Is(err, storage.ErrNotFound) {
		return httpx.NotFound("object not found")
	}
	if err != nil {
		return err
	}
	defer obj.Close()
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("X-Content-Type-Options", "nosniff") // user bytes may be polyglots
	if obj.Size >= 0 {
		h.Set("Content-Length", strconv.FormatInt(obj.Size, 10))
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, obj) // headers are sent; a copy error only means the client left
	return nil
}
