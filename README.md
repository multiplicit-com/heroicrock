# heroicrock.com

A static, zero-maintenance site for the Heroic Rock YouTube playlist, hosted on GitHub Pages.

- **Player:** embeds the whole playlist (`youtube-nocookie.com`), so every song is always there.
- **Video grid:** `videos.json` is refreshed weekly by a GitHub Action, in playlist order. With a `YOUTUBE_API_KEY`
  repo secret it uses the YouTube Data API and lists every song. Without one it falls back to the playlist's public
  RSS feed, which only has the first ~15 entries; then a long playlist's grid becomes "Latest additions" with a note
  pointing to the full list in the player.
- **Extras:** shuffle (press `S`), full screen (press `F`), shareable links (`heroicrock.com/#v=VIDEO_ID`).
  A search box is built in but switched off; set `SHOW_SEARCH = true` at the top of `app.js` to turn it on.

## YouTube API key (optional, free)

1. In [Google Cloud console](https://console.cloud.google.com/), create a project (any name).
2. APIs & Services → Library → enable **YouTube Data API v3**.
3. APIs & Services → Credentials → Create credentials → API key. Edit it and, under API restrictions, restrict it to YouTube Data API v3.
4. In this repo: Settings → Secrets and variables → Actions → New repository secret, name `YOUTUBE_API_KEY`, paste the key.

Each weekly run uses a handful of the free 10,000 daily quota units. No billing needed.

## SEO

`scripts/build-page.mjs` bakes the song list, meta description, and JSON-LD (MusicPlaylist) into `index.html`
and writes `sitemap.xml`; the workflow runs it on every deploy (weekly, plus on every push). Social preview image: `assets/og.png`.

## Changing the playlist

Edit `playlistId` in `site.json` and `PLAYLIST` in `app.js`.

## Running the refresh by hand

Actions tab → "Refresh playlist and deploy" → Run workflow. Locally: `node scripts/update-videos.mjs` (Node 18+), with `YOUTUBE_API_KEY=...` in front for the full list.

## DNS

Apex `heroicrock.com` A records: 185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153
AAAA: 2606:50c0:8000::153, 2606:50c0:8001::153, 2606:50c0:8002::153, 2606:50c0:8003::153
`www` CNAME → `multiplicit-com.github.io`
