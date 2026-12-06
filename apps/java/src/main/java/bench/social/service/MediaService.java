package bench.social.service;

import bench.social.dto.Dto.Me;
import bench.social.dto.Dto.Media;
import bench.social.error.ApiException;
import bench.social.imaging.ImageProcessor;
import bench.social.imaging.ImageProcessor.Processed;
import bench.social.repository.MediaRepository;
import bench.social.repository.UserRepository;
import bench.social.storage.ObjectStorage;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.stereotype.Service;

/** Media upload (SPEC §7.1) and avatar (SPEC §7.2). Object keys are server generated. */
@Service
public class MediaService {

    public static final long MAX_UPLOAD = 5L * 1024 * 1024;

    private final ImageProcessor images;
    private final ObjectStorage storage;
    private final MediaRepository media;
    private final UserRepository users;
    private final RedisCache cache;

    public MediaService(ImageProcessor images, ObjectStorage storage, MediaRepository media, UserRepository users,
                        RedisCache cache) {
        this.images = images;
        this.storage = storage;
        this.media = media;
        this.users = users;
        this.cache = cache;
    }

    public Media upload(long me, byte[] data) {
        checkSize(data);
        Processed p = images.thumbnail(data);
        String base = "media/" + me + "/" + UUID.randomUUID();
        String key = base + "." + p.kind().extension;
        String thumbKey = base + "_thumb.jpg";
        // Upload original and thumbnail in parallel (the virtual thread parks while waiting).
        AtomicReference<RuntimeException> thumbError = new AtomicReference<>();
        Thread thumbUpload = Thread.ofVirtual().start(() -> {
            try {
                storage.put(thumbKey, p.derivedJpeg(), "image/jpeg");
            } catch (RuntimeException e) {
                thumbError.set(e);
            }
        });
        try {
            storage.put(key, data, p.kind().contentType);
        } finally {
            // Always wait for the thumbnail upload, also when the original failed: the request must
            // not finish (and release its upload slot) while a background upload still runs.
            try {
                thumbUpload.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupted", e);
            }
        }
        if (thumbError.get() != null) {
            throw thumbError.get();
        }
        return media.insert(me, key, thumbKey, p.kind().contentType, data.length, p.width(), p.height()).toDto();
    }

    public Me avatar(long me, byte[] data) {
        checkSize(data);
        Processed p = images.avatar(data);
        String key = "avatars/" + me + ".jpg";
        storage.put(key, p.derivedJpeg(), "image/jpeg");
        Me updated = users.setAvatar(me, key).orElseThrow(() -> ApiException.notFound("user not found"));
        cache.invalidate(AccountService.userCacheKey(me));
        return updated;
    }

    private static void checkSize(byte[] data) {
        if (data.length > MAX_UPLOAD) {
            throw ApiException.tooLarge("file larger than 5 MiB");
        }
    }
}
