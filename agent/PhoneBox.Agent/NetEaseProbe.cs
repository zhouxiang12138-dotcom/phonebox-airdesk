// SPDX-License-Identifier: GPL-3.0-or-later
// Ported from AirDesk (https://github.com/1105355879zzy/AirDesk, GPL-3.0) netease_probe.py
// Modified for PhoneBox-AirDesk on 2026-12-07: C#/.NET 10 P/Invoke port with winsqlite3.dll liked lookup and HD cover URL extraction.

using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace PhoneBox.Agent;

internal sealed record NetEaseReading(
    bool IsPlaying,
    bool IsPaused,
    bool IsBuffering,
    long PositionMs,
    long DurationMs,
    string SongId,
    string Title,
    string Artist,
    string Album,
    string CoverUrl);

/// <summary>
/// Read-only playback progress and song-ID probe for desktop NetEase Cloud Music (cloudmusic.exe) on Windows,
/// ported from AirDesk's netease_probe.py. NetEase Cloud Music 3.x does not publish timeline position/duration
/// over Windows SMTC, so this provides accurate live progress and exact song IDs for synced bilingual lyrics.
/// </summary>
internal sealed class NetEaseProbe : IDisposable
{
    private const uint ProcessQueryInformation = 0x0400;
    private const uint ProcessVmRead = 0x0010;
    private const uint ListModulesAll = 0x03;
    private const int MaxModuleBytes = 80 * 1024 * 1024;
    private const long BufferingTimeoutMs = 1500;
    private const long ScanCooldownMs = 3000;

    private static readonly short[] AudioPlayerPattern = ParsePattern(
        "48 8D 0D ? ? ? ? E8 ? ? ? ? 48 8D 0D ? ? ? ? E8 ? ? ? ? 90 " +
        "48 8D 0D ? ? ? ? E8 ? ? ? ? 48 8D 05 ? ? ? ? 48 8D A5 ? ? ? ? " +
        "5F 5D C3 CC CC CC CC CC 48 89 4C 24 ? 55 57 48 81 EC ? ? ? ? " +
        "48 8D 6C 24 ? 48 8D 7C 24");

    private static readonly short[] AudioSchedulePattern = ParsePattern(
        "66 0F 2E 0D ? ? ? ? 7A ? 75 ? 66 0F 2E 15");

    private readonly Lock _gate = new();
    private int _pid;
    private nint _handle;
    private nuint _playerPtr;
    private nuint _schedulePtr;
    private long _lastScanMs = long.MinValue / 2;
    private long? _bufferingSinceMs;
    private (string SongId, string Title, string Artist, string Album, long DurationMs, string CoverUrl)? _metaCache;
    private (long MtimeTicks, long Length, HashSet<string> Ids)? _likedCache;

    [StructLayout(LayoutKind.Sequential)]
    private struct ModuleInfo
    {
        public nint BaseOfDll;
        public uint SizeOfImage;
        public nint EntryPoint;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern nint OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(nint handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(nint handle, nuint baseAddress, byte[] buffer, nuint size, out nuint bytesRead);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(nint handle, out uint exitCode);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcessModulesEx(nint handle, [Out] nint[] modules, uint cb, out uint needed, uint filterFlag);

    [DllImport("psapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetModuleBaseNameW(nint handle, nint module, [Out] char[] baseName, uint size);

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool GetModuleInformation(nint handle, nint module, out ModuleInfo info, uint cb);

    // Windows built-in SQLite (C:\Windows\System32\winsqlite3.dll) for read-only webdb.dat liked lookup
    private const int SqliteOpenReadOnly = 0x00000001;
    private const int SqliteOpenUri = 0x00000040;
    private const int SqliteRow = 100;

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_open_v2([MarshalAs(UnmanagedType.LPUTF8Str)] string filename, out nint db, int flags, nint vfs);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_close(nint db);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_busy_timeout(nint db, int ms);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_prepare_v2(nint db, [MarshalAs(UnmanagedType.LPUTF8Str)] string sql, int nByte, out nint stmt, out nint tail);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_step(nint stmt);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_finalize(nint stmt);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_column_count(nint stmt);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern nint sqlite3_column_name(nint stmt, int i);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern nint sqlite3_column_text(nint stmt, int i);

    [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int sqlite3_bind_text(nint stmt, int idx, [MarshalAs(UnmanagedType.LPUTF8Str)] string val, int n, nint destructor);

    // Win32 SendInput / RegisterHotKey for NetEase global like hotkey (Ctrl+Alt+L)
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(nint hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(nint hWnd, int id);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, Input[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct KeybdInput
    {
        public ushort Vk;
        public ushort Scan;
        public uint Flags;
        public uint Time;
        public nuint ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int Dx;
        public int Dy;
        public uint MouseData;
        public uint Flags;
        public uint Time;
        public nuint ExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MouseInput Mi;
        [FieldOffset(0)] public KeybdInput Ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Type;
        public InputUnion U;
    }

    private static short[] ParsePattern(string text) =>
        text.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .Select(tok => tok == "?" ? (short)-1 : Convert.ToInt16(tok, 16))
            .ToArray();

    private static List<int> FindPattern(byte[] buf, short[] pattern)
    {
        var hits = new List<int>(2);
        var patLen = pattern.Length;
        if (patLen == 0 || buf.Length < patLen) return hits;

        // First fixed byte as anchor for fast Span.IndexOf scan
        var anchorIdx = -1;
        byte anchorByte = 0;
        for (var i = 0; i < patLen; i++)
        {
            if (pattern[i] >= 0) { anchorIdx = i; anchorByte = (byte)pattern[i]; break; }
        }
        if (anchorIdx < 0) return hits;

        var span = buf.AsSpan();
        var limit = buf.Length - patLen;
        var searchPos = anchorIdx;
        while (searchPos <= limit + anchorIdx)
        {
            var rel = span[searchPos..].IndexOf(anchorByte);
            if (rel < 0) break;
            var start = searchPos + rel - anchorIdx;
            if (start > limit) break;
            var matched = true;
            for (var j = 0; j < patLen; j++)
            {
                var p = pattern[j];
                if (p >= 0 && buf[start + j] != (byte)p) { matched = false; break; }
            }
            if (matched)
            {
                hits.Add(start);
                if (hits.Count >= 2) break;
            }
            searchPos = start + anchorIdx + 1;
        }
        return hits;
    }

    private static byte[]? ReadBytes(nint handle, nuint addr, int size)
    {
        if (handle == 0 || addr == 0 || size <= 0) return null;
        var buf = new byte[size];
        if (!ReadProcessMemory(handle, addr, buf, (nuint)size, out var read) || read != (nuint)size)
            return null;
        return buf;
    }

    private static long ParseDurationMs(JsonElement track)
    {
        double val = 0;
        if (track.TryGetProperty("duration", out var d1) && d1.ValueKind == JsonValueKind.Number) val = d1.GetDouble();
        if (val <= 0 && track.TryGetProperty("dt", out var d2) && d2.ValueKind == JsonValueKind.Number) val = d2.GetDouble();
        if (!double.IsFinite(val) || val <= 0) return 0;
        var ms = val < 1000 ? (long)(val * 1000) : (long)val;
        return ms is > 0 and < 86_400_000 ? ms : 0;
    }

    private static (string Title, string Artist, string Album, long DurationMs, string CoverUrl) LookupLocalMetadata(string songId)
    {
        var fallback = ("", "", "", 0L, "");
        if (string.IsNullOrEmpty(songId)) return fallback;
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(local)) return fallback;
        var baseDir = Path.Combine(local, "NetEase", "CloudMusic", "webdata", "file");

        var found = false;
        foreach (var (fileName, arrayKey) in new[] { ("playingList", "list"), ("fmPlay", "queue") })
        {
            var path = Path.Combine(baseDir, fileName);
            if (!File.Exists(path)) continue;
            try
            {
                using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var doc = JsonDocument.Parse(fs);
                if (doc.RootElement.ValueKind != JsonValueKind.Object) continue;
                if (!doc.RootElement.TryGetProperty(arrayKey, out var items) || items.ValueKind != JsonValueKind.Array) continue;
                foreach (var item in items.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object) continue;
                    if (!item.TryGetProperty("id", out var idEl) || idEl.ToString() != songId) continue;
                    var track = fileName == "playingList" && item.TryGetProperty("track", out var tr) && tr.ValueKind == JsonValueKind.Object
                        ? tr
                        : item;
                    var title = track.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "";
                    var album = "";
                    var coverUrl = "";
                    if ((track.TryGetProperty("album", out var al) || track.TryGetProperty("al", out al)) && al.ValueKind == JsonValueKind.Object)
                    {
                        if (al.TryGetProperty("name", out var an) && an.ValueKind == JsonValueKind.String)
                            album = an.GetString() ?? "";
                        if (al.TryGetProperty("cover", out var c1) && c1.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(c1.GetString()))
                            coverUrl = c1.GetString()!.Trim();
                        else if (al.TryGetProperty("picUrl", out var c2) && c2.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(c2.GetString()))
                            coverUrl = c2.GetString()!.Trim();
                    }
                    var artist = "";
                    if ((track.TryGetProperty("artists", out var arts) || track.TryGetProperty("ar", out arts)) && arts.ValueKind == JsonValueKind.Array)
                    {
                        var names = new List<string>();
                        foreach (var a in arts.EnumerateArray())
                        {
                            if (a.ValueKind == JsonValueKind.Object && a.TryGetProperty("name", out var an) && an.ValueKind == JsonValueKind.String)
                            {
                                var s = an.GetString();
                                if (!string.IsNullOrEmpty(s)) names.Add(s);
                            }
                        }
                        artist = string.Join(", ", names);
                    }
                    var meta = (title, artist, album, ParseDurationMs(track), coverUrl);
                    if (!found) { fallback = meta; found = true; }
                    if (coverUrl.Length > 0) return (fallback.Item1, fallback.Item2, fallback.Item3, fallback.Item4, coverUrl);
                }
            }
            catch { }
        }
        return fallback;
    }

    /// <summary>Checks whether <paramref name="songId"/> is in the user's local NetEase favorites playlist (webdb.dat).</summary>
    public bool IsLiked(string? songId)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrEmpty(songId)) return false;
        lock (_gate)
        {
            var liked = LoadLikedSongIdsLocked();
            return liked.Contains(songId);
        }
    }

    private HashSet<string> LoadLikedSongIdsLocked()
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(local)) return [];
        var path = Path.Combine(local, "NetEase", "CloudMusic", "Library", "webdb.dat");
        try
        {
            var fi = new FileInfo(path);
            if (!fi.Exists) return [];
            var mtime = fi.LastWriteTimeUtc.Ticks;
            var len = fi.Length;
            if (_likedCache is { } cached && cached.MtimeTicks == mtime && cached.Length == len)
                return cached.Ids;

            var uri = new Uri(fi.FullName).AbsoluteUri + "?mode=ro&immutable=0";
            if (sqlite3_open_v2(uri, out var db, SqliteOpenReadOnly | SqliteOpenUri, 0) != 0 || db == 0)
            {
                if (db != 0) sqlite3_close(db);
                return _likedCache?.Ids ?? [];
            }
            try
            {
                sqlite3_busy_timeout(db, 60);
                var favoritePlaylistIds = new List<string>();
                if (sqlite3_prepare_v2(db, "SELECT * FROM web_playlist", -1, out var stmt, out _) == 0 && stmt != 0)
                {
                    try
                    {
                        var colCount = sqlite3_column_count(stmt);
                        var colNames = new string[colCount];
                        for (var i = 0; i < colCount; i++)
                            colNames[i] = Marshal.PtrToStringUTF8(sqlite3_column_name(stmt, i)) ?? "";

                        while (sqlite3_step(stmt) == SqliteRow)
                        {
                            string? plJson = null, pid = null, idCol = null;
                            for (var i = 0; i < colCount; i++)
                            {
                                var valPtr = sqlite3_column_text(stmt, i);
                                if (valPtr == 0) continue;
                                var val = Marshal.PtrToStringUTF8(valPtr);
                                if (colNames[i] is "playlist" or "jsonStr") plJson ??= val;
                                else if (colNames[i] == "pid") pid = val;
                                else if (colNames[i] == "id") idCol = val;
                            }
                            if (string.IsNullOrEmpty(plJson)) continue;
                            try
                            {
                                using var doc = JsonDocument.Parse(plJson);
                                var root = doc.RootElement;
                                if (root.ValueKind != JsonValueKind.Object) continue;
                                if (!root.TryGetProperty("specialType", out var st) || st.ValueKind != JsonValueKind.Number || st.GetInt32() != 5)
                                    continue;
                                if (root.TryGetProperty("subscribed", out var sub) && sub.ValueKind != JsonValueKind.False)
                                    continue;
                                var plId = root.TryGetProperty("id", out var rid) ? rid.ToString() : (pid ?? idCol);
                                if (!string.IsNullOrEmpty(plId)) favoritePlaylistIds.Add(plId);
                            }
                            catch { }
                        }
                    }
                    finally { sqlite3_finalize(stmt); }
                }

                var best = new HashSet<string>(StringComparer.Ordinal);
                foreach (var plId in favoritePlaylistIds)
                {
                    if (sqlite3_prepare_v2(db, "SELECT jsonStr FROM playlistTrackIds WHERE id = ?", -1, out var s2, out _) != 0 || s2 == 0)
                        continue;
                    try
                    {
                        sqlite3_bind_text(s2, 1, plId, -1, (nint)(-1));
                        if (sqlite3_step(s2) == SqliteRow)
                        {
                            var ptr = sqlite3_column_text(s2, 0);
                            if (ptr != 0)
                            {
                                var json = Marshal.PtrToStringUTF8(ptr);
                                if (!string.IsNullOrEmpty(json))
                                {
                                    using var doc = JsonDocument.Parse(json);
                                    if (doc.RootElement.TryGetProperty("trackIds", out var tracks) && tracks.ValueKind == JsonValueKind.Array)
                                    {
                                        var candidate = new HashSet<string>(StringComparer.Ordinal);
                                        foreach (var item in tracks.EnumerateArray())
                                        {
                                            if (item.ValueKind == JsonValueKind.Object && item.TryGetProperty("id", out var tid))
                                            {
                                                var s = tid.ToString();
                                                if (!string.IsNullOrEmpty(s)) candidate.Add(s);
                                            }
                                        }
                                        if (candidate.Count > best.Count) best = candidate;
                                    }
                                }
                            }
                        }
                    }
                    catch { }
                    finally { sqlite3_finalize(s2); }
                }
                _likedCache = (mtime, len, best);
                return best;
            }
            finally { sqlite3_close(db); }
        }
        catch
        {
            return _likedCache?.Ids ?? [];
        }
    }

    /// <summary>Triggers NetEase Cloud Music's global Like hotkey (Ctrl+Alt+L) via Win32 SendInput.</summary>
    public static string TriggerLikeHotkey()
    {
        if (!OperatingSystem.IsWindows()) return "unsupported";
        const uint modAlt = 0x0001, modCtrl = 0x0002, modNoRepeat = 0x4000;
        const ushort vkCtrl = 0x11, vkAlt = 0x12, vkL = 0x4C;
        const uint keyUp = 0x0002;
        try
        {
            // If we can register Ctrl+Alt+L ourselves, NetEase hasn't enabled global hotkeys
            if (RegisterHotKey(0, 0xA1D, modCtrl | modAlt | modNoRepeat, vkL))
            {
                UnregisterHotKey(0, 0xA1D);
                return "hotkey_not_registered";
            }

            ushort[] vks = [vkCtrl, vkAlt, vkL];
            var scans = new ushort[vks.Length];
            for (var i = 0; i < vks.Length; i++)
            {
                scans[i] = (ushort)MapVirtualKeyW(vks[i], 0);
                if (scans[i] == 0) return "failed";
            }

            var size = Marshal.SizeOf<Input>();
            var down = new Input[vks.Length];
            for (var i = 0; i < vks.Length; i++)
                down[i] = new Input { Type = 1, U = new InputUnion { Ki = new KeybdInput { Vk = vks[i], Scan = scans[i], Flags = 0 } } };

            var pressed = SendInput((uint)down.Length, down, size);
            if (pressed == 0)
                return Marshal.GetLastWin32Error() == 5 ? "access_denied" : "failed";

            Thread.Sleep(30);

            var releaseCount = (int)pressed;
            var up = new Input[releaseCount];
            for (var i = 0; i < releaseCount; i++)
            {
                var idx = releaseCount - 1 - i;
                up[i] = new Input { Type = 1, U = new InputUnion { Ki = new KeybdInput { Vk = vks[idx], Scan = scans[idx], Flags = keyUp } } };
            }
            var released = SendInput((uint)up.Length, up, size);
            return pressed == vks.Length && released == releaseCount ? "sent" : "failed";
        }
        catch
        {
            return "failed";
        }
    }

    private NetEaseReading? ReadFromHandle(nint handle, nuint playerPtr, nuint schedulePtr, bool allowBuffering)
    {
        var schedRaw = ReadBytes(handle, schedulePtr, 8);
        var statRaw = ReadBytes(handle, playerPtr + 0x60, 4);
        var durRaw = ReadBytes(handle, playerPtr + 0xA8, 8);
        var infoPtrRaw = ReadBytes(handle, playerPtr + 0x50, 8);
        if (schedRaw is null || statRaw is null || durRaw is null || infoPtrRaw is null) return null;

        var scheduleS = BitConverter.ToDouble(schedRaw, 0);
        var status = BitConverter.ToInt32(statRaw, 0);
        var durationS = BitConverter.ToDouble(durRaw, 0);
        var infoPtr = (nuint)BitConverter.ToUInt64(infoPtrRaw, 0);

        var buffering = status is 0 or 3 or 4;
        if (status is not (1 or 2) && !(allowBuffering && buffering)) return null;
        if (!double.IsFinite(scheduleS) || scheduleS < 0 || scheduleS >= 86_400)
        {
            if (!buffering) return null;
            scheduleS = 0;
        }

        var songId = "";
        if (infoPtr != 0)
        {
            var sso = ReadBytes(handle, infoPtr + 0x10, 32);
            if (sso is null) return null;
            var slen = BitConverter.ToUInt64(sso, 16);
            var scap = BitConverter.ToUInt64(sso, 24);
            if (slen is > 0 and < 256)
            {
                byte[]? rawStr;
                if (scap >= 16)
                {
                    var dataPtr = (nuint)BitConverter.ToUInt64(sso, 0);
                    rawStr = ReadBytes(handle, dataPtr, (int)slen);
                    if (rawStr is null) return null;
                }
                else
                {
                    rawStr = sso[..(int)slen];
                }
                var text = Encoding.UTF8.GetString(rawStr);
                var cut = text.IndexOf('_');
                var candidate = (cut >= 0 ? text[..cut] : text).Trim();
                if (candidate.Length is >= 1 and <= 32 && candidate.All(c => c is >= '0' and <= '9'))
                    songId = candidate;
            }
        }

        if (!allowBuffering && songId.Length == 0) return null;

        var durationMs = double.IsFinite(durationS) && durationS is > 0 and < 86_400 ? (long)(durationS * 1000) : 0;
        string title = "", artist = "", album = "", coverUrl = "";
        if (songId.Length > 0)
        {
            long metaDur;
            if (_metaCache is { } cached && cached.SongId == songId)
            {
                (title, artist, album, metaDur, coverUrl) = (cached.Title, cached.Artist, cached.Album, cached.DurationMs, cached.CoverUrl);
            }
            else
            {
                (title, artist, album, metaDur, coverUrl) = LookupLocalMetadata(songId);
                _metaCache = (songId, title, artist, album, metaDur, coverUrl);
            }
            if (durationMs == 0 && metaDur > 0) durationMs = metaDur;
        }

        var positionMs = Math.Max(0L, (long)(scheduleS * 1000));
        if (durationMs > 0) positionMs = Math.Min(positionMs, durationMs);

        return new NetEaseReading(
            IsPlaying: status == 1,
            IsPaused: status == 2,
            IsBuffering: buffering,
            PositionMs: positionMs,
            DurationMs: durationMs,
            SongId: songId,
            Title: title,
            Artist: artist,
            Album: album,
            CoverUrl: coverUrl);
    }

    private void CloseLocked()
    {
        if (_handle != 0)
        {
            try { CloseHandle(_handle); } catch { }
        }
        _handle = 0;
        _pid = 0;
        _playerPtr = 0;
        _schedulePtr = 0;
        _bufferingSinceMs = null;
    }

    private NetEaseReading? AttachLocked()
    {
        CloseLocked();
        _lastScanMs = Environment.TickCount64;

        Process[] procs;
        try { procs = Process.GetProcessesByName("cloudmusic"); }
        catch { return null; }

        try
        {
            var mods = new nint[1024];
            var nameBuf = new char[260];
            foreach (var proc in procs)
            {
                int pid;
                try { pid = proc.Id; } catch { continue; }
                var handle = OpenProcess(ProcessQueryInformation | ProcessVmRead, false, pid);
                if (handle == 0) continue;
                var keep = false;
                try
                {
                    if (!EnumProcessModulesEx(handle, mods, (uint)(mods.Length * nint.Size), out var needed, ListModulesAll))
                        continue;
                    var count = Math.Min(mods.Length, (int)(needed / (uint)nint.Size));
                    for (var i = 0; i < count; i++)
                    {
                        var len = GetModuleBaseNameW(handle, mods[i], nameBuf, (uint)nameBuf.Length);
                        if (len == 0) continue;
                        var modName = new string(nameBuf, 0, (int)len);
                        if (!modName.Equals("cloudmusic.dll", StringComparison.OrdinalIgnoreCase)) continue;
                        if (!GetModuleInformation(handle, mods[i], out var mi, (uint)Marshal.SizeOf<ModuleInfo>())) break;
                        if (mi.SizeOfImage == 0 || mi.SizeOfImage > MaxModuleBytes) break;

                        var raw = ReadBytes(handle, (nuint)mi.BaseOfDll, (int)mi.SizeOfImage);
                        if (raw is null) break;

                        var hp = FindPattern(raw, AudioPlayerPattern);
                        var hs = FindPattern(raw, AudioSchedulePattern);
                        if (hp.Count != 1 || hs.Count != 1) break;

                        var relP = BitConverter.ToInt32(raw, hp[0] + 3);
                        var relS = BitConverter.ToInt32(raw, hs[0] + 4);
                        var playerPtr = (nuint)((long)mi.BaseOfDll + hp[0] + 7 + relP);
                        var schedulePtr = (nuint)((long)mi.BaseOfDll + hs[0] + 8 + relS);

                        var reading = ReadFromHandle(handle, playerPtr, schedulePtr, allowBuffering: false);
                        if (reading is not null && reading.SongId.Length > 0 && (reading.IsPlaying || reading.IsPaused))
                        {
                            _pid = pid;
                            _handle = handle;
                            _playerPtr = playerPtr;
                            _schedulePtr = schedulePtr;
                            keep = true;
                            return reading;
                        }
                        break;
                    }
                }
                finally
                {
                    if (!keep) CloseHandle(handle);
                }
            }
        }
        finally
        {
            foreach (var proc in procs) proc.Dispose();
        }
        return null;
    }

    public NetEaseReading? Read()
    {
        if (!OperatingSystem.IsWindows()) return null;
        lock (_gate)
        {
            if (_handle != 0 && _pid != 0)
            {
                const uint stillActive = 259;
                if (GetExitCodeProcess(_handle, out var code) && code == stillActive)
                {
                    var reading = ReadFromHandle(_handle, _playerPtr, _schedulePtr, allowBuffering: true);
                    if (reading is not null)
                    {
                        if (!reading.IsBuffering)
                        {
                            _bufferingSinceMs = null;
                            return reading;
                        }
                        var now = Environment.TickCount64;
                        _bufferingSinceMs ??= now;
                        if (now - _bufferingSinceMs.Value <= BufferingTimeoutMs)
                            return reading;
                        CloseLocked();
                        _lastScanMs = long.MinValue / 2;
                        return null;
                    }
                }
                CloseLocked();
            }
            if (Environment.TickCount64 - _lastScanMs < ScanCooldownMs) return null;
            return AttachLocked();
        }
    }

    public void Dispose()
    {
        lock (_gate) CloseLocked();
    }
}
