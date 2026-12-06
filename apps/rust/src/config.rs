//! Configuration from environment variables only (SPEC §1).

use std::env;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub database_url: String,
    pub db_pool_max: usize,
    pub redis_url: String,
    pub s3_endpoint: String,
    pub s3_access_key: String,
    pub s3_secret_key: String,
    pub s3_bucket: String,
    pub s3_region: String,
    pub jwt_secret: String,
}

fn required(name: &str, missing: &mut Vec<String>) -> String {
    match env::var(name) {
        Ok(v) if !v.trim().is_empty() => v,
        _ => {
            missing.push(name.to_string());
            String::new()
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let mut missing = Vec::new();
        let database_url = required("DATABASE_URL", &mut missing);
        let redis_url = required("REDIS_URL", &mut missing);
        let s3_endpoint = required("S3_ENDPOINT", &mut missing);
        let s3_access_key = required("S3_ACCESS_KEY", &mut missing);
        let s3_secret_key = required("S3_SECRET_KEY", &mut missing);
        let s3_bucket = required("S3_BUCKET", &mut missing);
        let jwt_secret = required("JWT_SECRET", &mut missing);
        if !missing.is_empty() {
            return Err(format!("missing required env vars: {}", missing.join(", ")));
        }
        let port = match env::var("PORT") {
            Ok(v) => v.parse::<u16>().map_err(|_| format!("invalid PORT: {v}"))?,
            Err(_) => 8080,
        };
        let db_pool_max = match env::var("DB_POOL_MAX") {
            Ok(v) => match v.parse::<usize>() {
                Ok(n) if n > 0 => n,
                _ => return Err(format!("invalid DB_POOL_MAX: {v}")),
            },
            Err(_) => 20,
        };
        let s3_region = env::var("S3_REGION")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "us-east-1".to_string());
        Ok(Config {
            port,
            database_url,
            db_pool_max,
            redis_url,
            s3_endpoint,
            s3_access_key,
            s3_secret_key,
            s3_bucket,
            s3_region,
            jwt_secret,
        })
    }
}
