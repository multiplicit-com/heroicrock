// Refreshes videos.json with every song in the playlist, in playlist order.
// No API key, no account, no dependencies. Run with: node scripts/update-videos.mjs (Node 18+).
//
// Sources, best first:
//  1. The public playlist page (youtube.com/playlist?list=...): the whole list, read from the
//     page's embedded data, plus "load more" requests past the first 100 songs.
//  2. If that fails or looks wrong (fewer songs than the feed), keep the last full list if we have one,
//     otherwise use the playlist's RSS feed, which only has the first ~15 songs.
// Upload dates come from the feed or the previous videos.json; songs new to us get theirs from the
// video's own page (once, then remembered).
import { readFile, writeFile } from "node:fs/promises";

const config = JSON.parse(await readFile(new URL("../site.json", import.meta.url), "utf8"));
const outFile = new URL("../videos.json", import.meta.url);
const playlistId = config.playlistId;

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = { "User-Agent": UA, "Accept-Language": "en-GB,en;q=0.9", Cookie: "SOCS=CAI; CONSENT=YES+1" }; // skip the EU consent page
const get = (url, init = {}) => fetch(url, { ...init, headers: { ...HEADERS, ...init.headers }, signal: AbortSignal.timeout(20000) });

let previous = null;
try {
  previous = JSON.parse(await readFile(outFile, "utf8"));
} catch {}

const feed = await fromFeed().catch((e) => (console.error(`Feed failed: ${e.message}`), null));
const page = await fromPlaylistPage().catch((e) => (console.error(`Playlist page failed: ${e.message}`), null));
const feedCount = feed?.videos.length || 0;

let data;
if (page && page.videos.length > 0 && page.videos.length >= feedCount) {
  // Fill in dates and descriptions from what we already know, then look up any still missing.
  const known = new Map([...(previous?.videos || []), ...(feed?.videos || [])].map((v) => [v.id, v]));
  const videos = page.videos.map((v) => {
    const k = known.get(v.id) || {};
    return { id: v.id, title: v.title || k.title || "", channel: v.channel || k.channel || "", published: k.published || "", description: k.description || "" };
  });
  await fillDates(videos.filter((v) => !v.published));
  data = { playlistId, playlistTitle: page.title || feed?.title || previous?.playlistTitle || "", complete: true, videos };
} else if (previous?.complete) {
  console.error("Playlist page unusable; keeping the last full videos.json.");
  process.exit(0);
} else if (feedCount > 0) {
  console.error("Playlist page unusable; using the RSS feed (first ~15 songs only).");
  data = { playlistId, playlistTitle: feed.title || previous?.playlistTitle || "", complete: false, videos: feed.videos };
} else {
  console.error("No source returned any videos; keeping the existing videos.json.");
  process.exit(0);
}

const unchanged = previous && JSON.stringify({ ...previous, updated: undefined }) === JSON.stringify({ ...data, updated: undefined });
if (unchanged) {
  console.log(`No changes (${data.videos.length} videos).`);
} else {
  await writeFile(outFile, JSON.stringify({ ...data, updated: new Date().toISOString() }, null, 2) + "\n");
  console.log(`Wrote ${data.videos.length} videos${data.complete ? "" : " (feed only, may be partial)"}.`);
}

// --- 1. Public playlist page ---
async function fromPlaylistPage() {
  // Way in #1: the playlist page itself (tried twice, as YouTube sometimes serves it without the list).
  let cfg = { clientVersion: "2.20241201.00.00" };
  let first = null;
  for (let attempt = 1; attempt <= 2 && !first; attempt++) {
    try {
      const res = await get(`https://www.youtube.com/playlist?list=${playlistId}&hl=en&gl=GB`);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const html = await res.text();
      cfg = {
        clientVersion: (html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/) || [])[1] || cfg.clientVersion,
        apiKey: (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1], // YouTube's own public web key, not ours
        visitorData: (html.match(/"VISITOR_DATA":"([^"]+)"/) || [])[1],
      };
      const json = html.match(/ytInitialData"?\]?\s*=\s*(\{[\s\S]+?\});\s*<\/script>/);
      if (!json) throw new Error(`no ytInitialData (page title: ${(html.match(/<title>([^<]*)/) || [])[1] || "none"})`);
      const data = JSON.parse(json[1]);
      if (scan(data).rows.length) first = data;
      else console.error(`Playlist page attempt ${attempt} had no songs. ${describe(data)}`);
    } catch (e) {
      console.error(`Playlist page attempt ${attempt} failed: ${e.message}`);
    }
  }

  // Way in #2: the same request the page's own script makes.
  if (!first) {
    const data = await browse({ browseId: `VL${playlistId}` }, cfg);
    if (!scan(data).rows.length) throw new Error(`browse request had no songs either. ${describe(data)}`);
    first = data;
  }

  const title = first?.metadata?.playlistMetadataRenderer?.title || first?.header?.playlistHeaderRenderer?.title?.simpleText || "";
  const videos = [];
  const seen = new Set();
  let rawCount = 0;
  let { rows, token } = scan(first);
  for (let pages = 0; ; pages++) {
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rawCount++;
      if (r.playable === false || /^\[(private|deleted) video\]$/i.test(r.title)) continue;
      videos.push({ id: r.id, title: r.title, channel: r.channel });
    }
    if (!token || pages >= 50) break;
    ({ rows, token } = scan(await browse({ continuation: token }, cfg)));
  }
  console.log(`Playlist page: ${rawCount} entries, ${videos.length} playable.`);
  return { title, videos };
}

async function browse(body, cfg) {
  const res = await get(`https://www.youtube.com/youtubei/v1/browse?prettyPrint=false${cfg.apiKey ? `&key=${cfg.apiKey}` : ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-YouTube-Client-Name": "1", "X-YouTube-Client-Version": cfg.clientVersion },
    body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: cfg.clientVersion, hl: "en", gl: "GB", visitorData: cfg.visitorData } }, ...body }),
  });
  if (!res.ok) throw new Error(`browse request ${res.status} ${res.statusText}`);
  return res.json();
}

// Walks YouTube's JSON in document order, collecting song rows (in any of the layouts YouTube
// has used for playlists) and the "load more" token.
function scan(node) {
  const rows = [];
  let token = "";
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    const r = n.playlistVideoRenderer || n.playlistPanelVideoRenderer;
    if (r?.videoId) {
      return void rows.push({ id: r.videoId, title: text(r.title), channel: text(r.shortBylineText) || text(r.ownerText), playable: r.isPlayable });
    }
    const l = n.lockupViewModel;
    if (l?.contentId && l.contentType === "LOCKUP_CONTENT_TYPE_VIDEO") {
      const meta = l.metadata?.lockupMetadataViewModel;
      const channel = meta?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content || "";
      return void rows.push({ id: l.contentId, title: meta?.title?.content || "", channel });
    }
    if (n.continuationItemRenderer) {
      const found = JSON.stringify(n.continuationItemRenderer).match(/"token":"([^"]+)"/);
      if (found) token = found[1];
      return;
    }
    for (const v of Object.values(n)) walk(v);
  })(node);
  return { rows, token };
}

// One log line about a response with no songs, so a weekly run's log says what YouTube sent instead.
function describe(data) {
  const counts = {};
  const alerts = [];
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    for (const [k, v] of Object.entries(n)) {
      if (/(Renderer|ViewModel)$/.test(k)) counts[k] = (counts[k] || 0) + 1;
      if (/^alert/i.test(k) || k === "alertWithButtonRenderer") alerts.push(text(v?.text) || "");
      walk(v);
    }
  })(data);
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, c]) => `${k}:${c}`).join(" ");
  return `Top-level: ${Object.keys(data || {}).join(",")}. Alerts: ${alerts.filter(Boolean).join(" | ") || "none"}. Parts: ${top}`;
}

function text(t) {
  if (!t) return "";
  if (typeof t === "string") return t.trim();
  return (t.simpleText ?? t.content ?? (t.runs || []).map((r) => r.text).join("")).trim();
}

// Upload dates for songs we haven't seen before, from each video's own page (a few at a time).
async function fillDates(missing) {
  const queue = missing.slice(0, 200); // the rest get theirs next week
  const worker = async () => {
    for (let v; (v = queue.shift()); ) {
      try {
        const res = await get(`https://www.youtube.com/watch?v=${v.id}&hl=en`);
        const html = res.ok ? await res.text() : "";
        const raw = (html.match(/"(?:publishDate|uploadDate)":"([^"]+)"/) || html.match(/itemprop="(?:datePublished|uploadDate)" content="([^"]+)"/) || [])[1];
        const d = raw ? new Date(raw) : null;
        if (d && !isNaN(d)) v.published = d.toISOString().replace(/\.000Z$/, "+00:00");
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  if (missing.length) console.log(`Looked up dates for ${missing.length - missing.filter((v) => !v.published).length} of ${missing.length} new songs.`);
}

// --- 2. Public RSS feed (first ~15 entries only) ---
async function fromFeed() {
  const res = await get(`https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const xml = await res.text();

  const decode = (s = "") =>
    s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&amp;/g, "&")
      .trim();
  const tag = (block, name) => {
    const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
    return m ? decode(m[1]) : "";
  };

  const videos = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)]
    .map(([, e]) => ({
      id: tag(e, "yt:videoId"),
      title: tag(e, "title"),
      channel: tag((e.match(/<author>([\s\S]*?)<\/author>/) || [])[1] || "", "name"),
      published: tag(e, "published"),
      description: tag(e, "media:description").slice(0, 400),
    }))
    .filter((v) => v.id);
  const title = decode((xml.match(/<feed[\s\S]*?<title>([\s\S]*?)<\/title>/) || [])[1] || "");
  return { title, videos };
}
