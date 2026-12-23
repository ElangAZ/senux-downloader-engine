---
title: SENUX Downloader Engine
emoji: 🎵
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# SENUX Downloader Engine (Remote, Free Tier)

Standalone downloader service for the SENUX downloader pages
(YouTube, Instagram, Spotify, SoundCloud, Apple Music). Runs `yt-dlp` +
`ffmpeg` on a long-lived host and enforces a daily download quota.

When the remote engine is down or its daily quota is exhausted, the
frontend (`downloader-engine-client.js`) automatically falls back to the local
SENUX engine on the user's own device (`http://localhost:3000`).

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | `{ ok, engine, ffmpeg, ytdlp, quota }` |
| GET | `/api/downloader/:platform/download?url=...` | File attachment stream |

`:platform` = `youtube` \| `instagram` \| `spotify` \| `soundcloud` \| `apple-music`.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | Listen port (host usually injects it). |
| `HOST` | `0.0.0.0` | Bind address. |
| `YTDLP_PATH` | `yt-dlp` | Path to the yt-dlp binary. |
| `FFMPEG_PATH` | `ffmpeg` | Path to the ffmpeg binary. |
| `YTDLP_JS_RUNTIMES` | empty | e.g. `node` (helps YouTube JS challenges). Dockerfile sets it. |
| `DOWNLOAD_QUOTA_PER_DAY` | `100` | Global daily download quota. `0` = unlimited. |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Concurrent download limit. |
| `RATE_MAX_PER_IP` | `10` | Max download requests per IP per minute. |
| `ALLOWED_ORIGINS` | empty (any) | Comma-separated browser origins, e.g. `https://senux-player.vercel.app`. Set in production. |

## Deploy options (free tiers)

> Vercel serverless cannot run `yt-dlp`/`ffmpeg`, so use a host with persistent
> processes. Free tiers change over time — pick whichever is currently free.

### Render (Web Service, free instance)

1. Push this repo to GitHub (or use Render's "Deploy from Git").
2. New → Web Service → Root Directory `downloader-engine`.
3. Runtime: Docker (uses `Dockerfile`).
4. Add env `ALLOWED_ORIGINS=https://senux-player.vercel.app`.
5. Deploy, then set `engineUrl` in `downloader-config.json` to the service URL.
   Free Render instances sleep after idle time; the first request may take
   ~30–60s to wake (the frontend probe times out at 2.5s and falls back to the
   local engine, which is acceptable).

### Railway

1. Root Directory `downloader-engine` (Dockerfile + `railway.json` included).
2. Variable `ALLOWED_ORIGINS=https://senux-player.vercel.app`.
3. Networking → Generate Domain.

### Fly.io

```bash
cd downloader-engine
fly launch --no-deploy
fly secrets set ALLOWED_ORIGINS="https://senux-player.vercel.app" --app senux-dl
fly scale memory 1024
fly deploy --app senux-dl
```

### VPS / Docker

```bash
docker build -t senux-downloader ./downloader-engine
docker run -d -p 8787:8787 \
  -e ALLOWED_ORIGINS=https://senux-player.vercel.app \
  -e DOWNLOAD_QUOTA_PER_DAY=100 \
  senux-downloader
```

Put it behind HTTPS (Caddy/nginx/Cloudflare Tunnel).

## Activate the remote engine in the frontend

Edit `downloader-config.json` at the repo root:

```json
{ "engineUrl": "https://<your-engine-host>" }
```

Then redeploy the Vercel site. If the host is not one of
`*.up.railway.app`, `*.onrender.com`, `*.fly.dev`, add its origin to
`connect-src` in both `vercel.json` and `security.js` (CSP).

Verify:

```bash
curl https://<your-engine-host>/api/health
# {"ok":true,"engine":"downloader-remote","ffmpeg":true,"ytdlp":true,"quota":{...}}
```

## Local run (dev)

```bash
# Windows
set YTDLP_PATH=C:\path\to\yt-dlp.exe
set FFMPEG_PATH=C:\path\to\ffmpeg.exe
set PORT=8787
node downloader-engine/server.js
```

## Quota exhaustion behaviour

- `/api/health` → `quota.exhausted: true`
- `/download` → `429 { success: false, quotaExhausted: true, ... }`
- Frontend resolver skips the remote candidate and uses the local engine
  (`http://localhost:3000`) automatically.
