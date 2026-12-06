using Npgsql;
using NpgsqlTypes;

namespace SocialApi.Infrastructure;

public static class Db
{
    public const string UniqueViolation = "23505";
    public const string ForeignKeyViolation = "23503";

    /// <summary>Converts <c>postgres://user:pass@host:port/db</c> into an Npgsql data source.</summary>
    public static NpgsqlDataSource CreateDataSource(string databaseUrl, int poolMax)
    {
        if (!Uri.TryCreate(databaseUrl, UriKind.Absolute, out var uri)
            || (uri.Scheme != "postgres" && uri.Scheme != "postgresql"))
            throw new InvalidOperationException("DATABASE_URL must be postgres://user:pass@host:port/db");

        var userInfo = uri.UserInfo.Split(':', 2);
        var csb = new NpgsqlConnectionStringBuilder
        {
            Host = uri.Host,
            Port = uri.IsDefaultPort || uri.Port <= 0 ? 5432 : uri.Port,
            Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')),
            Username = Uri.UnescapeDataString(userInfo[0]),
            Password = userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : null,
            MaxPoolSize = poolMax,
            MinPoolSize = 0,
            MaxAutoPrepare = 128,
            AutoPrepareMinUsages = 2,
            NoResetOnClose = true,     // we never change session state
            // Private compose network, server has no TLS / Kerberos: skip the TLS and GSS probes on connect.
            SslMode = SslMode.Disable,
            GssEncryptionMode = GssEncryptionMode.Disable,
            Timeout = 15,              // pool acquire / connect timeout (s)
            CommandTimeout = 30,       // SPEC §9: statement timeout <= 30 s
            ApplicationName = "social-csharp",
        };

        var builder = new NpgsqlDataSourceBuilder(csb.ConnectionString);
        return builder.Build();
    }

    public static bool IsUniqueViolation(this PostgresException ex) => ex.SqlState == UniqueViolation;
    public static bool IsForeignKeyViolation(this PostgresException ex) => ex.SqlState == ForeignKeyViolation;

    // ------------------------------------------------------------ typed positional parameters

    public static NpgsqlCommand P(this NpgsqlCommand cmd, long value)
    {
        cmd.Parameters.Add(new NpgsqlParameter<long> { TypedValue = value });
        return cmd;
    }

    public static NpgsqlCommand P(this NpgsqlCommand cmd, int value)
    {
        cmd.Parameters.Add(new NpgsqlParameter<int> { TypedValue = value });
        return cmd;
    }

    public static NpgsqlCommand P(this NpgsqlCommand cmd, long? value)
    {
        cmd.Parameters.Add(new NpgsqlParameter
        {
            NpgsqlDbType = NpgsqlDbType.Bigint,
            Value = value.HasValue ? value.Value : DBNull.Value,
        });
        return cmd;
    }

    public static NpgsqlCommand P(this NpgsqlCommand cmd, string value)
    {
        cmd.Parameters.Add(new NpgsqlParameter<string> { TypedValue = value, NpgsqlDbType = NpgsqlDbType.Text });
        return cmd;
    }

    public static NpgsqlCommand PNullableText(this NpgsqlCommand cmd, string? value)
    {
        cmd.Parameters.Add(new NpgsqlParameter
        {
            NpgsqlDbType = NpgsqlDbType.Text,
            Value = value is null ? DBNull.Value : value,
        });
        return cmd;
    }

    public static NpgsqlCommand P(this NpgsqlCommand cmd, string[] value)
    {
        cmd.Parameters.Add(new NpgsqlParameter<string[]>
        {
            TypedValue = value,
            NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text,
        });
        return cmd;
    }

    public static NpgsqlCommand Cmd(this NpgsqlConnection conn, string sql, NpgsqlTransaction? tx = null)
        => new(sql, conn, tx);
}
