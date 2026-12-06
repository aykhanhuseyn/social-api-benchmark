/** Uploads (SPEC §7), thumbnails, avatars, identicon (§7.3) and activity chart (§7.4). */
import sharp, { type Metadata } from "sharp";
import { createHash } from "node:crypto";
import { badRequest, HttpError, readBodyLimited } from "./http.ts";

// One libvips thread per operation (2 vCPU shared by 2 workers); no libvips operation cache.
sharp.concurrency(1);
sharp.cache(false);

export const MAX_UPLOAD = 5 * 1024 * 1024; // 5 MiB
const MULTIPART_OVERHEAD = 64 * 1024;
const MAX_DIM = 4096;

export type ImageKind = "jpeg" | "png";

export interface Upload {
  bytes: Uint8Array;
  kind: ImageKind;
  contentType: "image/jpeg" | "image/png";
  ext: "jpg" | "png";
  width: number;
  height: number;
}

function sniff(b: Uint8Array): ImageKind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) {
    return "png";
  }
  return null;
}

const SHARP_OPTS = { limitInputPixels: MAX_DIM * MAX_DIM, failOn: "warning" } as const;

/**
 * Reads the multipart `file` part and validates it: size (413), magic bytes (415),
 * header dimensions before decode (400), corrupt header (400).
 */
export async function readUpload(req: Request): Promise<Upload> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().startsWith("multipart/form-data")) throw badRequest("expected multipart/form-data");
  // Bounded read (Content-Length checked first; chunked bodies are cut off at the limit), then parse.
  const body = await readBodyLimited(req, MAX_UPLOAD + MULTIPART_OVERHEAD).catch(() => {
    throw badRequest("invalid multipart body");
  });
  if (body === null) throw new HttpError("payload_too_large", "file too large");
  let file: File | string | null;
  try {
    file = (await new Response(body, { headers: { "Content-Type": ct } }).formData()).get("file");
  } catch {
    throw badRequest("invalid multipart body");
  }
  if (file === null || typeof file === "string") throw badRequest("file is required");
  if (file.size > MAX_UPLOAD) throw new HttpError("payload_too_large", "file too large");
  const bytes = await file.bytes();
  const kind = sniff(bytes);
  if (kind === null) throw new HttpError("unsupported_media_type", "only JPEG and PNG are supported");
  let meta: Metadata;
  try {
    meta = await sharp(bytes, SHARP_OPTS).metadata();
  } catch {
    throw badRequest("corrupt image");
  }
  const { width, height } = meta;
  if (meta.format !== kind || !width || !height) throw badRequest("corrupt image");
  if (width > MAX_DIM || height > MAX_DIM) throw badRequest("image too large (max 4096x4096)");
  return kind === "jpeg"
    ? { bytes, kind, contentType: "image/jpeg", ext: "jpg", width, height }
    : { bytes, kind, contentType: "image/png", ext: "png", width, height };
}

async function decodeOr400(p: Promise<Buffer>): Promise<Buffer> {
  try {
    return await p;
  } catch {
    throw badRequest("corrupt image");
  }
}

/** Fit inside 320x320, never upscale, alpha on white, JPEG q80. */
export function thumbnail(u: Upload): Promise<Buffer> {
  return decodeOr400(
    sharp(u.bytes, SHARP_OPTS)
      .resize(320, 320, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 80 })
      .toBuffer(),
  );
}

/** Center-crop to a square, resize to 128x128, JPEG q85. */
export function avatar(u: Upload): Promise<Buffer> {
  const side = Math.min(u.width, u.height);
  const left = Math.floor((u.width - side) / 2);
  const top = Math.floor((u.height - side) / 2);
  return decodeOr400(
    sharp(u.bytes, SHARP_OPTS)
      .extract({ left, top, width: side, height: side })
      .resize(128, 128)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 85 })
      .toBuffer(),
  );
}

function encodeRgbPng(raw: Buffer, width: number, height: number): Promise<Buffer> {
  return sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
}

/** Fills an inclusive rectangle with one RGB color (Buffer.fill with a 3-byte pattern is native). */
function fillRect(buf: Buffer, imgW: number, x0: number, y0: number, x1: number, y1: number, color: Buffer): void {
  for (let y = y0; y <= y1; y++) buf.fill(color, (y * imgW + x0) * 3, (y * imgW + x1 + 1) * 3);
}

const AXIS = Buffer.from([156, 163, 175]);
const BAR = Buffer.from([59, 130, 246]);

/** SPEC §7.3: 250x250, 5x5 grid of 50 px cells, mirrored, color from SHA-256(lower(username)). */
export function identicon(username: string): Promise<Buffer> {
  const h = createHash("sha256").update(username.toLowerCase(), "utf8").digest();
  const W = 250;
  const buf = Buffer.alloc(W * W * 3, 240);
  const color = h.subarray(0, 3);
  for (let row = 0; row < 5; row++) {
    for (let c = 0; c < 3; c++) {
      if (h[3 + row * 3 + c]! % 2 !== 0) continue;
      const y0 = row * 50;
      fillRect(buf, W, c * 50, y0, c * 50 + 49, y0 + 49, color);
      const m = 4 - c;
      if (m !== c) fillRect(buf, W, m * 50, y0, m * 50 + 49, y0 + 49, color);
    }
  }
  return encodeRgbPng(buf, W, W);
}

/** SPEC §7.4: 600x200, axis at y=190, 30 bars of 15 px, height scaled to 170 px. */
export function activityChart(counts: number[]): Promise<Buffer> {
  const W = 600, H = 200;
  const buf = Buffer.alloc(W * H * 3, 255);
  fillRect(buf, W, 5, 190, 594, 190, AXIS);
  let max = 0;
  for (const c of counts) if (c > max) max = c;
  if (max > 0) {
    for (let i = 0; i < 30; i++) {
      const c = counts[i] ?? 0;
      const h = Math.floor((c * 170 + Math.floor(max / 2)) / max);
      if (h <= 0) continue;
      const x0 = 10 + 19 * i;
      fillRect(buf, W, x0, 190 - h, x0 + 14, 189, BAR);
    }
  }
  return encodeRgbPng(buf, W, H);
}
