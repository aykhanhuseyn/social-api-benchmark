package bench.social.web;

import bench.social.dto.Dto.Media;
import bench.social.error.ApiException;
import bench.social.repository.MediaRepository;
import bench.social.repository.MediaRepository.MediaRow;
import bench.social.security.AuthInterceptor;
import bench.social.security.Public;
import bench.social.service.MediaService;
import bench.social.storage.ObjectStorage;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class MediaController {

    private final MediaService service;
    private final MediaRepository media;
    private final ObjectStorage storage;
    private final Uploads uploads;

    public MediaController(MediaService service, MediaRepository media, ObjectStorage storage, Uploads uploads) {
        this.service = service;
        this.media = media;
        this.storage = storage;
        this.uploads = uploads;
    }

    @PostMapping("/api/media")
    ResponseEntity<Media> upload(@RequestAttribute(AuthInterceptor.USER_ID) long me, HttpServletRequest req) {
        return ResponseEntity.status(201).body(uploads.withFile(req, data -> service.upload(me, data)));
    }

    @GetMapping("/api/media/{id}")
    Media get(@PathVariable String id) {
        return media.find(Params.id(id)).map(MediaRow::toDto)
                .orElseThrow(() -> ApiException.notFound("media not found"));
    }

    @Public
    @GetMapping("/api/media/{id}/raw")
    ResponseEntity<byte[]> raw(@PathVariable String id) {
        MediaRow row = media.find(Params.id(id)).orElseThrow(() -> ApiException.notFound("media not found"));
        byte[] data = storage.get(row.objectKey()).orElseThrow(() -> ApiException.notFound("media not found"));
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(row.contentType())).body(data);
    }

    @Public
    @GetMapping("/api/media/{id}/thumb")
    ResponseEntity<byte[]> thumb(@PathVariable String id) {
        MediaRow row = media.find(Params.id(id)).orElseThrow(() -> ApiException.notFound("media not found"));
        byte[] data = storage.get(row.thumbKey()).orElseThrow(() -> ApiException.notFound("media not found"));
        return ResponseEntity.ok().contentType(MediaType.IMAGE_JPEG).body(data);
    }
}
