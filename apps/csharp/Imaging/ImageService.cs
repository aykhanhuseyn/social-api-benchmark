using SkiaSharp;
using SocialApi.Http;

namespace SocialApi.Imaging;

public readonly record struct ImgInfo(bool IsPng, int Width, int Height)
{
    public string ContentType => IsPng ? "image/png" : "image/jpeg";
}

/// <summary>
/// Upload validation, thumbnails and avatars (SPEC §7.1, §7.2) with SkiaSharp.
/// All work is in memory (CPU only). Full decodes run behind a gate of one slot per CPU: decoding is
/// CPU-bound (more parallelism gains nothing on 2 vCPU) and each decode holds native memory outside
/// the GC heap limit (up to 64 MiB + mipmaps for 4096x4096), so the gate bounds that memory.
/// </summary>
public static class ImageService
{
    public const int MaxDimension = 4096;

    private static readonly SemaphoreSlim DecodeGate = new(Environment.ProcessorCount, Environment.ProcessorCount);

    /// <summary><see cref="Thumbnail"/> behind the decode gate.</summary>
    public static Task<byte[]> ThumbnailAsync(byte[] data, ImgInfo info, CancellationToken ct)
        => Gated(data, info, Thumbnail, ct);

    /// <summary><see cref="Avatar"/> behind the decode gate.</summary>
    public static Task<byte[]> AvatarAsync(byte[] data, ImgInfo info, CancellationToken ct)
        => Gated(data, info, Avatar, ct);

    private static async Task<byte[]> Gated(byte[] data, ImgInfo info, Func<byte[], ImgInfo, byte[]> work, CancellationToken ct)
    {
        await DecodeGate.WaitAsync(ct);
        try
        {
            return work(data, info);
        }
        finally
        {
            DecodeGate.Release();
        }
    }

    // Bilinear with linear mipmaps: good quality for large downscales (SPEC: at least bilinear).
    private static readonly SKSamplingOptions Sampling = new(SKFilterMode.Linear, SKMipmapMode.Linear);

    private static ReadOnlySpan<byte> PngMagic => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    private static ReadOnlySpan<byte> JpegMagic => [0xFF, 0xD8, 0xFF];

    /// <summary>
    /// Type from magic bytes (else 415), dimensions from the header before any decode
    /// (> 4096 -> 400), corrupt header -> 400.
    /// </summary>
    public static ImgInfo Validate(byte[] data)
    {
        bool isPng;
        if (data.AsSpan().StartsWith(PngMagic)) isPng = true;
        else if (data.AsSpan().StartsWith(JpegMagic)) isPng = false;
        else throw ApiException.UnsupportedMedia();

        using var skData = SKData.CreateCopy(data);
        using var codec = SKCodec.Create(skData) ?? throw ApiException.BadRequest("corrupt image");
        var expected = isPng ? SKEncodedImageFormat.Png : SKEncodedImageFormat.Jpeg;
        if (codec.EncodedFormat != expected) throw ApiException.BadRequest("corrupt image");

        var (w, h) = (codec.Info.Width, codec.Info.Height);
        if (w <= 0 || h <= 0) throw ApiException.BadRequest("corrupt image");
        if (w > MaxDimension || h > MaxDimension) throw ApiException.BadRequest("image is larger than 4096x4096");

        return new ImgInfo(isPng, w, h);
    }

    /// <summary>Fit inside 320x320, keep aspect ratio, never upscale, alpha on white, JPEG q80.</summary>
    public static byte[] Thumbnail(byte[] data, ImgInfo info)
    {
        var (tw, th) = (info.Width, info.Height);
        if (tw > 320 || th > 320)
        {
            var scale = Math.Min(320.0 / tw, 320.0 / th);
            tw = Math.Clamp((int)Math.Round(tw * scale), 1, 320);
            th = Math.Clamp((int)Math.Round(th * scale), 1, 320);
        }

        using var source = Decode(data, info);
        return Render(source, new SKRect(0, 0, info.Width, info.Height), tw, th, 80);
    }

    /// <summary>Center-crop to a square (side = min(w, h)), resize to 128x128, JPEG q85.</summary>
    public static byte[] Avatar(byte[] data, ImgInfo info)
    {
        var side = Math.Min(info.Width, info.Height);
        var x = (info.Width - side) / 2;
        var y = (info.Height - side) / 2;

        using var source = Decode(data, info);
        return Render(source, new SKRect(x, y, x + side, y + side), 128, 128, 85);
    }

    /// <summary>Full decode (after the header check) into RGBA. Corrupt data -> 400.</summary>
    private static SKBitmap Decode(byte[] data, ImgInfo info)
    {
        using var skData = SKData.CreateCopy(data);
        using var codec = SKCodec.Create(skData) ?? throw ApiException.BadRequest("corrupt image");

        var imageInfo = new SKImageInfo(info.Width, info.Height, SKColorType.Rgba8888,
            info.IsPng ? SKAlphaType.Premul : SKAlphaType.Opaque);
        var bitmap = new SKBitmap(imageInfo);
        var result = codec.GetPixels(imageInfo, bitmap.GetPixels());
        if (result != SKCodecResult.Success) // truncated / invalid data
        {
            bitmap.Dispose();
            throw ApiException.BadRequest("corrupt image");
        }

        bitmap.SetImmutable();
        return bitmap;
    }

    /// <summary>Draws <paramref name="src"/> rect of the image on white at w x h, encodes JPEG.</summary>
    private static byte[] Render(SKBitmap bitmap, SKRect src, int w, int h, int quality)
    {
        using var image = SKImage.FromBitmap(bitmap) ?? throw ApiException.BadRequest("corrupt image");
        var info = new SKImageInfo(w, h, SKColorType.Rgba8888, SKAlphaType.Premul);
        using var surface = SKSurface.Create(info) ?? throw new InvalidOperationException("cannot create surface");
        var canvas = surface.Canvas;
        canvas.Clear(SKColors.White); // composite alpha on white
        canvas.DrawImage(image, src, new SKRect(0, 0, w, h), Sampling);
        canvas.Flush();

        using var snapshot = surface.Snapshot();
        using var encoded = snapshot.Encode(SKEncodedImageFormat.Jpeg, quality)
                            ?? throw new InvalidOperationException("JPEG encode failed");
        return encoded.ToArray();
    }
}
