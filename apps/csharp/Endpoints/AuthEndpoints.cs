using System.Text.Json;
using Npgsql;
using SocialApi.Auth;
using SocialApi.Data;
using SocialApi.Http;
using SocialApi.Infrastructure;
using SocialApi.Models;

namespace SocialApi.Endpoints;

public static class AuthEndpoints
{
    public static void MapAuth(this IEndpointRouteBuilder app, AppServices s)
    {
        app.Post("/api/auth/register", s, Register);                 // 3 [public]
        app.Post("/api/auth/login", s, Login);                       // 4 [public]
        app.Post("/api/auth/refresh", s, Refresh).RequireUser();     // 5
    }

    private static async Task Register(HttpContext ctx, AppServices s)
    {
        var req = await ctx.ReadJson(Json.Ctx.RegisterRequest);

        var username = req.Username ?? throw ApiException.BadRequest("username is required");
        if (!Validation.Username().IsMatch(username))
            throw ApiException.BadRequest("username must match ^[A-Za-z0-9_]{3,30}$");

        var email = req.Email ?? throw ApiException.BadRequest("email is required");
        if (email.Length > 254 || !Validation.IsCleanText(email) || !Validation.Email().IsMatch(email))
            throw ApiException.BadRequest("invalid email");
        email = email.ToLowerInvariant();

        var password = Validation.Password(req.Password, "password");
        var displayName = req.DisplayName is null ? username : Validation.Text(req.DisplayName, "display_name", 1, 50);

        var hash = Passwords.Hash(password);

        Me me;
        try
        {
            await using var cmd = s.Db.CreateCommand("""
                INSERT INTO users (username, email, password_hash, display_name)
                VALUES ($1, $2, $3, $4)
                RETURNING id, created_at
                """).P(username).P(email).P(hash).P(displayName);
            await using var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted);
            await r.ReadAsync(ctx.RequestAborted);
            me = new Me
            {
                Id = r.GetInt64(0),
                Username = username,
                Email = email,
                DisplayName = displayName,
                Bio = "",
                AvatarUrl = null,
                CreatedAt = r.GetDateTime(1),
            };
        }
        catch (PostgresException ex) when (ex.IsUniqueViolation())
        {
            throw ApiException.Conflict("username or email already taken");
        }

        await ctx.Json(new AuthResponse(s.Jwt.Issue(me.Id), me), Json.Ctx.AuthResponse, 201);
    }

    private static async Task Login(HttpContext ctx, AppServices s)
    {
        var req = await ctx.ReadJson(Json.Ctx.LoginRequest);

        // SPEC §4: a username that cannot exist, or a password that is not a string of 1..72 chars,
        // fails at once with no Redis or DB call (keeps rate-limit keys small and bounded).
        var username = StringOrNull(req.Username);
        var password = StringOrNull(req.Password);
        if (username is null || !Validation.Username().IsMatch(username)
            || password is null || Validation.CodePoints(password) is < 1 or > 72)
            throw ApiException.Unauthorized("invalid username or password");

        var lower = username.ToLowerInvariant(); // ASCII only (regex above) = SQL lower()

        // Rate limit first (SPEC §4).
        if (await s.Cache.LoginAttempt(lower) > 10) throw ApiException.RateLimited();

        Me? me = null;
        string? hash = null;
        await using (var cmd = s.Db.CreateCommand(
            "SELECT " + Users.PublicColumns + ", password_hash FROM users WHERE lower(username) = lower($1)").P(username))
        await using (var r = await cmd.ExecuteReaderAsync(ctx.RequestAborted))
        {
            if (await r.ReadAsync(ctx.RequestAborted))
            {
                me = Users.ReadMe(r);
                hash = r.GetString(10);
            }
        }

        if (me is null || hash is null)
        {
            Passwords.DummyVerify(password); // no timing leak for unknown users
            throw ApiException.Unauthorized("invalid username or password");
        }

        if (!Passwords.Verify(password, hash))
            throw ApiException.Unauthorized("invalid username or password");

        await ctx.Json(new AuthResponse(s.Jwt.Issue(me.Id), me), Json.Ctx.AuthResponse);
    }

    /// <summary>The JSON string value, or null for any other JSON type or an untranscodable string.</summary>
    private static string? StringOrNull(JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.String) return null;
        try
        {
            return e.GetString();
        }
        catch (InvalidOperationException)
        {
            return null; // e.g. a lone surrogate escape
        }
    }

    private static Task Refresh(HttpContext ctx, AppServices s)
        => ctx.Json(new TokenResponse(s.Jwt.Issue(ctx.Me())), Json.Ctx.TokenResponse);
}
