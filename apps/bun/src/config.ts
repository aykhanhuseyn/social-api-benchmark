/** Process configuration. Read only from env vars (SPEC §1). Fails fast on missing values. */

function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    console.error(`FATAL: missing required env var ${name}`);
    process.exit(1);
  }
  return v;
}

function intEnv(name: string, def: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    console.error(`FATAL: env var ${name} must be an integer >= ${min}, got "${raw}"`);
    process.exit(1);
  }
  return n;
}

export interface Config {
  port: number;
  databaseUrl: string;
  /** Total DB connections for the whole container (all workers together). */
  dbPoolMax: number;
  /** Connections for THIS process (set by the primary for each worker). */
  workerPoolMax: number;
  redisUrl: string;
  s3Endpoint: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Bucket: string;
  s3Region: string;
  jwtSecret: string;
}

export function loadConfig(): Config {
  const dbPoolMax = intEnv("DB_POOL_MAX", 20, 1);
  return {
    port: intEnv("PORT", 8080, 1),
    databaseUrl: required("DATABASE_URL"),
    dbPoolMax,
    workerPoolMax: Math.min(intEnv("WORKER_POOL_MAX", dbPoolMax, 1), dbPoolMax),
    redisUrl: required("REDIS_URL"),
    s3Endpoint: required("S3_ENDPOINT").replace(/\/+$/, ""),
    s3AccessKey: required("S3_ACCESS_KEY"),
    s3SecretKey: required("S3_SECRET_KEY"),
    s3Bucket: required("S3_BUCKET"),
    s3Region: process.env.S3_REGION || "us-east-1",
    jwtSecret: required("JWT_SECRET"),
  };
}

export const config: Config = loadConfig();
