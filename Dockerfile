# ---------------------------------------------------------------------------
# SENUX Downloader Engine ??? Railway / Render / Fly / Docker image
# ---------------------------------------------------------------------------
# Node 20 + FFmpeg + latest yt-dlp standalone binary. Zero npm dependencies.
# ---------------------------------------------------------------------------
FROM node:20-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && yt-dlp --version \
    && ffmpeg -version | head -n 1

WORKDIR /app

COPY package.json ./
COPY server.js ./

ENV NODE_ENV=production \
    PORT=7860 \
    HOST=0.0.0.0 \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    DOWNLOAD_QUOTA_PER_DAY=100 \
    YTDLP_JS_RUNTIMES=node \
    ALLOWED_ORIGINS=https://senux-player.vercel.app

EXPOSE 7860

CMD ["node", "server.js"]
