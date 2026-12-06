// Package imaging validates uploads and generates thumbnails, avatars,
// identicons and activity charts (SPEC §7).
package imaging

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"strings"
	"sync"

	"golang.org/x/image/draw"
)

// MaxDimension is the decompression-bomb guard.
const MaxDimension = 4096

var (
	ErrUnsupported = errors.New("not a JPEG or PNG")
	ErrDimensions  = errors.New("image dimensions too large")
	ErrCorrupt     = errors.New("corrupt image")
)

// Kind is the detected upload type.
type Kind struct {
	ContentType string
	Ext         string
	png         bool
}

var (
	JPEG = Kind{ContentType: "image/jpeg", Ext: "jpg"}
	PNG  = Kind{ContentType: "image/png", Ext: "png", png: true}

	jpegMagic = []byte{0xFF, 0xD8, 0xFF}
	pngMagic  = []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}
)

// Detect returns the type from magic bytes only.
func Detect(b []byte) (Kind, error) {
	switch {
	case bytes.HasPrefix(b, jpegMagic):
		return JPEG, nil
	case bytes.HasPrefix(b, pngMagic):
		return PNG, nil
	}
	return Kind{}, ErrUnsupported
}

// Decode reads the header first (dimension guard) and only then decodes.
func Decode(b []byte, k Kind) (image.Image, error) {
	var (
		cfg image.Config
		err error
	)
	if k.png {
		cfg, err = png.DecodeConfig(bytes.NewReader(b))
	} else {
		cfg, err = jpeg.DecodeConfig(bytes.NewReader(b))
	}
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, ErrCorrupt
	}
	if cfg.Width > MaxDimension || cfg.Height > MaxDimension {
		return nil, ErrDimensions
	}
	var img image.Image
	if k.png {
		img, err = png.Decode(bytes.NewReader(b))
	} else {
		img, err = jpeg.Decode(bytes.NewReader(b))
	}
	if err != nil {
		return nil, ErrCorrupt
	}
	return img, nil
}

func isOpaque(img image.Image) bool {
	switch m := img.(type) {
	case *image.YCbCr, *image.Gray, *image.Gray16, *image.CMYK:
		return true
	case interface{ Opaque() bool }:
		return m.Opaque()
	}
	return false
}

// resizeOnWhite scales the src rectangle sr into a tw×th RGBA image with
// alpha composited over white. Bilinear filtering (SPEC: at least bilinear).
func resizeOnWhite(src image.Image, sr image.Rectangle, tw, th int) *image.RGBA {
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	op := draw.Src
	if !isOpaque(src) {
		for i := range dst.Pix {
			dst.Pix[i] = 0xFF
		}
		op = draw.Over
	}
	if sr.Dx() == tw && sr.Dy() == th {
		draw.Draw(dst, dst.Bounds(), src, sr.Min, op)
	} else {
		draw.BiLinear.Scale(dst, dst.Bounds(), src, sr, op, nil)
	}
	return dst
}

// Thumbnail fits the image inside max×max, keeps the aspect ratio, never upscales.
func Thumbnail(src image.Image, max int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	tw, th := w, h
	if w > max || h > max {
		if w >= h {
			tw = max
			th = int(math.Round(float64(h) * float64(max) / float64(w)))
		} else {
			th = max
			tw = int(math.Round(float64(w) * float64(max) / float64(h)))
		}
		if tw < 1 {
			tw = 1
		}
		if th < 1 {
			th = 1
		}
	}
	return resizeOnWhite(src, b, tw, th)
}

// Avatar center-crops to a square and resizes to size×size.
func Avatar(src image.Image, size int) *image.RGBA {
	b := src.Bounds()
	side := min(b.Dx(), b.Dy())
	x0 := b.Min.X + (b.Dx()-side)/2
	y0 := b.Min.Y + (b.Dy()-side)/2
	return resizeOnWhite(src, image.Rect(x0, y0, x0+side, y0+side), size, size)
}

var bufPool = sync.Pool{New: func() any { return new(bytes.Buffer) }}

// EncodeJPEG returns a fresh byte slice with the JPEG data.
func EncodeJPEG(img image.Image, quality int) ([]byte, error) {
	buf := bufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer bufPool.Put(buf)
	if err := jpeg.Encode(buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, err
	}
	return bytes.Clone(buf.Bytes()), nil
}

type pngBufPool struct{ p sync.Pool }

func (p *pngBufPool) Get() *png.EncoderBuffer {
	if v := p.p.Get(); v != nil {
		return v.(*png.EncoderBuffer)
	}
	return nil
}
func (p *pngBufPool) Put(b *png.EncoderBuffer) { p.p.Put(b) }

// SPEC §7: zlib level 6 for every app (png.DefaultCompression = zlib default level 6).
var pngEnc = png.Encoder{CompressionLevel: png.DefaultCompression, BufferPool: &pngBufPool{}}

// encodePNG encodes an opaque RGBA image (Go writes it as 8-bit RGB).
func encodePNG(img image.Image) ([]byte, error) {
	buf := bufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer bufPool.Put(buf)
	if err := pngEnc.Encode(buf, img); err != nil {
		return nil, err
	}
	return bytes.Clone(buf.Bytes()), nil
}

func fill(img *image.RGBA, x0, y0, x1, y1 int, c color.RGBA) {
	for y := y0; y <= y1; y++ {
		row := img.Pix[y*img.Stride:]
		for x := x0; x <= x1; x++ {
			i := x * 4
			row[i], row[i+1], row[i+2], row[i+3] = c.R, c.G, c.B, 0xFF
		}
	}
}

// Identicon renders the pixel-exact 250×250 identicon (SPEC §7.3).
func Identicon(username string) ([]byte, error) {
	h := sha256.Sum256([]byte(strings.ToLower(username)))
	img := image.NewRGBA(image.Rect(0, 0, 250, 250))
	fill(img, 0, 0, 249, 249, color.RGBA{240, 240, 240, 255})
	fg := color.RGBA{h[0], h[1], h[2], 255}
	for r := 0; r < 5; r++ {
		for c := 0; c < 3; c++ {
			if h[3+r*3+c]%2 != 0 {
				continue
			}
			fill(img, c*50, r*50, c*50+49, r*50+49, fg)
			mc := 4 - c
			fill(img, mc*50, r*50, mc*50+49, r*50+49, fg)
		}
	}
	return encodePNG(img)
}

// Activity renders the pixel-exact 600×200 chart (SPEC §7.4).
// counts[0] is 29 days ago, counts[29] is today.
func Activity(counts *[30]int64) ([]byte, error) {
	img := image.NewRGBA(image.Rect(0, 0, 600, 200))
	fill(img, 0, 0, 599, 199, color.RGBA{255, 255, 255, 255})
	fill(img, 5, 190, 594, 190, color.RGBA{156, 163, 175, 255})
	var max int64
	for _, c := range counts {
		if c > max {
			max = c
		}
	}
	bar := color.RGBA{59, 130, 246, 255}
	for i, c := range counts {
		if max == 0 {
			break
		}
		h := int((c*170 + max/2) / max)
		if h <= 0 {
			continue
		}
		x0 := 10 + 19*i
		fill(img, x0, 190-h, x0+14, 189, bar)
	}
	return encodePNG(img)
}
