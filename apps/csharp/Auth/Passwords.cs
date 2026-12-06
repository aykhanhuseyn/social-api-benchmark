namespace SocialApi.Auth;

/// <summary>bcrypt cost 10 (BCrypt.Net-Next, plain mode; verifies $2a$ and $2b$).</summary>
public static class Passwords
{
    public const int Cost = 10;

    // Fixed dummy hash for unknown users: same cost so timing does not reveal whether a user exists.
    private static readonly string DummyHash = BCrypt.Net.BCrypt.HashPassword("dummy-password-for-timing", Cost);

    // bcrypt is pure CPU work (~50 ms). In .NET it runs on a thread-pool thread, which is fine:
    // there is no event loop to block. Task.Run would only add a hop to another pool thread.
    public static string Hash(string password) => BCrypt.Net.BCrypt.HashPassword(password, Cost);

    public static bool Verify(string password, string hash)
    {
        try
        {
            return BCrypt.Net.BCrypt.Verify(password, hash);
        }
        catch (BCrypt.Net.SaltParseException)
        {
            return false;
        }
    }

    public static void DummyVerify(string password) => Verify(password, DummyHash);

    /// <summary>Forces the static dummy hash to be computed at startup, not on the first login.</summary>
    public static void Warmup() => _ = DummyHash.Length;
}
