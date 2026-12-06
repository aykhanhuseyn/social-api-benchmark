using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;

namespace SocialApi.Http;

public static class Upload
{
    public const int MaxFileBytes = 5 * 1024 * 1024; // 5,242,880 (SPEC §7)

    /// <summary>
    /// Streams a multipart/form-data body and returns the bytes of the part named <c>file</c>.
    /// Reads at most 5 MiB + 1 bytes of that part (413 above), never buffers other parts.
    /// </summary>
    public static async Task<byte[]> ReadFilePart(HttpContext ctx)
    {
        var ct = ctx.RequestAborted;
        if (!MediaTypeHeaderValue.TryParse(ctx.Request.ContentType, out var mediaType)
            || !mediaType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            throw ApiException.BadRequest("multipart/form-data expected");

        var boundary = HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value;
        if (string.IsNullOrEmpty(boundary) || boundary.Length > 200)
            throw ApiException.BadRequest("invalid multipart boundary");

        var reader = new MultipartReader(boundary, ctx.Request.Body)
        {
            HeadersCountLimit = 16,
            HeadersLengthLimit = 16 * 1024,
            // Larger than our own 5 MiB check + one read chunk, so ReadLimited reports 413 first.
            BodyLengthLimit = MaxFileBytes + 256 * 1024,
        };

        try
        {
            MultipartSection? section;
            while ((section = await reader.ReadNextSectionAsync(ct)) is not null)
            {
                if (!ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var cd)
                    || !cd.DispositionType.Equals("form-data")
                    || !HeaderUtilities.RemoveQuotes(cd.Name).Equals("file"))
                {
                    await section.Body.CopyToAsync(Stream.Null, ct); // skip other parts (bounded by BodyLengthLimit)
                    continue;
                }

                return await ReadLimited(section.Body, ct);
            }
        }
        catch (InvalidDataException ex) when (ex.Message.Contains("length limit", StringComparison.OrdinalIgnoreCase))
        {
            throw ApiException.TooLarge("file is larger than 5 MiB");
        }
        catch (InvalidDataException)
        {
            throw ApiException.BadRequest("malformed multipart body");
        }
        catch (IOException ex) when (ex is not BadHttpRequestException && !ct.IsCancellationRequested)
        {
            throw ApiException.BadRequest("malformed multipart body");
        }

        throw ApiException.BadRequest("multipart part 'file' is required");
    }

    private static async Task<byte[]> ReadLimited(Stream body, CancellationToken ct)
    {
        using var ms = new MemoryStream();
        var buffer = System.Buffers.ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            int read;
            while ((read = await body.ReadAsync(buffer, ct)) > 0)
            {
                if (ms.Length + read > MaxFileBytes) throw ApiException.TooLarge("file is larger than 5 MiB");
                ms.Write(buffer, 0, read);
            }
        }
        finally
        {
            System.Buffers.ArrayPool<byte>.Shared.Return(buffer);
        }

        if (ms.Length == 0) throw ApiException.BadRequest("file is empty");
        return ms.ToArray();
    }
}
