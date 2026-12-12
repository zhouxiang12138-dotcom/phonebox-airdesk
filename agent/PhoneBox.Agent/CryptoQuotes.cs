using System.Globalization;
using System.Net;
using System.Text.Json;

namespace PhoneBox.Agent;

/// <summary>One coin row the Crypto widget draws: label, last price, the 24 h change and the 7-day trend.</summary>
public sealed record CryptoCoin(
    string Slug, string Symbol, string Name, double Price, double Change24h, double[] Spark);

/// <summary>The Crypto widget's answer: <c>Status</c> is <c>ok</c> when at least one coin came back.</summary>
public sealed record CryptoAnswer(
    string Status, string Source, string Base, string Currency, long Updated,
    IReadOnlyList<CryptoCoin> Items, string? Error);

/// <summary>
/// Crypto quotes for the Crypto widget, read from CoinMarketCap's public data API
/// (<c>api.coinmarketcap.com/data-api/v3/…</c>) instead of CoinGecko: api.coingecko.com is blocked on most
/// Chinese networks, which left the widget on "prices unavailable". The data API needs no key — it is what
/// coinmarketcap.com's own pages call.
///
/// The base address is per widget (<c>base</c> option, e.g. <c>https://cmc.example.com</c>), so a reverse proxy
/// domain can stand in for api.coinmarketcap.com. The agent is the one asking, never the phone, so the proxy needs
/// no CORS headers — plain HTTPS forwarding is enough. When the custom base fails the official one is tried, and a
/// failed fetch serves nothing (the widget says so) rather than stale prices.
/// </summary>
public sealed class CryptoQuotes : IDisposable
{
    public const string DefaultBase = "https://api.coinmarketcap.com";

    private const int MaxCoins = 8;
    private const int ListingLimit = 300;
    private static readonly TimeSpan Ttl = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan ChartTtl = TimeSpan.FromMinutes(30);

    private readonly ILogger<CryptoQuotes> _log;
    private readonly HttpClient _http;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, (CryptoAnswer Answer, long Until)> _cache = [];
    private readonly Dictionary<string, (double[] Series, long Until)> _charts = [];

    public CryptoQuotes(ILogger<CryptoQuotes> log, HttpMessageHandler? handler = null)
    {
        _log = log;
        _http = new HttpClient(handler ?? new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(10),
            AllowAutoRedirect = true,
            AutomaticDecompression = DecompressionMethods.All,
        })
        {
            Timeout = TimeSpan.FromSeconds(12),
            // a 300-coin listing with quotes is a few hundred KB; the ceiling only guards against a runaway proxy
            MaxResponseContentBufferSize = 8 * 1024 * 1024,
        };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
        _http.DefaultRequestHeaders.Accept.ParseAdd("application/json, text/plain, */*");
        // the data API answers the same to any caller; the header just matches the site's own requests
        _http.DefaultRequestHeaders.TryAddWithoutValidation("platform", "web");
    }

    /// <summary>Quotes for the configured coins, in the order they were typed.</summary>
    public async Task<CryptoAnswer> GetAsync(IReadOnlyList<string> picks, string? currency, string? apiBase, CancellationToken ct)
    {
        var cur = NormalizeCurrency(currency);
        var keys = NormalizePicks(picks);
        var bases = Bases(apiBase);
        var cacheKey = $"{string.Join('|', bases)}#{cur}#{string.Join(',', keys)}";
        var now = Environment.TickCount64;
        lock (_gate)
        {
            if (_cache.TryGetValue(cacheKey, out var hit) && hit.Until > now) return hit.Answer;
        }

        string? lastError = null;
        foreach (var b in bases)
        {
            try
            {
                var rows = await ListingAsync(b, cur, ct);
                if (rows is null || rows.Count == 0)
                {
                    lastError = "empty listing";
                    continue;
                }
                var ordered = Pick(rows, keys);
                var charts = await ChartsAsync(b, ordered, ct);
                var items = new List<CryptoCoin>(ordered.Count);
                for (var i = 0; i < ordered.Count; i++)
                {
                    var r = ordered[i];
                    items.Add(new CryptoCoin(r.Slug, r.Symbol, r.Name, r.Price, r.Change24h, charts[i]));
                }
                var answer = new CryptoAnswer("ok", "coinmarketcap", b, cur,
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), items, null);
                lock (_gate)
                {
                    _cache[cacheKey] = (answer, now + (long)Ttl.TotalMilliseconds);
                    Trim();
                }
                return answer;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                lastError = ex.Message;
                _log.LogDebug("crypto {Base}: {Msg}", b, ex.Message);
            }
        }

        return new CryptoAnswer("error", "coinmarketcap", bases[^1], cur, 0, [], lastError ?? "unreachable");
    }

    private sealed record CoinRow(int Id, string Slug, string Symbol, string Name, double Price, double Change24h);

    private async Task<List<CoinRow>?> ListingAsync(string baseUrl, string cur, CancellationToken ct)
    {
        var url = $"{baseUrl}/data-api/v3/cryptocurrency/listing"
                + $"?start=1&limit={ListingLimit}&sortBy=market_cap&sortType=desc&convert={cur}"
                + "&cryptoType=all&tagType=all&audited=false";
        using var doc = JsonDocument.Parse(await _http.GetStringAsync(url, ct));
        if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return null;
        if (!data.TryGetProperty("cryptoCurrencyList", out var list) || list.ValueKind != JsonValueKind.Array) return null;

        var rows = new List<CoinRow>(ListingLimit);
        foreach (var c in list.EnumerateArray())
        {
            if (c.ValueKind != JsonValueKind.Object) continue;
            var id = c.TryGetProperty("id", out var idEl) && idEl.TryGetInt32(out var iv) ? iv : 0;
            if (id <= 0) continue;
            var slug = Str(c, "slug");
            var symbol = Str(c, "symbol");
            var name = Str(c, "name");
            if (slug.Length == 0 && symbol.Length == 0) continue;

            var price = 0d;
            var change = double.NaN;
            if (c.TryGetProperty("quotes", out var quotes) && quotes.ValueKind == JsonValueKind.Array)
            {
                JsonElement? chosen = null;
                foreach (var q in quotes.EnumerateArray())
                {
                    if (q.ValueKind != JsonValueKind.Object) continue;
                    chosen ??= q;
                    if (string.Equals(Str(q, "name"), cur, StringComparison.OrdinalIgnoreCase)) { chosen = q; break; }
                }
                if (chosen is { } q2)
                {
                    if (q2.TryGetProperty("price", out var pEl) && pEl.TryGetDouble(out var pv)) price = pv;
                    if (q2.TryGetProperty("percentChange24h", out var cEl) && cEl.TryGetDouble(out var cv)) change = cv;
                }
            }
            if (price <= 0) continue;
            rows.Add(new CoinRow(id, slug.Length > 0 ? slug : symbol.ToLowerInvariant(), symbol, name, price,
                double.IsNaN(change) ? 0 : change));
        }
        return rows;
    }

    private async Task<double[][]> ChartsAsync(string baseUrl, List<CoinRow> rows, CancellationToken ct)
    {
        var result = new double[rows.Count][];
        var tasks = new List<Task<double[]>>(rows.Count);
        foreach (var r in rows) tasks.Add(ChartAsync(baseUrl, r.Id, ct));
        var series = await Task.WhenAll(tasks);
        for (var i = 0; i < rows.Count; i++) result[i] = series[i];
        return result;
    }

    /// <summary>The 7-day price line, hourly points from the data API cut down to ~64 samples.</summary>
    private async Task<double[]> ChartAsync(string baseUrl, int id, CancellationToken ct)
    {
        var key = $"{baseUrl}#{id}";
        var now = Environment.TickCount64;
        lock (_gate)
        {
            if (_charts.TryGetValue(key, out var hit) && hit.Until > now) return hit.Series;
        }
        try
        {
            var url = $"{baseUrl}/data-api/v3/cryptocurrency/detail/chart?id={id}&range=7D";
            using var doc = JsonDocument.Parse(await _http.GetStringAsync(url, ct));
            if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return [];
            if (!data.TryGetProperty("points", out var pts) || pts.ValueKind != JsonValueKind.Object) return [];

            var points = new List<(long Ts, double Price)>();
            foreach (var p in pts.EnumerateObject())
            {
                if (!long.TryParse(p.Name, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ts)) continue;
                if (p.Value.ValueKind != JsonValueKind.Object) continue;
                // the data API puts the hourly close in "p" on some ranges and in "c" (close, volume, market cap)
                // on 7D; the first element is the price in both
                JsonElement arr = default;
                if (!p.Value.TryGetProperty("p", out arr) || arr.ValueKind != JsonValueKind.Array)
                    if (!p.Value.TryGetProperty("c", out arr) || arr.ValueKind != JsonValueKind.Array) continue;
                var first = arr.EnumerateArray().FirstOrDefault();
                if (first.ValueKind != JsonValueKind.Number || !first.TryGetDouble(out var v) || v <= 0) continue;
                points.Add((ts, v));
            }
            if (points.Count < 2) return [];
            points.Sort((a, b) => a.Ts.CompareTo(b.Ts));
            var series = Downsample(points.Select(x => x.Price).ToArray(), 64);
            lock (_gate)
            {
                _charts[key] = (series, now + (long)ChartTtl.TotalMilliseconds);
                Trim();
            }
            return series;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _log.LogDebug("crypto chart {Id}: {Msg}", id, ex.Message);
            return [];
        }
    }

    /// <summary>Rows for the configured coins, in the order typed; unknown picks fall back to the top of the list.</summary>
    private static List<CoinRow> Pick(List<CoinRow> rows, List<string> keys)
    {
        var ordered = new List<CoinRow>(Math.Min(keys.Count, rows.Count));
        foreach (var k in keys)
        {
            var hit = rows.FirstOrDefault(r => string.Equals(r.Slug, k, StringComparison.OrdinalIgnoreCase))
                   ?? rows.FirstOrDefault(r => string.Equals(r.Symbol, k, StringComparison.OrdinalIgnoreCase));
            if (hit is not null && !ordered.Contains(hit)) ordered.Add(hit);
        }
        if (ordered.Count == 0) ordered.AddRange(rows.Take(Math.Min(keys.Count, MaxCoins)));
        return ordered.Take(MaxCoins).ToList();
    }

    private static double[] Downsample(double[] src, int max)
    {
        if (src.Length <= max) return src;
        var step = (double)src.Length / max;
        var output = new double[max];
        for (var i = 0; i < max; i++) output[i] = src[(int)(i * step)];
        output[^1] = src[^1];
        return output;
    }

    private static string Str(JsonElement el, string name) =>
        el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? (v.GetString() ?? "") : "";

    /// <summary>An ISO 4217 code: three letters. Anything else falls back to USD.</summary>
    private static string NormalizeCurrency(string? currency)
    {
        var value = (currency ?? "").Trim().ToUpperInvariant();
        if (value.Length != 3 || !value.All(ch => ch is >= 'A' and <= 'Z')) return "USD";
        return value;
    }

    /// <summary>CoinMarketCap slugs (bitcoin, ethereum, solana…) or tickers (BTC, ETH…); only the characters a slug uses.</summary>
    private static List<string> NormalizePicks(IReadOnlyList<string>? picks)
    {
        var keys = new List<string>();
        foreach (var raw in picks ?? [])
        {
            var s = new string((raw ?? "").Trim().ToLowerInvariant()
                .Where(ch => ch is (>= 'a' and <= 'z') or (>= '0' and <= '9') or '-').ToArray());
            if (s.Length is > 0 and <= 48 && !keys.Contains(s)) keys.Add(s);
            if (keys.Count >= MaxCoins) break;
        }
        if (keys.Count == 0) keys.AddRange(["bitcoin", "ethereum", "solana"]);
        return keys;
    }

    /// <summary>The custom base first (a proxy domain), the official one second.</summary>
    private static List<string> Bases(string? apiBase)
    {
        var bases = new List<string>(2);
        var custom = CleanBase(apiBase);
        if (custom is not null && !string.Equals(custom, DefaultBase, StringComparison.OrdinalIgnoreCase)) bases.Add(custom);
        bases.Add(DefaultBase);
        return bases;
    }

    private static string? CleanBase(string? apiBase)
    {
        var s = (apiBase ?? "").Trim();
        if (s.Length == 0) return null;
        if (!s.Contains("://", StringComparison.Ordinal)) s = "https://" + s;
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri)) return null;
        if (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp) return null;
        // a proxy may live under a path (https://edge.example.com/cmc): keep it, drop a trailing slash
        return (uri.GetLeftPart(UriPartial.Path)).TrimEnd('/');
    }

    /// <summary>Bounded caches: the widget asks every five minutes, a few coins per phone.</summary>
    private void Trim()
    {
        while (_cache.Count > 32) _cache.Remove(_cache.Keys.First());
        while (_charts.Count > 128) _charts.Remove(_charts.Keys.First());
    }

    public void Dispose() => _http.Dispose();
}
