package bench.social.storage;

import bench.social.config.AppEnv;
import io.minio.BucketExistsArgs;
import io.minio.GetObjectArgs;
import io.minio.GetObjectResponse;
import io.minio.MakeBucketArgs;
import io.minio.MinioClient;
import io.minio.PutObjectArgs;
import io.minio.errors.ErrorResponseException;
import java.io.ByteArrayInputStream;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/** S3 (MinIO, path-style) access. Creates the bucket at startup, retrying for up to 60 s. */
@Component
public class ObjectStorage {

    private static final Logger log = LoggerFactory.getLogger(ObjectStorage.class);

    private final MinioClient client;
    private final String bucket;

    public ObjectStorage(MinioClient client, AppEnv env) throws InterruptedException {
        this.client = client;
        this.bucket = env.s3Bucket();
        ensureBucket();
    }

    private void ensureBucket() throws InterruptedException {
        long deadline = System.currentTimeMillis() + 60_000;
        while (true) {
            try {
                if (!client.bucketExists(BucketExistsArgs.builder().bucket(bucket).build())) {
                    try {
                        client.makeBucket(MakeBucketArgs.builder().bucket(bucket).build());
                    } catch (ErrorResponseException e) {
                        String code = e.errorResponse().code();
                        if (!"BucketAlreadyOwnedByYou".equals(code) && !"BucketAlreadyExists".equals(code)) {
                            throw e;
                        }
                    }
                }
                return;
            } catch (Exception e) {
                if (System.currentTimeMillis() > deadline) {
                    throw new IllegalStateException("cannot reach S3 bucket " + bucket, e);
                }
                log.warn("s3 not ready: {}", e.getMessage());
                Thread.sleep(1000);
            }
        }
    }

    public void put(String key, byte[] data, String contentType) {
        try {
            client.putObject(PutObjectArgs.builder().bucket(bucket).object(key)
                    .stream(new ByteArrayInputStream(data), data.length, -1)
                    .contentType(contentType).build());
        } catch (Exception e) {
            restoreInterrupt(e);
            throw new IllegalStateException("s3 put failed", e);
        }
    }

    /** Object bytes, or empty when the key does not exist. */
    public Optional<byte[]> get(String key) {
        try (GetObjectResponse r = client.getObject(GetObjectArgs.builder().bucket(bucket).object(key).build())) {
            return Optional.of(r.readAllBytes());
        } catch (ErrorResponseException e) {
            String code = e.errorResponse().code();
            if ("NoSuchKey".equals(code) || "NoSuchObject".equals(code)) {
                return Optional.empty();
            }
            throw new IllegalStateException("s3 get failed", e);
        } catch (Exception e) {
            restoreInterrupt(e);
            throw new IllegalStateException("s3 get failed", e);
        }
    }

    private static void restoreInterrupt(Exception e) {
        if (e instanceof InterruptedException) {
            Thread.currentThread().interrupt();
        }
    }

    public boolean ready() {
        try {
            return client.bucketExists(BucketExistsArgs.builder().bucket(bucket).build());
        } catch (Exception e) {
            return false;
        }
    }
}
