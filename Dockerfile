# ---------------------------------------------------------------------------
# SENUX Downloader Engine - Railway / Render / Fly / Docker image
# ---------------------------------------------------------------------------
# Node 24 + FFmpeg + latest yt-dlp standalone binary + bgutil PO token provider.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ffmpeg ca-certificates curl git python3 make g++ pkg-config \
       libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && yt-dlp --version \
    && ffmpeg -version | head -n 1

# bgutil PO token provider (works around YouTube 403 / bot-check on servers)
RUN git clone --depth 1 --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil \
    && cd /opt/bgutil/server \
    && npm ci --no-audit --no-fund \
    && npx tsc \
    && npm prune --omit=dev --no-audit --no-fund \
    && mkdir -p /opt/yt-dlp-plugins \
    && curl -fsSL https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/2.0.2/bgutil-ytdlp-pot-provider.zip -o /opt/yt-dlp-plugins/bgutil-ytdlp-pot-provider.zip

WORKDIR /app

COPY package.json ./
COPY server.js ./

ENV NODE_ENV=production \
    PORT=7860 \
    HOST=0.0.0.0 \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    YTDLP_PLUGIN_DIRS=/opt/yt-dlp-plugins \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    DOWNLOAD_QUOTA_PER_DAY=100 \
    YTDLP_JS_RUNTIMES=node \
    ALLOWED_ORIGINS=https://senux-player.vercel.app

EXPOSE 7860

CMD ["sh", "-c", "node /opt/bgutil/server/build/main.js & exec node server.js"]
