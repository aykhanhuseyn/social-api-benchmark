/** MinIO / S3 via Bun's S3Client (path-style). Bucket create/head use a small SigV4 signer. */
import { S3Client } from "bun";
import { createHash, createHmac } from "node:crypto";
import { config } from "./config.ts";

export const s3 = new S3Client({
  endpoint: config.s3Endpoint,
  accessKeyId: config.s3AccessKey,
  secretAccessKey: config.s3SecretKey,
  bucket: config.s3Bucket,
  region: config.s3Region,
  virtualHostedStyle: false,
});

const S3_TIMEOUT_MS = 10_000;

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function putObject(key: string, data: Uint8Array, contentType: string): Promise<void> {
  await withTimeout(s3.write(key, data, { type: contentType }), S3_TIMEOUT_MS, "s3 put");
}

/** Object bytes, or null when the object does not exist. */
export async function getObject(key: string): Promise<Uint8Array | null> {
  try {
    return await withTimeout(s3.file(key).bytes(), S3_TIMEOUT_MS, "s3 get");
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "NoSuchKey" || code === "ENOENT" || code === "ERR_S3_FILE_NOT_FOUND") return null;
    throw err;
  }
}

// ------------------------------------------------------------------ SigV4 for bucket operations

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

async function bucketRequest(method: "PUT" | "HEAD"): Promise<number> {
  const url = new URL(`${config.s3Endpoint}/${encodeURIComponent(config.s3Bucket)}`);
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); // YYYYMMDDTHHMMSSZ
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${config.s3Region}/s3/aws4_request`;
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [method, url.pathname, "", canonicalHeaders, signedHeaders, EMPTY_SHA256].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const kDate = hmac(`AWS4${config.s3SecretKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, config.s3Region), "s3"), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  const res = await fetch(url, {
    method,
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": EMPTY_SHA256,
      Authorization: `AWS4-HMAC-SHA256 Credential=${config.s3AccessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    signal: AbortSignal.timeout(5000),
  });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}

/** HEAD bucket: true when the bucket exists and is reachable. */
export async function headBucket(): Promise<boolean> {
  try {
    return (await bucketRequest("HEAD")) === 200;
  } catch {
    return false;
  }
}

/** Creates the bucket if needed; retries until the deadline. */
export async function ensureBucket(deadline: number): Promise<void> {
  for (;;) {
    try {
      if ((await bucketRequest("HEAD")) === 200) return;
      const status = await bucketRequest("PUT");
      // 409 = BucketAlreadyOwnedByYou / BucketAlreadyExists (another worker won the race)
      if (status === 200 || status === 409) return;
      throw new Error(`create bucket failed: HTTP ${status}`);
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(1000);
    }
  }
}
