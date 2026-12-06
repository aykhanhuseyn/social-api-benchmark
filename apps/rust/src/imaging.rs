//! Upload validation, thumbnails, avatars, identicons and activity charts (SPEC §7).
//!
//! Everything here except `read_file_part` is CPU work: call it inside `spawn_blocking`.

use std::io::Cursor;

use axum::extract::Multipart;
use axum::extract::multipart::MultipartError;
use axum::http::StatusCode;
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, Limits, RgbImage};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

pub const MAX_UPLOAD_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_DIMENSION: u32 = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Jpeg,
    Png,
}

impl Kind {
    pub fn content_type(self) -> &'static str {
        match self {
            Kind::Jpeg => "image/jpeg",
            Kind::Png => "image/png",
        }
    }
    pub fn ext(self) -> &'static str {
        match self {
            Kind::Jpeg => "jpg",
            Kind::Png => "png",
        }
    }
    fn format(self) -> ImageFormat {
        match self {
            Kind::Jpeg => ImageFormat::Jpeg,
            Kind::Png => ImageFormat::Png,
        }
    }
}

/// Type from magic bytes only.
pub fn sniff(data: &[u8]) -> Option<Kind> {
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(Kind::Jpeg)
    } else if data.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(Kind::Png)
    } else {
        None
    }
}

fn multipart_err(e: MultipartError) -> AppError {
    if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
        AppError::too_large("upload too large")
    } else {
        AppError::bad_request("invalid multipart body")
    }
}

/// Max time to receive a whole multipart upload (slow-body guard).
const UPLOAD_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Reads the part named `file`, streaming, with a hard 5 MiB cap (413) and a read timeout.
/// Other parts are skipped without buffering (the whole body is capped at 6 MiB by the router).
/// Missing part -> 400.
pub async fn read_file_part(mp: Multipart) -> AppResult<Vec<u8>> {
    tokio::time::timeout(UPLOAD_READ_TIMEOUT, read_file_part_inner(mp))
        .await
        .map_err(|_| AppError::bad_request("upload read timeout"))?
}

async fn read_file_part_inner(mut mp: Multipart) -> AppResult<Vec<u8>> {
    while let Some(mut field) = mp.next_field().await.map_err(multipart_err)? {
        if field.name() != Some("file") {
            continue;
        }
        let mut buf = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(multipart_err)? {
            if buf.len() + chunk.len() > MAX_UPLOAD_BYTES {
                return Err(AppError::too_large("file larger than 5 MiB"));
            }
            buf.extend_from_slice(&chunk);
        }
        return Ok(buf);
    }
    Err(AppError::bad_request("missing file part"))
}

/// Checks magic bytes (415), then reads the size from the header only (400 when > 4096 or corrupt).
pub fn validate(data: &[u8]) -> AppResult<(Kind, u32, u32)> {
    let kind = sniff(data).ok_or_else(|| AppError::unsupported_media("only JPEG and PNG are accepted"))?;
    let (w, h) = ImageReader::with_format(Cursor::new(data), kind.format())
        .into_dimensions()
        .map_err(|_| AppError::bad_request("corrupt image"))?;
    if w == 0 || h == 0 {
        return Err(AppError::bad_request("corrupt image"));
    }
    if w > MAX_DIMENSION || h > MAX_DIMENSION {
        return Err(AppError::bad_request("image dimensions exceed 4096"));
    }
    Ok((kind, w, h))
}

fn decode(data: &[u8], kind: Kind) -> AppResult<DynamicImage> {
    let mut reader = ImageReader::with_format(Cursor::new(data), kind.format());
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().map_err(|_| AppError::bad_request("corrupt image"))
}

/// Composites alpha over white and returns 8-bit RGB.
fn flatten_on_white(img: DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.into_rgb8();
    }
    let rgba = img.into_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbImage::new(w, h);
    for (src, dst) in rgba.pixels().zip(out.pixels_mut()) {
        let a = src[3] as u32;
        let inv = 255 - a;
        for c in 0..3 {
            dst[c] = ((src[c] as u32 * a + 255 * inv + 127) / 255) as u8;
        }
    }
    out
}

/// `jpeg-encoder` (baseline, 4:2:0): ~2.5x faster than the `image` crate encoder.
fn encode_jpeg(img: &RgbImage, quality: u8) -> AppResult<Vec<u8>> {
    let (w, h) = img.dimensions();
    let (w16, h16) = (u16::try_from(w).map_err(AppError::internal)?, u16::try_from(h).map_err(AppError::internal)?);
    let mut out = Vec::with_capacity(32 * 1024);
    jpeg_encoder::Encoder::new(&mut out, quality)
        .encode(img.as_raw(), w16, h16, jpeg_encoder::ColorType::Rgb)
        .map_err(AppError::internal)?;
    Ok(out)
}

fn encode_png(img: &RgbImage) -> AppResult<Vec<u8>> {
    let mut out = Vec::with_capacity(4 * 1024);
    // SPEC §7: zlib level 6 for every app (same work as the zlib default used by the others)
    PngEncoder::new_with_quality(&mut out, CompressionType::Level(6), PngFilter::Adaptive)
        .write_image(img.as_raw(), img.width(), img.height(), ExtendedColorType::Rgb8)
        .map_err(AppError::internal)?;
    Ok(out)
}

/// SIMD bilinear (convolution) resize, optionally from a crop box of the source.
fn resize_rgb(src: &RgbImage, crop: Option<(u32, u32, u32, u32)>, tw: u32, th: u32) -> AppResult<RgbImage> {
    let mut dst = RgbImage::new(tw, th);
    let mut opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Bilinear));
    if let Some((x, y, w, h)) = crop {
        opts = opts.crop(x as f64, y as f64, w as f64, h as f64);
    }
    Resizer::new().resize(src, &mut dst, &opts).map_err(AppError::internal)?;
    Ok(dst)
}

/// Fit inside `max`x`max`, keep aspect ratio, never upscale.
pub fn fit_inside(w: u32, h: u32, max: u32) -> (u32, u32) {
    if w <= max && h <= max {
        return (w, h);
    }
    let (w64, h64, m) = (w as u64, h as u64, max as u64);
    if w >= h {
        (max, (((h64 * m) + w64 / 2) / w64).max(1) as u32)
    } else {
        ((((w64 * m) + h64 / 2) / h64).max(1) as u32, max)
    }
}

/// Media upload: decode, thumbnail (fit 320x320, bilinear, alpha on white, JPEG q80).
pub fn make_thumbnail(data: &[u8], kind: Kind) -> AppResult<Vec<u8>> {
    let img = flatten_on_white(decode(data, kind)?);
    let (w, h) = img.dimensions();
    let (tw, th) = fit_inside(w, h, 320);
    if (tw, th) == (w, h) {
        encode_jpeg(&img, 80)
    } else {
        encode_jpeg(&resize_rgb(&img, None, tw, th)?, 80)
    }
}

/// Avatar: center-crop to a square, resize to 128x128, JPEG q85.
pub fn make_avatar(data: &[u8], kind: Kind) -> AppResult<Vec<u8>> {
    let img = flatten_on_white(decode(data, kind)?);
    let (w, h) = img.dimensions();
    let side = w.min(h);
    let out = resize_rgb(&img, Some(((w - side) / 2, (h - side) / 2, side, side)), 128, 128)?;
    encode_jpeg(&out, 85)
}

fn fill_rect(img: &mut RgbImage, x0: u32, y0: u32, x1: u32, y1: u32, color: [u8; 3]) {
    // inclusive bounds
    for y in y0..=y1 {
        for x in x0..=x1 {
            img.put_pixel(x, y, image::Rgb(color));
        }
    }
}

/// SPEC §7.3, pixel exact.
pub fn identicon(username: &str) -> AppResult<Vec<u8>> {
    let h = Sha256::digest(username.to_lowercase().as_bytes());
    let color = [h[0], h[1], h[2]];
    let mut img = RgbImage::from_pixel(250, 250, image::Rgb([240, 240, 240]));
    for r in 0..5u32 {
        for c in 0..3u32 {
            if h[(3 + r * 3 + c) as usize] % 2 == 0 {
                for col in [c, 4 - c] {
                    fill_rect(&mut img, col * 50, r * 50, col * 50 + 49, r * 50 + 49, color);
                }
            }
        }
    }
    encode_png(&img)
}

/// SPEC §7.4, pixel exact. `counts[0]` = 29 days ago, `counts[29]` = today.
pub fn activity_chart(counts: &[i64; 30]) -> AppResult<Vec<u8>> {
    let mut img = RgbImage::from_pixel(600, 200, image::Rgb([255, 255, 255]));
    fill_rect(&mut img, 5, 190, 594, 190, [156, 163, 175]);
    let max = counts.iter().copied().max().unwrap_or(0);
    for (i, &n) in counts.iter().enumerate() {
        let bar = if max == 0 { 0 } else { (n * 170 + max / 2) / max };
        if bar <= 0 {
            continue;
        }
        let x0 = 10 + 19 * i as u32;
        fill_rect(&mut img, x0, 190 - bar as u32, x0 + 14, 189, [59, 130, 246]);
    }
    encode_png(&img)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit() {
        assert_eq!(fit_inside(100, 50, 320), (100, 50));
        assert_eq!(fit_inside(1024, 768, 320), (320, 240));
        assert_eq!(fit_inside(768, 1024, 320), (240, 320));
        assert_eq!(fit_inside(4000, 1, 320), (320, 1));
    }

    #[test]
    fn identicon_png_ok() {
        let png = identicon("user1").unwrap();
        let img = image::load_from_memory(&png).unwrap().into_rgb8();
        assert_eq!(img.dimensions(), (250, 250));
        let h = Sha256::digest(b"user1");
        let on = h[3] % 2 == 0;
        let px = img.get_pixel(0, 0).0;
        assert_eq!(px == [h[0], h[1], h[2]], on);
        assert_eq!(img.get_pixel(249, 0).0, px);
    }

    fn sample_jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = RgbImage::from_fn(w, h, |x, y| image::Rgb([(x % 256) as u8, (y % 256) as u8, 90]));
        encode_jpeg(&img, 90).unwrap()
    }

    #[test]
    fn thumbnail_and_avatar() {
        let jpg = sample_jpeg(800, 600);
        assert_eq!(validate(&jpg).unwrap(), (Kind::Jpeg, 800, 600));
        let t0 = std::time::Instant::now();
        let thumb = make_thumbnail(&jpg, Kind::Jpeg).unwrap();
        let t1 = t0.elapsed();
        let avatar = make_avatar(&jpg, Kind::Jpeg).unwrap();
        let t2 = t0.elapsed() - t1;
        let t3 = std::time::Instant::now();
        let _ = identicon("user42").unwrap();
        let t4 = t3.elapsed();
        let _ = activity_chart(&[7; 30]).unwrap();
        let t5 = t3.elapsed() - t4;
        eprintln!("thumb {t1:?} avatar {t2:?} identicon {t4:?} activity {t5:?}");
        let th = image::load_from_memory(&thumb).unwrap();
        assert_eq!((th.width(), th.height()), (320, 240));
        let av = image::load_from_memory(&avatar).unwrap();
        assert_eq!((av.width(), av.height()), (128, 128));
    }

    #[test]
    fn rejects_bad_uploads() {
        assert_eq!(validate(b"GIF89a....").unwrap_err().code, "unsupported_media_type");
        let mut junk = vec![0xFF, 0xD8, 0xFF, 0xE0];
        junk.extend(std::iter::repeat_n(7u8, 100));
        assert_eq!(validate(&junk).unwrap_err().code, "bad_request");
    }

    #[test]
    fn activity_ok() {
        let mut c = [0i64; 30];
        c[29] = 3;
        c[0] = 1;
        let img = image::load_from_memory(&activity_chart(&c).unwrap()).unwrap().into_rgb8();
        assert_eq!(img.get_pixel(5, 190).0, [156, 163, 175]);
        assert_eq!(img.get_pixel(4, 190).0, [255, 255, 255]);
        // bar 29: h = 170, x 561..575
        assert_eq!(img.get_pixel(561, 20).0, [59, 130, 246]);
        assert_eq!(img.get_pixel(561, 19).0, [255, 255, 255]);
        assert_eq!(img.get_pixel(576, 100).0, [255, 255, 255]);
        // bar 0: h = (170 + 1) / 3 = 57
        assert_eq!(img.get_pixel(10, 190 - 57).0, [59, 130, 246]);
        assert_eq!(img.get_pixel(10, 190 - 58).0, [255, 255, 255]);
    }
}
