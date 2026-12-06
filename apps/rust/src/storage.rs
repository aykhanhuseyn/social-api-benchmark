//! S3 (MinIO, path-style) via rust-s3.

use std::time::Duration;

use bytes::Bytes;
use s3::creds::Credentials;
use s3::error::S3Error;
use s3::{Bucket, BucketConfiguration, Region};

use crate::config::Config;

#[derive(Clone)]
pub struct Storage {
    bucket: Box<Bucket>,
}

impl Storage {
    pub fn new(cfg: &Config) -> Result<Self, String> {
        let region = Region::Custom {
            region: cfg.s3_region.clone(),
            endpoint: cfg.s3_endpoint.trim_end_matches('/').to_string(),
        };
        let creds = Credentials::new(Some(&cfg.s3_access_key), Some(&cfg.s3_secret_key), None, None, None)
            .map_err(|e| format!("s3 credentials: {e}"))?;
        let bucket = Bucket::new(&cfg.s3_bucket, region, creds)
            .map_err(|e| format!("s3 bucket: {e}"))?
            .with_path_style()
            .with_request_timeout(Duration::from_secs(10))
            .map_err(|e| format!("s3 timeout: {e}"))?;
        Ok(Storage { bucket })
    }

    /// Create the bucket if it does not exist.
    pub async fn ensure_bucket(&self) -> Result<(), String> {
        if self.bucket.exists().await.map_err(|e| format!("s3 list buckets: {e}"))? {
            return Ok(());
        }
        let creds = self.bucket.credentials().await.map_err(|e| format!("s3 creds: {e}"))?;
        match Bucket::create_with_path_style(
            &self.bucket.name,
            self.bucket.region.clone(),
            creds,
            BucketConfiguration::default(),
        )
        .await
        {
            Ok(r) if r.success() || r.response_code == 409 => Ok(()),
            Ok(r) => Err(format!("s3 create bucket: HTTP {} {}", r.response_code, r.response_text)),
            // Another instance may have created it concurrently.
            Err(S3Error::HttpFailWithBody(409, _)) => Ok(()),
            Err(e) => Err(format!("s3 create bucket: {e}")),
        }
    }

    pub async fn ready(&self) -> bool {
        matches!(self.bucket.exists().await, Ok(true))
    }

    pub async fn put(&self, key: &str, data: &[u8], content_type: &str) -> Result<(), String> {
        self.bucket
            .put_object_with_content_type(key, data, content_type)
            .await
            .map(|_| ())
            .map_err(|e| format!("s3 put {key}: {e}"))
    }

    /// `Ok(None)` when the object does not exist.
    pub async fn get(&self, key: &str) -> Result<Option<Bytes>, String> {
        match self.bucket.get_object(key).await {
            Ok(r) if r.status_code() == 200 => Ok(Some(r.into_bytes())),
            Ok(r) if r.status_code() == 404 => Ok(None),
            Ok(r) => Err(format!("s3 get {key}: HTTP {}", r.status_code())),
            Err(S3Error::HttpFailWithBody(404, _)) => Ok(None),
            Err(e) => Err(format!("s3 get {key}: {e}")),
        }
    }
}
