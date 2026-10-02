"use strict";

// ---------------------------------------------------------------------------
// Spotify as a lookup catalog for whatever is playing, in any player.
//
// Ported from Spicy Player Next (network/data/spotify): the anonymous web-player
// token from the embed page, the searchDesktop pathfinder query, SpotifyTrackMatcher's
// scoring, and the spclient audio analysis. All of it is Spotify's undocumented web
// contract, so every failure is a quiet null and the wallpaper falls back to live audio.
//
// Wallpaper Engine runs file:// wallpapers with CORS relaxed, which is the only reason
// the embed page is readable from here; a normal browser tab can't do this.
// ---------------------------------------------------------------------------

(function (root) {
  const EMBED_URL = "https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC";
  const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v1/query";
  const ANALYSIS_URL = (id) => `https://spclient.wg.spotify.com/audio-attributes/v1/audio-analysis/${id}?format=json`;
  // Persisted-query hashes are not stable API; PersistedQueryNotFound means refresh this.
  const SEARCH_SHA256 = "eff59fa0a3d026b88b56fddbcf4bdfa16a186b8175a5c1a358c072e053c2e5b0";
  const EXPIRY_SKEW_MS = 60_000;

  const log = (...a) => console.log("[spicy-wallpaper:spotify]", ...a);

  // ---- token ---------------------------------------------------------------

  let session = null;      // { token, expiresAt }
  let sessionPending = null;

  async function token() {
    if (session && session.expiresAt - EXPIRY_SKEW_MS > Date.now()) return session.token;
    if (!sessionPending) {
      sessionPending = (async () => {
        const html = await (await fetch(EMBED_URL)).text();
        const json = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
        const s = json && JSON.parse(json)?.props?.pageProps?.state?.settings?.session;
        if (!s?.accessToken) throw new Error("embed page no longer carries a session token");
        session = { token: s.accessToken, expiresAt: s.accessTokenExpirationTimestampMs };
        return session.token;
      })().finally(() => (sessionPending = null));
    }
    return sessionPending;
  }

  // Runs call(token) once, then once more with a fresh token if it was turned down.
  async function withToken(call) {
    const first = await token();
    const res = await call(first);
    if (res.status !== 401) return res;
    if (session?.token === first) session = null;
    return call(await token());
  }

  const authed = (t) => ({ Authorization: `Bearer ${t}`, "app-platform": "WebPlayer" });

  // ---- search --------------------------------------------------------------

  async function searchQuery(query) {
    const variables = {
      searchTerm: query, offset: 0, limit: 20, numberOfTopResults: 5,
      includeAudiobooks: false, includePreReleases: true, includeAlbumPreReleases: false,
      includeAuthors: false, includeEpisodeContentRatingsV2: false,
    };
    const extensions = { persistedQuery: { version: 1, sha256Hash: SEARCH_SHA256 } };
    const url = `${PATHFINDER_URL}?operationName=searchDesktop` +
      `&variables=${encodeURIComponent(JSON.stringify(variables))}` +
      `&extensions=${encodeURIComponent(JSON.stringify(extensions))}`;
    const res = await withToken((t) => fetch(url, { headers: authed(t) }));
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    const body = await res.json();
    if (body.errors?.some((e) => e.message === "PersistedQueryNotFound")) {
      throw new Error("Spotify rotated the persisted search query (SEARCH_SHA256)");
    }
    const items = body?.data?.searchV2?.tracksV2?.items;
    if (!Array.isArray(items)) throw new Error("search response shape changed");
    return items.map(({ item }) => {
      const d = item?.data;
      const id = d?.id ?? d?.uri?.split(":").pop();
      const artists = (d?.artists?.items ?? []).map((a) => a?.profile?.name).filter(Boolean);
      const durationMs = d?.duration?.totalMilliseconds;
      if (!id || !d?.name || !artists.length || typeof durationMs !== "number") return null;
      return { id, title: d.name, artists, album: d.albumOfTrack?.name ?? "", durationMs };
    }).filter(Boolean);
  }

  // Browser players (YouTube & co) report video titles, and Spotify's search finds nothing for
  // "Daft Punk - Get Lucky (Official Audio) ft. Pharrell Williams". Strip the noise for the query
  // only; scoring still sees the real title.
  const NOISE = /\s*[([【](?:[^)\]】]*\b(?:official|audio|video|lyrics?|visuali[sz]er|mv|hd|4k|hq|m\/v)\b[^)\]】]*)[)\]】]/gi;
  function cleanTitle(title, artist) {
    let t = title.replace(NOISE, " ").replace(/\s+(?:ft|feat|featuring)\.?\s.*$/i, "").trim();
    const dash = t.split(/\s+[-–—]\s+/);
    if (dash.length === 2 && similarity(dash[0], artist) >= 0.6) t = dash[1];
    return t.replace(/\s+/g, " ").trim();
  }

  // Title+artist first; the album and cleaned-title queries only matter when that misses, but
  // they're fired in parallel so a miss doesn't cost extra round trips (like Spicy Player).
  async function search(track) {
    const clean = cleanTitle(track.title, track.artist);
    const queries = [...new Set([
      `${track.title} ${track.artist}`.trim(),
      track.album && `${track.title} ${track.album}`.trim(),
      clean !== track.title && `${clean} ${track.artist}`.trim(),
    ].filter(Boolean))];
    const rest = queries.slice(1).map((q) => searchQuery(q).catch(() => []));
    const first = await searchQuery(queries[0]);
    if (resolve(track, first).kind === "matched") return first;
    const seen = new Set();
    return [first, ...(await Promise.all(rest))].flat().filter((c) => !seen.has(c.id) && seen.add(c.id));
  }

  // ---- matcher (SpotifyTrackMatcher.kt) -----------------------------------

  const M = {
    minScore: 82, minTitle: 0.78, minArtist: 0.55, maxDurationDelta: 8000,
    winnerMargin: 4, durationWindow: 15000, sameRecordingMs: 2000,
  };
  const VERSION_TERMS = new Set([
    "acoustic", "cover", "demo", "english", "inst", "japanese", "extended", "instrumental",
    "karaoke", "live", "mix", "remaster", "remastered", "remix", "slowed", "sped",
  ]);

  const normalize = (v) => (v ?? "")
    .normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");

  const bigrams = (s) => (s.length <= 1 ? (s ? [s] : []) : [...Array(s.length - 1)].map((_, i) => s.slice(i, i + 2)));

  // Sørensen-Dice over character bigrams
  function similarity(a, b) {
    const l = normalize(a), r = normalize(b);
    if (l === r) return 1;
    if (!l || !r) return 0;
    const lb = bigrams(l), rb = bigrams(r), pool = [...rb];
    let hit = 0;
    for (const g of lb) {
      const i = pool.indexOf(g);
      if (i >= 0) { hit++; pool.splice(i, 1); }
    }
    return (2 * hit) / (lb.length + rb.length);
  }

  // The whole title plus its pieces around " - ", "/", "|" and brackets; "(feat. X)" isn't a title.
  const titleParts = (t) => [...new Set([t, ...t.split(/\s+[-–—|/]\s+|[／｜()[\]（）【】「」]/)].map((s) => s.trim()))]
    .filter((s) => normalize(s) && !/^(feat|featuring|ft|with|prod)\b/.test(normalize(s)));

  const splitArtists = (v) => [...new Set([v, ...v.split(/\s+(?:feat(?:uring)?|ft|with|x)\.?\s+|\s+&\s+|[,;/]/i)]
    .map(normalize).filter(Boolean))];

  function artistSimilarity(local, remote) {
    const lp = splitArtists(local), rp = remote.flatMap(splitArtists);
    if (!lp.length || !rp.length) return 0;
    return Math.max(...lp.map((l) => Math.max(...rp.map((r) => similarity(l, r)))));
  }

  const versionTerms = (v) => [...new Set(normalize(v).split(" ").filter((t) => VERSION_TERMS.has(t)))].sort().join(",");

  function score(src, c) {
    const lp = titleParts(src.title), rp = titleParts(c.title);
    const titleSim = Math.max(...lp.map((l) => Math.max(...rp.map((r) => similarity(l, r)))));
    const unexplained = rp.slice(1).filter((r) => !lp.some((l) => similarity(l, r) >= 0.5)).length;
    const artistSim = artistSimilarity(src.artist, c.artists);
    const durationDelta = src.durationMs > 0 ? Math.abs(src.durationMs - c.durationMs) : 0;
    const durationScore = Math.max(0, 1 - durationDelta / M.durationWindow);
    const versionConflict = versionTerms(src.title) !== versionTerms(c.title);
    const weighted = 100 * (titleSim * 0.55 + artistSim * 0.3 + durationScore * 0.15);
    const s = Math.round(weighted - (versionConflict ? 18 : 0) - 10 * unexplained);
    return { candidate: c, score: Math.min(100, Math.max(0, s)), titleSim, artistSim, durationDelta, versionConflict };
  }

  const plausible = (t) => t.score >= M.minScore && t.titleSim >= M.minTitle && t.artistSim >= M.minArtist &&
    t.durationDelta <= M.maxDurationDelta && !t.versionConflict;

  function sameRecording(a, b) {
    const ta = new Set(titleParts(a.title).map(normalize));
    const aa = new Set(a.artists.map(normalize));
    return titleParts(b.title).some((t) => ta.has(normalize(t))) &&
      b.artists.some((x) => aa.has(normalize(x))) &&
      Math.abs(a.durationMs - b.durationMs) <= M.sameRecordingMs;
  }

  function resolve(src, candidates) {
    const seen = new Set();
    const ranked = candidates.filter((c) => !seen.has(c.id) && seen.add(c.id))
      .map((c) => score(src, c)).filter(plausible)
      .sort((a, b) => b.score - a.score || a.durationDelta - b.durationDelta || (a.candidate.id < b.candidate.id ? -1 : 1));
    let winner = ranked[0];
    if (!winner) return { kind: "notFound" };
    const runner = ranked[1];
    if (runner && winner.score - runner.score < M.winnerMargin) {
      const tied = ranked.filter((t) => winner.score - t.score < M.winnerMargin);
      const album = normalize(src.album);
      const albumMatches = album ? tied.filter((t) => normalize(t.candidate.album) === album) : [];
      if (albumMatches.length === 1) winner = albumMatches[0];
      else if (!tied.every((t) => sameRecording(winner.candidate, t.candidate))) {
        return { kind: "ambiguous", candidates: ranked.slice(0, 5) };
      }
    }
    return { kind: "matched", track: winner };
  }

  // ---- analysis ------------------------------------------------------------

  // Only what the speed controller and alignment use; the raw payload is ~400 KB.
  function compact(a) {
    const r3 = (n) => Math.round(n * 1000) / 1000;
    return {
      track: { tempo: a.track.tempo, loudness: a.track.loudness, duration: a.track.duration },
      sections: a.sections.map((s) => ({ start: r3(s.start), duration: r3(s.duration), confidence: r3(s.confidence),
        loudness: r3(s.loudness), tempo: r3(s.tempo) })),
      beats: a.beats.map((b) => ({ start: r3(b.start), duration: r3(b.duration), confidence: r3(b.confidence) })),
      segments: a.segments.map((s) => ({ start: r3(s.start), duration: r3(s.duration), loudness_start: r3(s.loudness_start),
        loudness_max_time: r3(s.loudness_max_time), loudness_max: r3(s.loudness_max) })),
    };
  }

  async function analysis(id) {
    const res = await withToken((t) => fetch(ANALYSIS_URL(id), { headers: authed(t) }));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`analysis HTTP ${res.status}`);
    const a = await res.json();
    if (!a?.track || !Array.isArray(a.sections) || !Array.isArray(a.beats) || !Array.isArray(a.segments)) {
      throw new Error("analysis payload missing sections/beats/segments");
    }
    return compact(a);
  }

  // ---- cache (per-wallpaper localStorage; it can be missing, so never required) ----

  // Stored as bare number rows: keyed objects make a 10-minute song ~300 KB, rows ~80 KB.
  const SECTION = ["start", "duration", "confidence", "loudness", "tempo"];
  const BEAT = ["start", "duration", "confidence"];
  const SEGMENT = ["start", "duration", "loudness_start", "loudness_max_time", "loudness_max"];
  const r2 = (n) => Math.round(n * 100) / 100;
  const rows = (list, keys) => list.map((o) => keys.map((k) => (k === "start" || k === "duration" || k === "loudness_max_time"
    ? Math.round(o[k] * 1000) / 1000 : r2(o[k]))));
  const objects = (list, keys) => list.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i]])));
  const pack = (a) => a && { track: a.track, sections: rows(a.sections, SECTION), beats: rows(a.beats, BEAT),
    segments: rows(a.segments, SEGMENT) };
  const unpack = (p) => p && { track: p.track, sections: objects(p.sections, SECTION), beats: objects(p.beats, BEAT),
    segments: objects(p.segments, SEGMENT) };

  const CACHE_KEY = "slw.analysis.v1";
  const CACHE_MAX = 20;
  const MONTH_MS = 30 * 24 * 3600 * 1000;

  function cacheRead() {
    try { return JSON.parse(root.localStorage?.getItem(CACHE_KEY) ?? "{}") || {}; } catch { return {}; }
  }
  function cacheWrite(map) {
    const keys = Object.keys(map).sort((a, b) => map[b].at - map[a].at);
    for (const k of keys.slice(CACHE_MAX)) delete map[k];
    try { root.localStorage?.setItem(CACHE_KEY, JSON.stringify(map)); } catch { /* full or blocked */ }
  }

  const trackKey = (t) => `${normalize(t.title)}|${normalize(t.artist)}|${Math.round(t.durationMs / 2000)}`;

  // ---- public --------------------------------------------------------------

  /**
   * Resolve the analysis for whatever's playing.
   * @param {{title:string, artist:string, album:string, durationMs:number}} track
   * @returns {Promise<{id:string|null, match:object|null, analysis:object|null, reason:string}>}
   */
  async function lookup(track) {
    const key = trackKey(track);
    const cache = cacheRead();
    const hit = cache[key];
    if (hit && Date.now() - hit.at < MONTH_MS) {
      hit.at = Date.now();
      cacheWrite(cache);
      return { id: hit.id, match: hit.match, analysis: unpack(hit.analysis), reason: hit.analysis ? "cached" : "cached miss" };
    }

    let result;
    try {
      const res = resolve(track, await search(track));
      if (res.kind !== "matched") {
        result = { id: null, match: null, analysis: null, reason: res.kind };
      } else {
        const c = res.track.candidate;
        const a = await analysis(c.id);
        result = { id: c.id, match: { title: c.title, artists: c.artists, score: res.track.score },
          analysis: a, reason: a ? "fetched" : "no analysis" };
      }
    } catch (err) {
      log("lookup failed", err);
      // Network/contract failures aren't cached, so the next play tries again.
      return { id: null, match: null, analysis: null, reason: `error: ${err.message}` };
    }
    // Ambiguous/not found are remembered too (a month), so a song with no match doesn't search every play.
    cache[key] = { at: Date.now(), ...result, analysis: pack(result.analysis) };
    cacheWrite(cache);
    return result;
  }

  root.SLSpotify = { lookup, resolve, score, normalize, _search: search };
})(typeof window !== "undefined" ? window : globalThis);
