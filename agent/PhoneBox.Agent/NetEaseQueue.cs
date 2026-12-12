using System.Diagnostics;
using System.Text.Json;

namespace PhoneBox.Agent;

/// <summary>One row of the NetEase Cloud Music playback queue.</summary>
public sealed record PlaylistTrack(
    string Id, string Title, string Artist, string Album, long DurationMs, string Cover);

/// <summary>The queue as the lyrics screen shows it: <c>Source</c> is "playingList", "fmPlay" or "none".</summary>
public sealed record PlaylistSnapshot(
    string Source, IReadOnlyList<PlaylistTrack> Items, string? Current, string? Error);

/// <summary>
/// The desktop NetEase Cloud Music playback queue, read from the client's own local files
/// (<c>%LocalAppData%\NetEase\CloudMusic\webdata\file\playingList</c> and <c>fmPlay</c>) — the same read-only
/// sources <see cref="NetEaseProbe"/> uses for the now-playing metadata. Nothing is written and the player is not
/// touched while reading.
/// </summary>
public static class NetEaseQueue
{
    private const int Max = 200;

    public static PlaylistSnapshot Read(string? currentSongId)
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(local)) return new("none", [], currentSongId, "no local app data");
        var baseDir = Path.Combine(local, "NetEase", "CloudMusic", "webdata", "file");

        foreach (var (fileName, arrayKey) in new[] { ("playingList", "list"), ("fmPlay", "queue") })
        {
            var path = Path.Combine(baseDir, fileName);
            if (!File.Exists(path)) continue;
            try
            {
                using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var doc = JsonDocument.Parse(fs);
                if (doc.RootElement.ValueKind != JsonValueKind.Object) continue;
                if (!doc.RootElement.TryGetProperty(arrayKey, out var items) || items.ValueKind != JsonValueKind.Array) continue;

                var rows = new List<PlaylistTrack>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in items.EnumerateArray())
                {
                    if (rows.Count >= Max) break;
                    if (item.ValueKind != JsonValueKind.Object) continue;
                    // playingList wraps the song in "track"; fmPlay keeps it flat
                    var track = fileName == "playingList" && item.TryGetProperty("track", out var tr) && tr.ValueKind == JsonValueKind.Object
                        ? tr
                        : item;
                    var id = IdOf(track) is { Length: > 0 } tid ? tid : IdOf(item);
                    if (id.Length == 0 || !seen.Add(id)) continue;
                    var title = Str(track, "name");
                    if (title.Length == 0) continue;
                    rows.Add(new PlaylistTrack(id, title, ArtistsOf(track), AlbumOf(track), DurationMs(track), CoverOf(track)));
                }
                if (rows.Count > 0) return new(fileName, rows, currentSongId, null);
            }
            catch
            {
                // a half-written file: try the next source
            }
        }
        return new("none", [], currentSongId, "no queue file");
    }

    private static string IdOf(JsonElement el) =>
        el.TryGetProperty("id", out var v)
            ? (v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) ? n.ToString()
              : v.ValueKind == JsonValueKind.String ? (v.GetString() ?? "") : "")
            : "";

    private static string ArtistsOf(JsonElement el)
    {
        foreach (var key in new[] { "artists", "ar" })
        {
            if (!el.TryGetProperty(key, out var arts) || arts.ValueKind != JsonValueKind.Array) continue;
            var names = new List<string>();
            foreach (var a in arts.EnumerateArray())
            {
                if (a.ValueKind == JsonValueKind.Object && Str(a, "name") is { Length: > 0 } n) names.Add(n);
            }
            if (names.Count > 0) return string.Join(", ", names);
        }
        return "";
    }

    private static string AlbumOf(JsonElement el)
    {
        foreach (var key in new[] { "album", "al" })
        {
            if (el.TryGetProperty(key, out var al) && al.ValueKind == JsonValueKind.Object && Str(al, "name") is { Length: > 0 } n)
                return n;
        }
        return "";
    }

    private static string CoverOf(JsonElement el)
    {
        foreach (var key in new[] { "album", "al" })
        {
            if (!el.TryGetProperty(key, out var al) || al.ValueKind != JsonValueKind.Object) continue;
            foreach (var ck in new[] { "cover", "picUrl", "blurPicUrl" })
            {
                if (al.TryGetProperty(ck, out var c) && c.ValueKind == JsonValueKind.String)
                {
                    var s = (c.GetString() ?? "").Trim();
                    if (s.Length > 0) return s;
                }
            }
        }
        foreach (var ck in new[] { "cover", "picUrl" })
        {
            if (el.TryGetProperty(ck, out var c) && c.ValueKind == JsonValueKind.String)
            {
                var s = (c.GetString() ?? "").Trim();
                if (s.Length > 0) return s;
            }
        }
        return "";
    }

    private static long DurationMs(JsonElement el)
    {
        foreach (var key in new[] { "dt", "duration" })
        {
            if (!el.TryGetProperty(key, out var d) || d.ValueKind != JsonValueKind.Number || !d.TryGetDouble(out var v)) continue;
            if (!double.IsFinite(v) || v <= 0) continue;
            var ms = v < 1000 ? (long)(v * 1000) : (long)v;
            if (ms is > 0 and < 86_400_000) return ms;
        }
        return 0;
    }

    private static string Str(JsonElement el, string name) =>
        el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? (v.GetString() ?? "").Trim() : "";
}

/// <summary>
/// Starts a song in the desktop NetEase Cloud Music. The player registers <c>orpheus://</c> as
/// <c>"cloudmusic.exe" --webcmd="%1"</c>, so handing the URL to the shell is enough: a running player takes it in its
/// own instance and switches tracks without opening a second window. When the scheme is not registered (a portable
/// copy started by hand) the executable found next is launched with the same <c>--webcmd</c> argument.
/// </summary>
public static class NetEasePlay
{
    public static (bool Ok, string? Error) Start(long songId)
    {
        if (!OperatingSystem.IsWindows()) return (false, "desktop NetEase Cloud Music runs on Windows only");
        if (songId <= 0) return (false, "bad song id");
        var url = $"orpheus://song/{songId}";

        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose();
            return (true, null);
        }
        catch (Exception ex)
        {
            if (Executable() is { Length: > 0 } exe)
            {
                try
                {
                    Process.Start(new ProcessStartInfo(exe) { Arguments = $"--webcmd=\"{url}\"", UseShellExecute = false })?.Dispose();
                    return (true, null);
                }
                catch (Exception inner)
                {
                    return (false, inner.Message);
                }
            }
            return (false, ex.Message);
        }
    }

    private static string Executable()
    {
        // the player that is playing right now knows where it lives, wherever it was installed (H:\软件\CloudMusic here)
        foreach (var p in Process.GetProcessesByName("cloudmusic"))
        {
            try
            {
                if (p.MainModule?.FileName is { Length: > 0 } running && File.Exists(running)) return running;
            }
            catch
            {
                // a player started by another user: not readable, fall back to the usual folders
            }
        }
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var candidates = new List<string>
        {
            Path.Combine(local, "NetEase", "CloudMusic", "cloudmusic.exe"),
        };
        // both Program Files spellings, on every drive: a portable copy usually sits next to the profile's default one
        foreach (var env in new[] { "ProgramFiles(x86)", "ProgramFiles", "ProgramW6432" })
        {
            var root = Environment.GetEnvironmentVariable(env);
            if (!string.IsNullOrEmpty(root))
                candidates.Add(Path.Combine(root, "NetEase", "CloudMusic", "cloudmusic.exe"));
        }
        foreach (var drive in new[] { "C:", "D:", "E:", "F:", "G:", "H:" })
        {
            candidates.Add(Path.Combine(drive + Path.DirectorySeparatorChar, "Program Files (x86)", "NetEase", "CloudMusic", "cloudmusic.exe"));
            candidates.Add(Path.Combine(drive + Path.DirectorySeparatorChar, "Program Files", "NetEase", "CloudMusic", "cloudmusic.exe"));
            candidates.Add(Path.Combine(drive + Path.DirectorySeparatorChar, "软件", "CloudMusic", "cloudmusic.exe"));
        }
        foreach (var c in candidates) if (File.Exists(c)) return c;
        return "";
    }
}
