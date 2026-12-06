/** Media (#53-56). */
import { sql } from "../db.ts";
import type { AuthedHandler, PublicHandler } from "../handler.ts";
import { json, notFound, pathId } from "../http.ts";
import { readUpload, thumbnail } from "../imaging.ts";
import { uploadLimiter } from "../limiter.ts";
import { media, type MediaRow } from "../models.ts";
import { getObject, putObject } from "../storage.ts";

export const uploadMedia: AuthedHandler = (req, me) => uploadLimiter.run(req.signal, () => saveMedia(req, me));

async function saveMedia(req: Request, me: number): Promise<Response> {
  const upload = await readUpload(req);
  const thumb = await thumbnail(upload);
  const uuid = crypto.randomUUID();
  const objectKey = `media/${me}/${uuid}.${upload.ext}`;
  const thumbKey = `media/${me}/${uuid}_thumb.jpg`;
  await Promise.all([putObject(objectKey, upload.bytes, upload.contentType), putObject(thumbKey, thumb, "image/jpeg")]);
  const rows = await sql<Pick<MediaRow, "id" | "created_at">[]>`
    INSERT INTO media (user_id, object_key, thumb_key, content_type, size_bytes, width, height)
    VALUES (${me}, ${objectKey}, ${thumbKey}, ${upload.contentType}, ${upload.bytes.byteLength}, ${upload.width}, ${upload.height})
    RETURNING id, created_at`;
  const r = rows[0]!;
  return json(
    media({
      id: r.id,
      width: upload.width,
      height: upload.height,
      content_type: upload.contentType,
      size_bytes: upload.bytes.byteLength,
      created_at: r.created_at,
    }),
    201,
  );
}

async function loadMedia(idParam: string | undefined): Promise<MediaRow> {
  const id = pathId(idParam);
  const rows = await sql<MediaRow[]>`
    SELECT id, user_id, object_key, thumb_key, content_type, size_bytes, width, height, created_at FROM media WHERE id = ${id}`;
  const row = rows[0];
  if (row === undefined) throw notFound("media not found");
  return row;
}

export const getMedia: AuthedHandler = async (req) => json(media(await loadMedia(req.params.id)));

async function serveObject(key: string, contentType: string): Promise<Response> {
  const bytes = await getObject(key);
  if (bytes === null) throw notFound("media not found");
  return new Response(bytes, { headers: { "Content-Type": contentType } });
}

export const getMediaRaw: PublicHandler = async (req) => {
  const m = await loadMedia(req.params.id);
  return serveObject(m.object_key, m.content_type);
};

export const getMediaThumb: PublicHandler = async (req) => {
  const m = await loadMedia(req.params.id);
  return serveObject(m.thumb_key, "image/jpeg");
};
