// SPDX-License-Identifier: GPL-3.0-or-later
// Based on PhoneBox (Copyright (c) 2026 Ersin KOÇ, MIT) with NetEase timeline/HD cover/like/source-lock integration
// inspired by and ported from AirDesk (https://github.com/1105355879zzy/AirDesk, GPL-3.0). Modified on 2026-12-07.

using System.Net;
using Windows.Media.Control;

namespace PhoneBox.Agent;

/// <summary>Watches and controls the current Windows media session (Spotify, browsers, ...).</summary>
public sealed class MediaMonitor(ILogger<MediaMonitor> log) : BackgroundService
{
    private static readonly HashSet<string> DedicatedPlayers = new(StringComparer.OrdinalIgnoreCase)
        { "NetEase Music", "Spotify", "Apple Music", "QQ Music", "KuGou", "KuWo" };
    private static readonly HashSet<string> Browsers = new(StringComparer.OrdinalIgnoreCase)
        { "Edge", "Chrome", "Firefox" };

    private GlobalSystemMediaTransportControlsSessionManager? _mgr;
    private volatile MediaSnapshot? _snap;
    private readonly MediaArtworkCache _art = new();
    private readonly NetEaseProbe _netease = new();
    private readonly HttpClient _hdHttp = new(new SocketsHttpHandler
    {
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        AutomaticDecompression = DecompressionMethods.All,
    })
    {
        Timeout = TimeSpan.FromSeconds(6),
        MaxResponseContentBufferSize = 2 * 1024 * 1024,
    };
    private readonly Lock _hdGate = new();
    private readonly Dictionary<string, AlbumArt> _hdCovers = new(StringComparer.Ordinal);
    private readonly Queue<string> _hdOrder = new();
    private readonly HashSet<string> _hdInflight = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _pollGate = new(1, 1);
    private readonly object _selectGate = new();
    private GlobalSystemMediaTransportControlsSession? _observed;
    private volatile GlobalSystemMediaTransportControlsSession? _control;
    private long _revision;
    // the player picked by a swipe on Now Playing (its app id); null: Windows' current one
    private volatile string? _selected;
    // user-locked preferred source ("auto" or friendly app name / app id), persisted in %APPDATA%\PhoneBox\media-source.txt
    private volatile string _preferredSource = LoadPreferredSource();
    // short optimistic heart toggle state while NetEase flushes webdb.dat
    private (string SongId, bool IsLiked, long UntilMs)? _likeOverride;
    private volatile bool _fastPoll;

    public AlbumArt? Art => _art.Current;
    public MediaSnapshot? Snapshot() => _snap;
    /// <summary>The same as Snapshot here: Windows hears about changes, it does not poll (see Unix/MediaMonitor).</summary>
    public MediaSnapshot? Peek() => _snap;

    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    if (_mgr is null)
                    {
                        _mgr = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
                        _mgr.CurrentSessionChanged += SessionChanged;
                    }
                    await Poll(ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
                catch (Exception ex)
                {
                    log.LogDebug("media: {Msg}", ex.Message);
                    _snap = null;
                }
                await Task.Delay(_fastPoll ? 350 : 1000, ct);
            }
        }
        finally
        {
            if (_mgr is not null) _mgr.CurrentSessionChanged -= SessionChanged;
            Observe(null);
            _art.Clear();
            _netease.Dispose();
            _hdHttp.Dispose();
        }
    }

    private void SessionChanged(GlobalSystemMediaTransportControlsSessionManager sender, CurrentSessionChangedEventArgs args) => Interlocked.Increment(ref _revision);
    private void PropertiesChanged(GlobalSystemMediaTransportControlsSession sender, MediaPropertiesChangedEventArgs args) => Interlocked.Increment(ref _revision);
    private void Observe(GlobalSystemMediaTransportControlsSession? session)
    {
        if (ReferenceEquals(session, _observed)) return;
        if (_observed is not null) _observed.MediaPropertiesChanged -= PropertiesChanged;
        _observed = session;
        if (_observed is not null) _observed.MediaPropertiesChanged += PropertiesChanged;
    }

    private async Task Poll(CancellationToken ct = default)
    {
        await _pollGate.WaitAsync(ct);
        var before = _snap;
        try { await PollCore(ct); }
        finally
        {
            _pollGate.Release();
            // a new track, a pause or a seek reaches the phone now, not at its next whole-second state
            if (StateSignal.MediaChanged(before, _snap)) StateSignal.Poke();
        }
    }

    private static string PreferredSourceFile() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "PhoneBox", "media-source.txt");

    private static string LoadPreferredSource()
    {
        try
        {
            var path = PreferredSourceFile();
            if (File.Exists(path))
            {
                var v = File.ReadAllText(path).Trim();
                if (v.Length > 0) return v;
            }
        }
        catch { }
        return "auto";
    }

    private static void SavePreferredSource(string value)
    {
        try
        {
            var path = PreferredSourceFile();
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, value);
        }
        catch { }
    }

    private static bool MatchesSource(GlobalSystemMediaTransportControlsSession session, string target)
    {
        if (string.Equals(session.SourceAppUserModelId, target, StringComparison.OrdinalIgnoreCase)) return true;
        var friendly = MediaAppName.Friendly(session.SourceAppUserModelId);
        if (string.Equals(friendly, target, StringComparison.OrdinalIgnoreCase)) return true;
        return session.SourceAppUserModelId.Contains(target, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>The player Now playing follows: locked preferred source first, then swipe pick, then smart music-first auto selection.</summary>
    private GlobalSystemMediaTransportControlsSession? Shown()
    {
        if (_mgr is null) return null;
        var all = _mgr.GetSessions().ToList();
        if (all.Count == 0) return null;

        var pref = _preferredSource;
        if (!string.IsNullOrEmpty(pref) && !string.Equals(pref, "auto", StringComparison.OrdinalIgnoreCase))
        {
            var locked = all.FirstOrDefault(x => MatchesSource(x, pref));
            if (locked is not null) return locked;
        }
        if (_selected is { } id)
        {
            var picked = all.FirstOrDefault(x => x.SourceAppUserModelId == id);
            if (picked is not null) return picked;
            _selected = null; // the picked player closed: back to Windows' choice
        }

        var current = _mgr.GetCurrentSession();
        // Auto smart priority: do not let a browser video tab hijack the lyrics display while a dedicated music player is playing
        var currentApp = current is not null ? MediaAppName.Friendly(current.SourceAppUserModelId) : "";
        var currentPlaying = current?.GetPlaybackInfo()?.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
        if (current is null || Browsers.Contains(currentApp) || !currentPlaying)
        {
            var playingMusic = all.FirstOrDefault(x =>
                DedicatedPlayers.Contains(MediaAppName.Friendly(x.SourceAppUserModelId))
                && x.GetPlaybackInfo()?.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing);
            if (playingMusic is not null) return playingMusic;
            if (current is null || (!currentPlaying && Browsers.Contains(currentApp)))
            {
                var anyMusic = all.FirstOrDefault(x => DedicatedPlayers.Contains(MediaAppName.Friendly(x.SourceAppUserModelId)));
                if (anyMusic is not null) return anyMusic;
            }
        }
        return current ?? all[0];
    }

    /// <summary>Locks a preferred media source ("auto" to unlock and follow smart auto-priority).</summary>
    public async Task<bool> SetPreferredSource(string? source)
    {
        var next = string.IsNullOrWhiteSpace(source) ? "auto" : source.Trim();
        lock (_selectGate)
        {
            _preferredSource = next;
            _selected = null;
        }
        SavePreferredSource(next);
        Interlocked.Increment(ref _revision);
        try { await Poll(); } catch { }
        return true;
    }

    /// <summary>Triggers NetEase Cloud Music's global Like hotkey (Ctrl+Alt+L) and updates optimistic state.</summary>
    public async Task<(bool Ok, string Status, bool IsLiked)> LikeToggleAsync()
    {
        var snap = _snap;
        if (snap?.NetEaseSongId is not { Length: > 0 } songId)
            return (false, "not_netease", false);
        var wasLiked = snap.IsLiked;
        var status = await Task.Run(NetEaseProbe.TriggerLikeHotkey);
        var ok = status == "sent";
        var nextLiked = ok ? !wasLiked : wasLiked;
        if (ok)
        {
            _likeOverride = (songId, nextLiked, Environment.TickCount64 + 10_000);
            try { await Poll(); } catch { }
            StateSignal.Poke();
        }
        return (ok, status, nextLiked);
    }

    private static string? NormalizeHdCoverUrl(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var url = raw.Trim();
        if (url.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            url = "https://" + url["http://".Length..];
        if (!url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return null;
        if (url.Contains("music.126.net", StringComparison.OrdinalIgnoreCase) && !url.Contains("param=", StringComparison.OrdinalIgnoreCase))
            url += (url.Contains('?') ? "&" : "?") + "param=800y800";
        return url;
    }

    private AlbumArt? GetCachedHdCover(string url)
    {
        lock (_hdGate) return _hdCovers.TryGetValue(url, out var art) ? art : null;
    }

    private void QueueHdCoverFetch(string url)
    {
        lock (_hdGate)
        {
            if (_hdCovers.ContainsKey(url) || !_hdInflight.Add(url)) return;
        }
        _ = Task.Run(async () =>
        {
            try
            {
                using var res = await _hdHttp.GetAsync(url);
                if (!res.IsSuccessStatusCode) return;
                var bytes = await res.Content.ReadAsByteArrayAsync();
                if (bytes.Length is 0 or > 2 * 1024 * 1024) return;
                var mime = res.Content.Headers.ContentType?.MediaType;
                if (string.IsNullOrWhiteSpace(mime) || !mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
                    mime = "image/jpeg";
                var art = new AlbumArt(bytes, mime);
                lock (_hdGate)
                {
                    if (!_hdCovers.ContainsKey(url))
                    {
                        _hdOrder.Enqueue(url);
                        while (_hdOrder.Count > 24) _hdCovers.Remove(_hdOrder.Dequeue());
                    }
                    _hdCovers[url] = art;
                }
                Interlocked.Increment(ref _revision);
                try { await Poll(); } catch { }
            }
            catch (Exception ex) { log.LogDebug("hd cover: {Msg}", ex.Message); }
            finally
            {
                lock (_hdGate) _hdInflight.Remove(url);
            }
        });
    }

    /// <summary>Shows the next (step 1) or previous (step -1) player that has a media session, in Windows' order.</summary>
    public async Task<bool> Select(int step)
    {
        if (_mgr is null) return false;
        string target;
        string? previous;
        lock (_selectGate)
        {
            var all = _mgr.GetSessions().ToList();
            if (all.Count < 2) return false;
            var now = Shown();
            var i = Math.Max(0, all.FindIndex(x => x.SourceAppUserModelId == now?.SourceAppUserModelId));
            previous = _selected;
            target = all[((i + Math.Sign(step == 0 ? 1 : step)) % all.Count + all.Count) % all.Count].SourceAppUserModelId;
            _selected = target;
        }
        Interlocked.Increment(ref _revision);
        try { await Poll(); }
        catch
        {
            // the new player could not be read: keep the pair that is published (snapshot A, controls A)
            lock (_selectGate) { if (_selected == target) _selected = previous; }
            return false;
        }
        if (_snap?.SourceId != target)
        {
            // the snapshot did not switch to the picked player: do not leave the controls on another one
            lock (_selectGate) { if (_selected == target) _selected = previous; }
            return false;
        }
        return true;
    }

    private async Task PollCore(CancellationToken ct)
    {
        var s = Shown();
        Observe(s);
        if (s is null) { _snap = null; _control = null; _fastPoll = false; _art.Clear(); return; }
        var revision = Interlocked.Read(ref _revision);

        var props = await s.TryGetMediaPropertiesAsync();
        var pb = s.GetPlaybackInfo();
        var tl = s.GetTimelineProperties();
        var playing = pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;

        var players = _mgr!.GetSessions().ToList(); // for the "1 / 2" on Now playing and its swipe
        var sampledAt = System.Diagnostics.Stopwatch.GetTimestamp();
        var rate = MediaTimeline.NormalizePlaybackRate(pb.PlaybackRate);
        var elapsedMs = tl.LastUpdatedTime.Year > 2000
            ? (DateTimeOffset.Now - tl.LastUpdatedTime).TotalMilliseconds
            : 0;
        var durMs = (long)Math.Max(0, (tl.EndTime - tl.StartTime).TotalMilliseconds);
        var posMs = MediaTimeline.AdvancePositionMs((long)tl.Position.TotalMilliseconds, elapsedMs, playing, rate, durMs);

        var friendlyApp = MediaAppName.Friendly(s.SourceAppUserModelId);
        var title = props.Title ?? "";
        var artist = props.Artist ?? "";
        var album = props.AlbumTitle ?? "";
        string? neteaseSongId = null;
        string? hdCoverUrl = null;
        var canLike = false;
        var isLiked = false;

        // Desktop NetEase Cloud Music (cloudmusic.exe) does not report timeline position/duration over Windows SMTC.
        // Enrich with read-only progress, exact song ID, HD cover URL, and liked state from NetEaseProbe.
        if (s.SourceAppUserModelId.Contains("cloudmusic", StringComparison.OrdinalIgnoreCase)
            || string.Equals(friendlyApp, "NetEase Music", StringComparison.OrdinalIgnoreCase))
        {
            var ne = _netease.Read();
            if (ne is not null)
            {
                if (ne.SongId.Length > 0)
                {
                    neteaseSongId = ne.SongId;
                    canLike = true;
                    var ov = _likeOverride;
                    if (ov is { } o && o.SongId == ne.SongId && Environment.TickCount64 < o.UntilMs)
                        isLiked = o.IsLiked;
                    else
                        isLiked = _netease.IsLiked(ne.SongId);
                }
                if (ne.DurationMs > 0)
                {
                    durMs = ne.DurationMs;
                    posMs = ne.PositionMs;
                    sampledAt = System.Diagnostics.Stopwatch.GetTimestamp();
                }
                if (!ne.IsBuffering && (ne.IsPlaying || ne.IsPaused))
                    playing = ne.IsPlaying;
                if (string.IsNullOrWhiteSpace(title) && ne.Title.Length > 0) title = ne.Title;
                if (string.IsNullOrWhiteSpace(artist) && ne.Artist.Length > 0) artist = ne.Artist;
                if (string.IsNullOrWhiteSpace(album) && ne.Album.Length > 0) album = ne.Album;
                hdCoverUrl = NormalizeHdCoverUrl(ne.CoverUrl);
            }
        }

        _fastPoll = playing && neteaseSongId is { Length: > 0 };

        AlbumArt? hdArt = null;
        if (hdCoverUrl is not null)
        {
            hdArt = GetCachedHdCover(hdCoverUrl);
            if (hdArt is null) QueueHdCoverFetch(hdCoverUrl);
        }

        var key = $"{s.SourceAppUserModelId}|{title}|{artist}|{(hdArt is not null ? hdCoverUrl : "")}";
        // Prefer HD NetEase cover when ready; fall back seamlessly to Windows SMTC thumbnail while loading.
        try
        {
            await _art.UpdateAsync(key, revision,
                hdArt is not null ? _ => Task.FromResult<AlbumArt?>(hdArt)
                : props.Thumbnail is { } thumb ? async token =>
                {
                    using var stream = await thumb.OpenReadAsync();
                    if (stream.Size > 8 * 1024 * 1024) return null;
                    using var ms = new MemoryStream();
                    await stream.AsStreamForRead().CopyToAsync(ms, token);
                    return ms.Length > 0 ? new AlbumArt(ms.ToArray(), string.IsNullOrEmpty(stream.ContentType) ? "image/png" : stream.ContentType) : null;
                } : null, ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) { log.LogDebug("cover art: {Msg}", ex.Message); }

        var availableSources = players
            .Select(x => MediaAppName.Friendly(x.SourceAppUserModelId))
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();

        _control = s; // the session Control/PauseAsync use is published with the snapshot that describes it
        _snap = new MediaSnapshot(
            App: friendlyApp,
            Title: title,
            Artist: artist,
            Album: album,
            Playing: playing,
            PosMs: posMs,
            DurMs: durMs,
            ArtId: Art is null ? 0 : _art.Id,
            CanSeek: pb.Controls.IsPlaybackPositionEnabled,
            PlaybackRate: rate)
        {
            SampledAt = sampledAt, SourceId = s.SourceAppUserModelId, NetEaseSongId = neteaseSongId,
            Players = players.Count, PlayerIndex = Math.Max(0, players.FindIndex(x => x.SourceAppUserModelId == s.SourceAppUserModelId)),
            CanLike = canLike, IsLiked = isLiked,
            PreferredSource = _preferredSource, AvailableSources = availableSources,
        };
    }

    public async Task<bool> Control(string action, long? ms)
    {
        var s = _control;
        if (s is null)
        {
            // No session: send the media key instead (wakes up Spotify, for example).
            if (action == "playpause") { Keys.Tap(Keys.VK_MEDIA_PLAY_PAUSE); return true; }
            return false;
        }
        var ok = action switch
        {
            "playpause" => await s.TryTogglePlayPauseAsync(),
            "next" => await s.TrySkipNextAsync(),
            "prev" => await s.TrySkipPreviousAsync(),
            "seek" when ms is { } m => await s.TryChangePlaybackPositionAsync(TimeSpan.FromMilliseconds(m).Ticks),
            _ => false,
        };
        try { await Poll(); } catch { }
        return ok;
    }

    public async Task<bool> PauseAsync()
    {
        var s = _control;
        if (s is null || s.GetPlaybackInfo().PlaybackStatus != GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing)
            return false;
        var ok = await s.TryPauseAsync();
        try { await Poll(); } catch { }
        return ok;
    }
}
