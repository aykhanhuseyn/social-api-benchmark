//! PDF export (SPEC §7.5): A4 portrait, 50 pt margins, built-in Helvetica (WinAnsi).
//! CPU work: call inside `spawn_blocking`.

use pdf_writer::{Content, Finish, Name, Pdf, Rect, Ref, Str};

const PAGE_W: f32 = 595.28;
const PAGE_H: f32 = 841.89;
const MARGIN: f32 = 50.0;
const TEXT_W: f32 = PAGE_W - 2.0 * MARGIN;
const FONT: Name<'static> = Name(b"F1");

/// Helvetica advance widths (1/1000 em) for ASCII 32..=126 (Adobe AFM).
const HELVETICA_ASCII: [u16; 95] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // ' '../
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, // 0-9
    278, 278, 584, 584, 584, 556, 1015, // : ; < = > ? @
    667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, // A-M
    722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, // N-Z
    278, 278, 278, 469, 556, 333, // [ \ ] ^ _ `
    556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, // a-m
    556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, // n-z
    334, 260, 334, 584, // { | } ~
];

pub struct ExportPost {
    pub created_at: time::OffsetDateTime,
    pub like_count: i32,
    pub comment_count: i32,
    pub body: String,
}

pub struct ExportData {
    pub username: String,
    pub display_name: String,
    pub bio: String,
    pub followers: i32,
    pub following: i32,
    pub posts: i32,
    pub generated: String,
    pub recent: Vec<ExportPost>,
}

/// Latin-1 subset that WinAnsiEncoding maps 1:1; everything else -> '?'.
fn to_winansi(s: &str) -> Vec<u8> {
    s.chars()
        .map(|c| match c as u32 {
            0x20..=0x7E | 0xA0..=0xFF => c as u32 as u8,
            0x09 => b' ',
            _ => b'?',
        })
        .collect()
}

fn char_width(b: u8, size: f32) -> f32 {
    let w = if (32..=126).contains(&b) { HELVETICA_ASCII[(b - 32) as usize] } else { 556 };
    w as f32 * size / 1000.0
}

fn text_width(s: &[u8], size: f32) -> f32 {
    s.iter().map(|&b| char_width(b, size)).sum()
}

/// Word wrap (already encoded bytes) to `TEXT_W`. Long words are split.
fn wrap(text: &[u8], size: f32) -> Vec<Vec<u8>> {
    let mut lines = Vec::new();
    for para in text.split(|&b| b == b'\n') {
        let mut line: Vec<u8> = Vec::new();
        let mut line_w = 0.0;
        let space_w = char_width(b' ', size);
        for word in para.split(|&b| b == b' ' || b == b'\r').filter(|w| !w.is_empty()) {
            let mut word_w = text_width(word, size);
            let extra = if line.is_empty() { 0.0 } else { space_w };
            if line_w + extra + word_w <= TEXT_W {
                if !line.is_empty() {
                    line.push(b' ');
                }
                line.extend_from_slice(word);
                line_w += extra + word_w;
                continue;
            }
            if !line.is_empty() {
                lines.push(std::mem::take(&mut line));
            }
            // word alone; split it when wider than the line
            let mut rest = word;
            while word_w > TEXT_W {
                let mut acc = 0.0;
                let mut cut = 0;
                for (i, &b) in rest.iter().enumerate() {
                    let cw = char_width(b, size);
                    if acc + cw > TEXT_W {
                        break;
                    }
                    acc += cw;
                    cut = i + 1;
                }
                let cut = cut.max(1);
                lines.push(rest[..cut].to_vec());
                rest = &rest[cut..];
                word_w = text_width(rest, size);
            }
            line.extend_from_slice(rest);
            line_w = word_w;
        }
        lines.push(line);
    }
    lines
}

struct Writer {
    pages: Vec<Content>,
    cur: Content,
    y: f32,
}

impl Writer {
    fn new() -> Self {
        Writer { pages: Vec::new(), cur: Content::new(), y: PAGE_H - MARGIN }
    }

    fn line(&mut self, text: &[u8], size: f32, gray: f32) {
        let leading = size * 1.3;
        if self.y - leading < MARGIN {
            let done = std::mem::replace(&mut self.cur, Content::new());
            self.pages.push(done);
            self.y = PAGE_H - MARGIN;
        }
        self.y -= leading;
        self.cur.set_fill_gray(gray);
        self.cur.begin_text();
        self.cur.set_font(FONT, size);
        self.cur.set_text_matrix([1.0, 0.0, 0.0, 1.0, MARGIN, self.y + size * 0.25]);
        self.cur.show(Str(text));
        self.cur.end_text();
    }

    fn wrapped(&mut self, text: &str, size: f32, gray: f32) {
        for l in wrap(&to_winansi(text), size) {
            self.line(&l, size, gray);
        }
    }

    fn gap(&mut self, pts: f32) {
        self.y -= pts;
    }

    fn finish(mut self) -> Vec<Content> {
        self.pages.push(self.cur);
        self.pages
    }
}

pub fn render(d: &ExportData) -> Vec<u8> {
    let mut w = Writer::new();
    w.wrapped(&format!("Social export: @{}", d.username), 18.0, 0.0);
    w.gap(6.0);
    w.wrapped(&format!("Display name: {}", d.display_name), 11.0, 0.0);
    w.wrapped(&format!("Bio: {}", d.bio), 11.0, 0.0);
    w.wrapped(&format!("Followers: {}", d.followers), 11.0, 0.0);
    w.wrapped(&format!("Following: {}", d.following), 11.0, 0.0);
    w.wrapped(&format!("Posts: {}", d.posts), 11.0, 0.0);
    w.wrapped(&format!("Generated: {}", d.generated), 11.0, 0.0);
    w.gap(10.0);
    w.wrapped("Recent posts", 14.0, 0.0);
    for p in &d.recent {
        w.gap(6.0);
        let t = p.created_at.to_offset(time::UtcOffset::UTC);
        let meta = format!(
            "{:04}-{:02}-{:02} {:02}:{:02} UTC \u{00B7} {} likes \u{00B7} {} comments",
            t.year(),
            u8::from(t.month()),
            t.day(),
            t.hour(),
            t.minute(),
            p.like_count,
            p.comment_count
        );
        w.wrapped(&meta, 9.0, 0.45);
        w.wrapped(&p.body, 11.0, 0.0);
    }
    let contents = w.finish();

    let mut pdf = Pdf::new();
    let catalog_id = Ref::new(1);
    let pages_id = Ref::new(2);
    let font_id = Ref::new(3);
    let mut next = 4;
    let mut page_ids = Vec::with_capacity(contents.len());
    let mut content_ids = Vec::with_capacity(contents.len());
    for _ in &contents {
        page_ids.push(Ref::new(next));
        content_ids.push(Ref::new(next + 1));
        next += 2;
    }
    pdf.catalog(catalog_id).pages(pages_id);
    pdf.pages(pages_id).kids(page_ids.iter().copied()).count(page_ids.len() as i32);
    pdf.type1_font(font_id).base_font(Name(b"Helvetica")).encoding_predefined(Name(b"WinAnsiEncoding"));
    for (i, content) in contents.into_iter().enumerate() {
        let mut page = pdf.page(page_ids[i]);
        page.media_box(Rect::new(0.0, 0.0, PAGE_W, PAGE_H));
        page.parent(pages_id);
        page.contents(content_ids[i]);
        page.resources().fonts().pair(FONT, font_id);
        page.finish();
        let data = content.finish();
        pdf.stream(content_ids[i], data.as_slice());
    }
    pdf.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_multi_page() {
        let recent = (0..100)
            .map(|i| ExportPost {
                created_at: time::OffsetDateTime::now_utc(),
                like_count: i,
                comment_count: 1,
                body: format!("post {i} with some text and émoji 😀 {}", "word ".repeat(60)),
            })
            .collect();
        let d = ExportData {
            username: "user1".into(),
            display_name: "User 1".into(),
            bio: "".into(),
            followers: 1,
            following: 2,
            posts: 3,
            generated: "2026-12-05T14:01:05.590Z".into(),
            recent,
        };
        let out = render(&d);
        assert!(out.starts_with(b"%PDF-"));
        assert!(out.windows(9).any(|w| w == b"Helvetica"));
    }

    #[test]
    fn wrap_long_word() {
        let long = vec![b'W'; 200];
        let lines = wrap(&long, 11.0);
        assert!(lines.len() > 1);
        assert!(lines.iter().all(|l| text_width(l, 11.0) <= TEXT_W));
    }
}
