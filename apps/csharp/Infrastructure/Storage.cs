using System.Net;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using SocialApi.Config;

namespace SocialApi.Infrastructure;

/// <summary>MinIO / S3 access (path-style) for media originals, thumbnails and avatars.</summary>
public sealed class Storage : IDisposable
{
    private readonly AmazonS3Client _s3;
    private readonly string _bucket;

    public Storage(AppConfig cfg)
    {
        _bucket = cfg.S3Bucket;
        var s3Config = new AmazonS3Config
        {
            ServiceURL = cfg.S3Endpoint,
            ForcePathStyle = true,
            AuthenticationRegion = cfg.S3Region,
            UseHttp = cfg.S3Endpoint.StartsWith("http://", StringComparison.OrdinalIgnoreCase),
            Timeout = TimeSpan.FromSeconds(15),
            MaxErrorRetry = 2,
            // MinIO compatibility: only send / validate checksums when the API requires them.
            RequestChecksumCalculation = RequestChecksumCalculation.WHEN_REQUIRED,
            ResponseChecksumValidation = ResponseChecksumValidation.WHEN_REQUIRED,
        };
        _s3 = new AmazonS3Client(new BasicAWSCredentials(cfg.S3AccessKey, cfg.S3SecretKey), s3Config);
    }

    public string Bucket => _bucket;

    /// <summary>Creates the bucket if it does not exist (SPEC §1 startup).</summary>
    public async Task EnsureBucket(CancellationToken ct)
    {
        if (await BucketExists(ct)) return;
        try
        {
            await _s3.PutBucketAsync(new PutBucketRequest { BucketName = _bucket, UseClientRegion = true }, ct);
        }
        catch (AmazonS3Exception ex) when (ex.ErrorCode is "BucketAlreadyOwnedByYou" or "BucketAlreadyExists")
        {
            // created by someone else in the meantime
        }
    }

    public async Task<bool> BucketExists(CancellationToken ct)
    {
        try
        {
            await _s3.GetBucketLocationAsync(new GetBucketLocationRequest { BucketName = _bucket }, ct);
            return true;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return false;
        }
    }

    public async Task Put(string key, byte[] data, string contentType, CancellationToken ct)
    {
        using var ms = new MemoryStream(data, writable: false);
        await _s3.PutObjectAsync(new PutObjectRequest
        {
            BucketName = _bucket,
            Key = key,
            InputStream = ms,
            AutoCloseStream = false,
            ContentType = contentType,
            UseChunkEncoding = false,
        }, ct);
    }

    /// <summary>Streams an object into the response. Returns false when it does not exist.</summary>
    public async Task<bool> CopyTo(string key, HttpContext ctx, string contentType, string? cacheControl = null)
    {
        GetObjectResponse obj;
        try
        {
            obj = await _s3.GetObjectAsync(new GetObjectRequest { BucketName = _bucket, Key = key }, ctx.RequestAborted);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            return false;
        }

        using (obj)
        {
            var res = ctx.Response;
            res.StatusCode = 200;
            res.ContentType = contentType;
            if (obj.ContentLength >= 0) res.ContentLength = obj.ContentLength;
            if (cacheControl is not null) res.Headers.CacheControl = cacheControl;
            await obj.ResponseStream.CopyToAsync(res.Body, ctx.RequestAborted);
        }
        return true;
    }

    public void Dispose() => _s3.Dispose();
}
