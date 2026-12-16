// Refreshes videos.json with the songs in the playlist, in playlist order.
// No dependencies. Run with: node scripts/update-videos.mjs (Node 18+).
//
// With a YOUTUBE_API_KEY environment variable it uses the YouTube Data API, which
// returns the whole playlist. Without one it falls back to the playlist's public
// RSS feed, which only lists the first ~15 entries.
import { readFile, writeFile } from "node:fs/promises";

const config = JSON.parse(await readFile(new URL("../site.json", import.meta.url), "utf8"));
const outFile = new URL("../videos.json", import.meta.url);
const apiKey = (process.env.YOUTUBE_API_KEY || "").trim();

const { playlistTitle, videos, complete } = apiKey ? await fromApi(config.playlistId, apiKey) : await fromFeed(config.playlistId);

let previous = null;
try {
  previous = JSON.parse(await readFile(outFile, "utf8"));
} catch {}

if (videos.length === 0) {
  console.error("Got no videos; keeping the existing videos.json.");
  process.exit(0);
}

const data = { playlistId: config.playlistId, playlistTitle: playlistTitle || previous?.playlistTitle || "", complete, videos };
const unchanged = previous && JSON.stringify({ ...previous, updated: undefined }) === JSON.stringify({ ...data, updated: undefined });
if (unchanged) {
  console.log(`No changes (${videos.length} videos).`);
} else {
  await writeFile(outFile, JSON.stringify({ ...data, updated: new Date().toISOString() }, null, 2) + "\n");
  console.log(`Wrote ${videos.length} videos${complete ? "" : " (feed only, may be partial)"}.`);
}

// --- YouTube Data API v3: the whole playlist, 50 per page (1 quota unit per page). ---
async function fromApi(playlistId, key) {
  const api = async (path, params) => {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
    for (const [k, v] of Object.entries({ ...params, key })) if (v) url.searchParams.set(k, v);
    const res = await fetch(url);
    if (!res.ok) {
      // Never print the URL: it holds the key.
      const body = await res.json().catch(() => ({}));
      console.error(`YouTube API ${path} failed: ${res.status} ${body?.error?.message || res.statusText}`);
      process.exit(1);
    }
    return res.json();
  };

  const meta = await api("playlists", { part: "snippet", id: playlistId, fields: "items/snippet/title" });
  const playlistTitle = meta.items?.[0]?.snippet?.title || "";

  const videos = [];
  let pageToken = "";
  do {
    const page = await api("playlistItems", {
      part: "snippet,contentDetails",
      playlistId,
      maxResults: "50",
      pageToken,
      fields: "nextPageToken,items(snippet(title,description,videoOwnerChannelTitle,resourceId/videoId),contentDetails/videoPublishedAt)",
    });
    for (const item of page.items || []) {
      const s = item.snippet || {};
      // Deleted and private videos stay in the playlist but have no owner channel.
      if (!s.resourceId?.videoId || !s.videoOwnerChannelTitle) continue;
      videos.push({
        id: s.resourceId.videoId,
        title: s.title || "",
        channel: s.videoOwnerChannelTitle,
        published: item.contentDetails?.videoPublishedAt || "",
        description: (s.description || "").slice(0, 400),
      });
    }
    pageToken = page.nextPageToken || "";
  } while (pageToken);

  return { playlistTitle, videos, complete: true };
}

// --- Public RSS feed: no key needed, but only the first ~15 entries. ---
async function fromFeed(playlistId) {
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`, {
    headers: { "User-Agent": "heroicrock-site-updater" },
  });
  if (!res.ok) {
    console.error(`Feed request failed: ${res.status} ${res.statusText}`);
    process.exit(1);
  }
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
  const playlistTitle = decode((xml.match(/<feed[\s\S]*?<title>([\s\S]*?)<\/title>/) || [])[1] || "");

  return { playlistTitle, videos, complete: false };
}
