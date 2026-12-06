using System.Buffers.Binary;
using System.IO.Compression;

namespace SocialApi.Imaging;

/// <summary>
/// Pixel-exact generated PNGs (SPEC §7.3 identicon, §7.4 activity chart).
/// Pixels are written into an RGB buffer and encoded by a tiny PNG writer (8-bit RGB, no
/// color management, no metadata), so the output pixels are exactly the computed values.
/// </summary>
public static class Generated
{
    /// <summary>250x250, 5x5 grid of 50 px cells, mirrored columns. <paramref name="h"/> = SHA-256 bytes.</summary>
    public static byte[] Identicon(ReadOnlySpan<byte> h)
    {
        const int size = 250, cell = 50;
        var canvas = new RgbCanvas(size, size, 240, 240, 240);
        for (var r = 0; r < 5; r++)
        {
            for (var c = 0; c < 3; c++)
            {
                if ((h[3 + r * 3 + c] & 1) != 0) continue; // ON when even
                canvas.Fill(c * cell, r * cell, c * cell + cell - 1, r * cell + cell - 1, h[0], h[1], h[2]);
                var m = 4 - c;
                canvas.Fill(m * cell, r * cell, m * cell + cell - 1, r * cell + cell - 1, h[0], h[1], h[2]);
            }
        }
        return canvas.ToPng();
    }

    /// <summary>600x200 bar chart of 30 daily counts (index 0 = 29 days ago).</summary>
    public static byte[] ActivityChart(long[] counts)
    {
        var canvas = new RgbCanvas(600, 200, 255, 255, 255);
        canvas.Fill(5, 190, 594, 190, 156, 163, 175); // axis

        long max = 0;
        foreach (var c in counts) max = Math.Max(max, c);

        for (var i = 0; i < counts.Length && i < 30; i++)
        {
            var h = max == 0 ? 0 : (int)((counts[i] * 170 + max / 2) / max);
            if (h <= 0) continue;
            var x0 = 10 + 19 * i;
            canvas.Fill(x0, 190 - h, x0 + 14, 189, 59, 130, 246);
        }
        return canvas.ToPng();
    }

    /// <summary>
    /// RGB pixels stored directly as PNG scanlines: each row is one filter-type byte (0 = None)
    /// followed by w*3 bytes, so the buffer is deflated as is, without a copy.
    /// </summary>
    private sealed class RgbCanvas
    {
        private readonly int _w, _h, _stride;
        private readonly byte[] _px; // (1 + w*3) * h

        public RgbCanvas(int w, int h, byte r, byte g, byte b)
        {
            _w = w;
            _h = h;
            _stride = 1 + w * 3;
            _px = new byte[_stride * h]; // filter bytes stay 0
            Fill(0, 0, w - 1, h - 1, r, g, b);
        }

        /// <summary>Fills the inclusive rectangle [x0..x1] x [y0..y1].</summary>
        public void Fill(int x0, int y0, int x1, int y1, byte r, byte g, byte b)
        {
            x0 = Math.Max(0, x0); y0 = Math.Max(0, y0);
            x1 = Math.Min(_w - 1, x1); y1 = Math.Min(_h - 1, y1);
            for (var y = y0; y <= y1; y++)
            {
                var i = y * _stride + 1 + x0 * 3;
                for (var x = x0; x <= x1; x++, i += 3)
                {
                    _px[i] = r;
                    _px[i + 1] = g;
                    _px[i + 2] = b;
                }
            }
        }

        public byte[] ToPng()
        {
            // zlib level: CompressionLevel.Optimal = zlib(-ng) default level 6, the same default as
            // Go image/png and sharp. Filter type None on every row (sharp's default, adaptiveFiltering=false).
            byte[] idat;
            using (var compressed = new MemoryStream())
            {
                using (var z = new ZLibStream(compressed, CompressionLevel.Optimal, leaveOpen: true))
                    z.Write(_px);
                idat = compressed.ToArray();
            }

            using var png = new MemoryStream(idat.Length + 64);
            png.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

            Span<byte> ihdr = stackalloc byte[13];
            BinaryPrimitives.WriteInt32BigEndian(ihdr, _w);
            BinaryPrimitives.WriteInt32BigEndian(ihdr[4..], _h);
            ihdr[8] = 8;  // bit depth
            ihdr[9] = 2;  // color type RGB
            ihdr[10] = 0; // deflate
            ihdr[11] = 0; // adaptive filtering
            ihdr[12] = 0; // no interlace
            WriteChunk(png, "IHDR"u8, ihdr);
            WriteChunk(png, "IDAT"u8, idat);
            WriteChunk(png, "IEND"u8, []);
            return png.ToArray();
        }

        private static void WriteChunk(Stream s, ReadOnlySpan<byte> type, ReadOnlySpan<byte> data)
        {
            Span<byte> u32 = stackalloc byte[4];
            BinaryPrimitives.WriteInt32BigEndian(u32, data.Length);
            s.Write(u32);
            s.Write(type);
            s.Write(data);
            var crc = Crc32.Update(Crc32.Update(0xFFFFFFFFu, type), data) ^ 0xFFFFFFFFu;
            BinaryPrimitives.WriteUInt32BigEndian(u32, crc);
            s.Write(u32);
        }
    }

    private static class Crc32
    {
        private static readonly uint[] Table = BuildTable();

        private static uint[] BuildTable()
        {
            var t = new uint[256];
            for (uint n = 0; n < 256; n++)
            {
                var c = n;
                for (var k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
                t[n] = c;
            }
            return t;
        }

        public static uint Update(uint crc, ReadOnlySpan<byte> data)
        {
            foreach (var b in data) crc = Table[(crc ^ b) & 0xFF] ^ (crc >> 8);
            return crc;
        }
    }
}
