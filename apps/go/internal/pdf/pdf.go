// Package pdf renders the account export (SPEC §7.5) with go-pdf/fpdf.
package pdf

import (
	"fmt"
	"io"
	"time"

	"github.com/go-pdf/fpdf"
)

type Post struct {
	Body      string
	CreatedAt time.Time
	Likes     int32
	Comments  int32
}

type Data struct {
	Username    string
	DisplayName string
	Bio         string
	Followers   int32
	Following   int32
	Posts       int32
	Generated   string
	Recent      []Post
}

// latin1 maps every rune outside printable Latin-1 to '?'. Core PDF fonts use
// a single-byte encoding, so the result is a byte string.
func latin1(s string) string {
	out := make([]byte, 0, len(s))
	for _, r := range s {
		switch {
		case r == '\n' || r == '\t':
			out = append(out, byte(r))
		case r >= 0x20 && r < 0x7F, r >= 0xA0 && r <= 0xFF:
			out = append(out, byte(r))
		default:
			out = append(out, '?')
		}
	}
	return string(out)
}

const margin = 50.0

// Render writes the PDF to w.
func Render(w io.Writer, d Data) error {
	p := fpdf.New("P", "pt", "A4", "")
	p.SetMargins(margin, margin, margin)
	p.SetAutoPageBreak(true, margin)
	p.SetCreator("social-go", false)
	p.AddPage()

	p.SetFont("Helvetica", "", 18)
	p.MultiCell(0, 24, latin1("Social export: @"+d.Username), "", "L", false)
	p.Ln(6)

	p.SetFont("Helvetica", "", 11)
	lines := []string{
		"Display name: " + d.DisplayName,
		"Bio: " + d.Bio,
		fmt.Sprintf("Followers: %d", d.Followers),
		fmt.Sprintf("Following: %d", d.Following),
		fmt.Sprintf("Posts: %d", d.Posts),
		"Generated: " + d.Generated,
	}
	for _, l := range lines {
		p.MultiCell(0, 15, latin1(l), "", "L", false)
	}
	p.Ln(10)

	p.SetFont("Helvetica", "", 14)
	p.MultiCell(0, 20, "Recent posts", "", "L", false)
	p.Ln(4)

	for _, post := range d.Recent {
		p.SetFont("Helvetica", "", 9)
		p.SetTextColor(107, 114, 128)
		meta := fmt.Sprintf("%s UTC · %d likes · %d comments",
			post.CreatedAt.UTC().Format("2006-01-02 15:04"), post.Likes, post.Comments)
		p.MultiCell(0, 12, latin1(meta), "", "L", false)
		p.SetTextColor(0, 0, 0)
		p.SetFont("Helvetica", "", 11)
		p.MultiCell(0, 14, latin1(post.Body), "", "L", false)
		p.Ln(8)
	}
	return p.Output(w)
}
