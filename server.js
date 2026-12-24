/**
 * SENUX Downloader Engine â€” Remote (free tier friendly)
 * ---------------------------------------------------------------------------
 * Standalone HTTP service that runs yt-dlp + ffmpeg for the SENUX downloader
 * pages. Designed for hosts with long-lived processes (Railway, Render,
 * Fly.io, a VPS, Docker) â€” NOT Vercel serverless.
 *
 * Endpoints
 *   GET /api/health                              -> { ok, engine, ffmpeg, ytdlp, quota }
 *   GET /api/downloader/:platform/download?...   -> file attachment stream
 *   POST /api/downloader/:platform/info          -> metadata (optional; pages use Vercel)
 *
 * Quota / fallback model
 *   The engine enforces a daily global download quota (DOWNLOAD_QUOTA_PER_DAY,
 *   default 100). When the quota is exhausted:
 *     - /api/health reports quota.exhausted = true
 *     - /download returns 429 with quotaExhausted: true
 *   The frontend resolver (downloader-engine-client.js) then automatically
 *   falls back to the local SENUX engine on the user's own device
 *   (http://localhost:3000).
 *
 * Zero npm dependencies. Requires `yt-dlp` and `ffmpeg` on PATH or via
 * YTDLP_PATH / FFMPEG_PATH.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const VERSION = '1.0.0';
const PORT = parseInt(process.env.PORT || '8787', 10) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
const YTDLP_JS_RUNTIMES = process.env.YTDLP_JS_RUNTIMES || '';
const YTDLP_EXTRACTOR_ARGS = process.env.YTDLP_EXTRACTOR_ARGS || '';
const YTDLP_PLUGIN_DIRS = process.env.YTDLP_PLUGIN_DIRS || '';
const YTDLP_CONCURRENT_FRAGMENTS = process.env.YTDLP_CONCURRENT_FRAGMENTS || '4';
const QUOTA_PER_DAY = Math.max(0, parseInt(process.env.DOWNLOAD_QUOTA_PER_DAY || '100', 10) || 0);
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.MAX_CONCURRENT_DOWNLOADS || '2', 10) || 2);
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_IP = Math.max(1, parseInt(process.env.RATE_MAX_PER_IP || '10', 10) || 10);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const PLATFORMS = new Set(['youtube', 'instagram', 'spotify', 'soundcloud', 'apple-music']);
const MIME = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

// ---------------------------------------------------------------------------
// Quota + concurrency + per-IP rate limit (all in-memory)
// ---------------------------------------------------------------------------
const quota = { day: utcDay(), used: 0 };
const ipHits = new Map();
let activeDownloads = 0;

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function quotaSnapshot() {
  const today = utcDay();
  if (quota.day !== today) {
    quota.day = today;
    quota.used = 0;
  }
  const limit = QUOTA_PER_DAY;
  const remaining = limit <= 0 ? Infinity : Math.max(0, limit - quota.used);
  const resetAt = new Date(`${today}T24:00:00.000Z`).getTime();
  return {
    limit: limit <= 0 ? null : limit,
    used: quota.used,
    remaining: remaining === Infinity ? null : remaining,
    exhausted: limit > 0 && quota.used >= limit,
    resetAt,
  };
}

function consumeQuota() {
  const snap = quotaSnapshot();
  if (snap.exhausted) return false;
  quota.used += 1;
  return true;
}

function checkIpRate(ip) {
  const now = Date.now();
  if (ipHits.size > 500) {
    for (const [key, entry] of ipHits) {
      if (now - entry.start > RATE_WINDOW_MS) ipHits.delete(key);
    }
  }
  const entry = ipHits.get(ip);
  if (!entry || now - entry.start > RATE_WINDOW_MS) {
    ipHits.set(ip, { start: now, count: 1 });
    return { ok: true };
  }
  entry.count += 1;
  if (entry.count <= RATE_MAX_PER_IP) return { ok: true };
  return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.start + RATE_WINDOW_MS - now) / 1000)) };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function corsHeaders(req) {
  const origin = req.headers.origin;
  let allow = '';
  if (ALLOWED_ORIGINS.length === 0) {
    allow = origin || '*';
  } else if (origin && ALLOWED_ORIGINS.some((o) => o.toLowerCase() === origin.toLowerCase())) {
    allow = origin;
  }
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  if (allow) h['Access-Control-Allow-Origin'] = allow;
  return h;
}

function sendJson(req, res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function safeFilename(name, fallback) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return cleaned || fallback;
}

function contentDisposition(fname) {
  const ascii = String(fname).replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fname)}`;
}

function fmtDur(sec) {
  sec = parseInt(sec, 10);
  if (!sec || Number.isNaN(sec)) return '-';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function ytDlpArgs(args, extraExtractorArgs = '') {
  const out = [...args];
  if (YTDLP_JS_RUNTIMES) {
    const runtime = YTDLP_JS_RUNTIMES === 'node' ? `node:${process.execPath}` : YTDLP_JS_RUNTIMES;
    out.unshift('--js-runtimes', runtime);
  }
  if (FFMPEG_PATH) out.unshift('--ffmpeg-location', FFMPEG_PATH);
  if (extraExtractorArgs) out.unshift('--extractor-args', extraExtractorArgs);
  else if (YTDLP_EXTRACTOR_ARGS) out.unshift('--extractor-args', YTDLP_EXTRACTOR_ARGS);
  if (YTDLP_PLUGIN_DIRS) out.unshift('--plugin-dirs', YTDLP_PLUGIN_DIRS);
  if (/^\d+$/.test(YTDLP_CONCURRENT_FRAGMENTS) && YTDLP_CONCURRENT_FRAGMENTS !== '1') {
    out.unshift('--concurrent-fragments', YTDLP_CONCURRENT_FRAGMENTS);
  }
  return out;
}

// ---------------------------------------------------------------------------
// URL validation (SSRF guard â€” self-contained)
// ---------------------------------------------------------------------------
const PLATFORM_HOSTS = {
  youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com'],
  instagram: ['instagram.com', 'www.instagram.com', 'm.instagram.com'],
  spotify: ['open.spotify.com', 'spotify.com', 'www.spotify.com'],
  soundcloud: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'],
  'apple-music': ['music.apple.com', 'geo.music.apple.com'],
};

const COVER_HOSTS = [
  'i.scdn.co',
  'mosaic.scdn.co',
  'image-cdn-ak.spotifycdn.com',
  'spotifycdn.com',
  'i1.sndcdn.com',
  'i2.sndcdn.com',
  'i3.sndcdn.com',
  'i4.sndcdn.com',
  'is1-ssl.mzstatic.com',
  'is2-ssl.mzstatic.com',
  'is3-ssl.mzstatic.com',
  'is4-ssl.mzstatic.com',
  'is5-ssl.mzstatic.com',
  'img.youtube.com',
  'i.ytimg.com',
];

function isAllowedHost(hostname, list) {
  const h = String(hostname || '').toLowerCase();
  return list.some((allowed) => h === allowed || h.endsWith('.' + allowed));
}

function validatePlatformUrl(raw, platform) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    const err = new Error('URL tidak valid.');
    err.status = 400;
    throw err;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    const err = new Error('Hanya URL http/https yang didukung.');
    err.status = 400;
    throw err;
  }
  const hosts = PLATFORM_HOSTS[platform] || [];
  if (!isAllowedHost(u.hostname, hosts)) {
    const err = new Error(`URL harus berasal dari ${platform}.`);
    err.status = 400;
    throw err;
  }
  return u;
}

function normalizeYouTubeUrl(raw) {
  const u = validatePlatformUrl(raw, 'youtube');
  const host = u.hostname.toLowerCase();
  const id = host === 'youtu.be'
    ? u.pathname.split('/').filter(Boolean)[0]
    : (u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/i) || [])[1]);
  if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return `https://www.youtube.com/watch?v=${id}`;
  u.hash = '';
  u.search = '';
  return u.toString();
}

// ---------------------------------------------------------------------------
// External metadata helpers (no yt-dlp needed)
// ---------------------------------------------------------------------------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';

async function fetchText(url, timeoutMs = 8000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

async function getSpotifyMeta(url) {
  let title = '';
  let artist = '';
  let thumbnail = '';
  let duration = '-';
  try {
    const oeRes = await fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(url), {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(6000),
    });
    if (oeRes.ok) {
      const oe = await oeRes.json();
      title = oe.title || '';
      thumbnail = oe.thumbnail_url || '';
    }
  } catch {}
  try {
    const html = await fetchText(url);
    if (!thumbnail) {
      const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (ogImg && ogImg[1]) thumbnail = ogImg[1].replace(/&amp;/g, '&');
    }
    const m = html.match(/<title>([^<]+)<\/title>/i);
    if (m && m[1]) {
      const raw = m[1].replace(/\s*\|\s*Spotify\s*$/i, '').trim();
      const byMatch = raw.match(/^(.+?)\s*-\s*song(?:\s+and\s+lyrics)?\s+by\s+(.+)$/i);
      if (byMatch) {
        title = title || byMatch[1].trim();
        artist = byMatch[2].trim();
      }
    }
    const durMatch = html.match(/<meta[^>]+name=["']music:duration["'][^>]+content=["'](\d+)["']/i)
      || html.match(/<meta[^>]+content=["'](\d+)["'][^>]+name=["']music:duration["']/i);
    if (durMatch && durMatch[1]) duration = fmtDur(durMatch[1]);
  } catch {}
  if (!title) throw new Error('Gagal mengambil informasi lagu Spotify.');
  return { title, artist, thumbnail, duration };
}

async function getAppleMeta(url) {
  const html = await fetchText(url);
  const ogTitle = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const ogImg = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
  const parts = ogTitle.split(/\s+by\s+/i);
  const title = (parts[0] || ogTitle || 'Apple Music Track').trim();
  const artist = (parts[1] || '').trim();
  if (!title) throw new Error('Gagal mengambil informasi lagu Apple Music.');
  return { title, artist, thumbnail: ogImg };
}

async function getYouTubeMeta(url) {
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url), {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok) {
      const d = await r.json();
      if (d && d.title) return { title: d.title };
    }
  } catch {}
  return { title: 'youtube-media' };
}

async function getSoundCloudMeta(url) {  try {
    const r = await fetch('https://soundcloud.com/oembed?format=json&url=' + encodeURIComponent(url), {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(6000),
    });
    if (r.ok) {
      const d = await r.json();
      if (d && d.title) return { title: d.title, thumbnail: d.thumbnail_url || '' };
    }
  } catch {}
  return { title: 'soundcloud-track', thumbnail: '' };
}

// ---------------------------------------------------------------------------
// yt-dlp process helpers
// ---------------------------------------------------------------------------
/**
 * Download to a temp file (yt-dlp post-processing needs a real output file),
 * then stream it as an attachment.
 */
async function sendAudioViaYtDlp(req, res, target, { ext, bitrate, title }) {
  const args = ['--no-playlist', '-x', '--audio-format', ext];
  if (ext === 'mp3') args.push('--audio-quality', `${bitrate}K`);
  args.push(target);
  const isYouTube = /youtube\.com|youtu\.be|^ytsearch/i.test(target);
  const attempts = isYouTube
    ? [null, 'youtube:player_client=default,mweb', 'youtube:player_client=web_safari,web', null, 'youtube:player_client=default,mweb']
    : [null];
  let fileInfo;
  for (const extra of attempts) {
    try {
      fileInfo = await downloadToFile(args, ext, extra);
      break;
    } catch {}
  }
  if (!fileInfo) return false;
  await streamFileAndCleanup(req, res, fileInfo.file, fileInfo.dir, {
    contentType: MIME[ext] || 'application/octet-stream',
    filename: `${title}.${ext}`,
  });
  return true;
}

async function downloadToFile(args, ext, extractorArgs = '') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'senux-dl-'));
  const outTpl = path.join(dir, `media.%(ext)s`);
  const fullArgs = ytDlpArgs([...args, '-o', outTpl], extractorArgs);
  await new Promise((resolve, reject) => {
    execFile(YTDLP_BIN, fullArgs, { maxBuffer: 20 * 1024 * 1024, timeout: 5 * 60_000 }, (err, _stdout, stderr) => {
      if (err) {
        console.error('[downloader-engine] yt-dlp failed:', String(stderr || err.message || '').slice(-1200));
        return reject(err);
      }
      resolve();
    });
  });
  const files = await fsp.readdir(dir);
  const file = files.find((f) => f.startsWith('media.'));
  if (!file) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw new Error('yt-dlp tidak menghasilkan file.');
  }
  return { dir, file: path.join(dir, file), ext: path.extname(file).slice(1) || ext };
}

function streamFileAndCleanup(req, res, file, dir, { contentType, filename }) {
  return new Promise((resolve) => {
    const stat = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(req),
    });
    const stream = fs.createReadStream(file);
    const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    stream.on('error', () => {
      try { res.destroy(); } catch {}
      cleanup();
      resolve();
    });
    res.on('finish', cleanup);
    res.on('close', cleanup);
    stream.pipe(res);
    resolve();
  });
}

// ---------------------------------------------------------------------------
// Cover fetching (allow-listed image hosts only)
// ---------------------------------------------------------------------------
async function fetchCover(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !isAllowedHost(u.hostname, COVER_HOSTS)) {
    console.error('[downloader-engine] cover host rejected:', u.hostname);
    return null;
  }
  try {
    const r = await fetch(u.toString(), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) {
      console.error('[downloader-engine] cover fetch HTTP', r.status, u.hostname);
      return null;
    }
    const ct = r.headers.get('content-type') || 'image/jpeg';
    if (!/^image\//i.test(ct)) {
      console.error('[downloader-engine] cover not image:', ct, u.hostname);
      return null;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 12 * 1024 * 1024) return null;
    return { buf, contentType: ct };
  } catch (e) {
    console.error('[downloader-engine] cover fetch failed:', u.hostname, e && e.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Download handlers
// ---------------------------------------------------------------------------
function query(reqUrl) {
  return {
    url: reqUrl.searchParams.get('url') || '',
    mode: reqUrl.searchParams.get('mode') || 'media',
    format: (reqUrl.searchParams.get('format') || 'mp3').toLowerCase(),
    bitrate: reqUrl.searchParams.get('bitrate') || '320',
    resolution: reqUrl.searchParams.get('resolution') || '1080p',
    index: Math.max(0, parseInt(reqUrl.searchParams.get('index'), 10) || 0),
  };
}

async function handleYouTube(req, res, q) {
  if (!q.url) return sendJson(req, res, 400, { success: false, error: 'URL wajib diisi.' });
  let url;
  try {
    url = normalizeYouTubeUrl(q.url);
  } catch (e) {
    return sendJson(req, res, e.status || 400, { success: false, error: e.message });
  }
  const ytMeta = await getYouTubeMeta(url);
  const title = safeFilename(ytMeta.title, 'youtube-media');

  if (q.mode === 'audio') {
    const ext = q.format === 'wav' ? 'wav' : 'mp3';
    const ok = await sendAudioViaYtDlp(req, res, url, { ext, bitrate: q.bitrate, title });
    if (!ok && !res.headersSent) return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh audio YouTube.' });
    return;
  }

  const height = Math.min(4320, Math.max(144, parseInt(q.resolution, 10) || 1080));
  const videoArgs = [
    '--no-playlist', '--retries', '3', '--fragment-retries', '3',
    '-f', `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`,
    '--merge-output-format', 'mp4', url,
  ];
  let fileInfo;
  for (const extra of [null, 'youtube:player_client=default,mweb', 'youtube:player_client=web_safari,web', null, 'youtube:player_client=default,mweb']) {
    try {
      fileInfo = await downloadToFile(videoArgs, 'mp4', extra || '');
      break;
    } catch {}
  }
  if (!fileInfo) {
    return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh video YouTube.' });
  }
  const ext = fileInfo.ext === 'mp4' ? 'mp4' : 'mp4';
  return streamFileAndCleanup(req, res, fileInfo.file, fileInfo.dir, {
    contentType: MIME[ext],
    filename: `${title}.${ext}`,
  });
}

async function handleSpotify(req, res, q) {
  if (!q.url) return sendJson(req, res, 400, { success: false, error: 'URL wajib diisi.' });
  try {
    validatePlatformUrl(q.url, 'spotify');
  } catch (e) {
    return sendJson(req, res, e.status || 400, { success: false, error: e.message });
  }
  let meta;
  try {
    meta = await getSpotifyMeta(q.url);
  } catch {
    return sendJson(req, res, 502, { success: false, error: 'Gagal mengambil informasi lagu Spotify.' });
  }
  const title = safeFilename(meta.artist ? `${meta.artist} - ${meta.title}` : meta.title, 'spotify-track');

  if (q.format === 'cover') {
    const cover = meta.thumbnail ? await fetchCover(meta.thumbnail) : null;
    if (!cover) return sendJson(req, res, 404, { success: false, error: 'Cover Spotify tidak tersedia.' });
    res.writeHead(200, {
      'Content-Type': cover.contentType,
      'Content-Length': cover.buf.length,
      'Content-Disposition': contentDisposition(`${title}.jpg`),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(req),
    });
    return res.end(cover.buf);
  }

  const ext = q.format === 'wav' ? 'wav' : 'mp3';
  const search = `ytsearch1:${meta.artist ? `${meta.artist} - ${meta.title}` : meta.title} official audio`;
  const ok = await sendAudioViaYtDlp(req, res, search, { ext, bitrate: q.bitrate, title });
  if (!ok && !res.headersSent) return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh lagu Spotify.' });
}

async function handleSoundCloud(req, res, q) {
  if (!q.url) return sendJson(req, res, 400, { success: false, error: 'URL wajib diisi.' });
  try {
    validatePlatformUrl(q.url, 'soundcloud');
  } catch (e) {
    return sendJson(req, res, e.status || 400, { success: false, error: e.message });
  }
  const meta = await getSoundCloudMeta(q.url);
  const title = safeFilename(meta.title, 'soundcloud-track');

  if (q.format === 'cover') {
    const cover = meta.thumbnail ? await fetchCover(meta.thumbnail) : null;
    if (!cover) return sendJson(req, res, 404, { success: false, error: 'Cover SoundCloud tidak tersedia.' });
    res.writeHead(200, {
      'Content-Type': cover.contentType,
      'Content-Length': cover.buf.length,
      'Content-Disposition': contentDisposition(`${title}.jpg`),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(req),
    });
    return res.end(cover.buf);
  }

  const ext = q.format === 'wav' ? 'wav' : 'mp3';
  const ok = await sendAudioViaYtDlp(req, res, q.url, { ext, bitrate: q.bitrate, title });
  if (!ok && !res.headersSent) return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh track SoundCloud.' });
}

async function handleAppleMusic(req, res, q) {
  if (!q.url) return sendJson(req, res, 400, { success: false, error: 'URL wajib diisi.' });
  try {
    validatePlatformUrl(q.url, 'apple-music');
  } catch (e) {
    return sendJson(req, res, e.status || 400, { success: false, error: e.message });
  }
  let meta;
  try {
    meta = await getAppleMeta(q.url);
  } catch {
    return sendJson(req, res, 502, { success: false, error: 'Gagal mengambil informasi lagu Apple Music.' });
  }
  const title = safeFilename(meta.artist ? `${meta.artist} - ${meta.title}` : meta.title, 'apple-music-track');

  if (q.format === 'cover') {
    const cover = meta.thumbnail ? await fetchCover(meta.thumbnail) : null;
    if (!cover) return sendJson(req, res, 404, { success: false, error: 'Cover Apple Music tidak tersedia.' });
    res.writeHead(200, {
      'Content-Type': cover.contentType,
      'Content-Length': cover.buf.length,
      'Content-Disposition': contentDisposition(`${title}.jpg`),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(req),
    });
    return res.end(cover.buf);
  }

  const ext = q.format === 'wav' ? 'wav' : 'mp3';
  const search = `ytsearch1:${meta.artist ? `${meta.artist} - ${meta.title}` : meta.title} official audio`;
  const ok = await sendAudioViaYtDlp(req, res, search, { ext, bitrate: q.bitrate, title });
  if (!ok && !res.headersSent) return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh lagu Apple Music.' });
}

async function handleInstagram(req, res, q) {
  if (!q.url) return sendJson(req, res, 400, { success: false, error: 'URL wajib diisi.' });
  try {
    validatePlatformUrl(q.url, 'instagram');
  } catch (e) {
    return sendJson(req, res, e.status || 400, { success: false, error: e.message });
  }
  const title = 'instagram-media';

  if (q.mode === 'audio') {
    const ext = q.format === 'wav' ? 'wav' : 'mp3';
    const ok = await sendAudioViaYtDlp(req, res, q.url, { ext, bitrate: q.bitrate, title });
    if (!ok && !res.headersSent) return sendJson(req, res, 502, { success: false, error: 'Gagal mengekstrak audio Instagram.' });
    return;
  }

  let fileInfo;
  try {
    fileInfo = await downloadToFile(['--no-playlist', '-f', 'best', q.url], 'mp4');
  } catch {
    return sendJson(req, res, 502, { success: false, error: 'Gagal mengunduh media Instagram.' });
  }
  const ext = fileInfo.ext || 'mp4';
  const ct = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : (MIME[ext] || 'video/mp4');
  return streamFileAndCleanup(req, res, fileInfo.file, fileInfo.dir, {
    contentType: ct,
    filename: `${title}.${ext}`,
  });
}

const HANDLERS = {
  youtube: handleYouTube,
  instagram: handleInstagram,
  spotify: handleSpotify,
  soundcloud: handleSoundCloud,
  'apple-music': handleAppleMusic,
};

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
let _toolCache = null;
function checkBinary(bin, args) {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, args, { stdio: 'ignore' });
      p.on('close', (code) => resolve(code === 0));
      p.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

async function toolStatus() {
  if (_toolCache && Date.now() - _toolCache.at < 30_000) return _toolCache.value;
  const [ffmpeg, ytdlp] = await Promise.all([
    checkBinary(FFMPEG_PATH, ['-version']),
    checkBinary(YTDLP_BIN, ['--version']),
  ]);
  const value = { ffmpeg, ytdlp };
  _toolCache = { at: Date.now(), value };
  return value;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
async function handleRequest(req, res) {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  if (pathname === '/api/health' && method === 'GET') {
    const tools = await toolStatus();
    return sendJson(req, res, 200, {
      ok: true,
      engine: 'downloader-remote',
      version: VERSION,
      ffmpeg: tools.ffmpeg,
      ytdlp: tools.ytdlp,
      quota: quotaSnapshot(),
      maxConcurrent: MAX_CONCURRENT,
      activeDownloads,
    });
  }

  const m = pathname.match(/^\/api\/downloader\/([a-z0-9-]+)\/download\/?$/i);
  if (m && method === 'GET') {
    const platform = m[1].toLowerCase();
    if (!PLATFORMS.has(platform)) {
      return sendJson(req, res, 404, { success: false, error: 'Platform tidak didukung.' });
    }

    const rate = checkIpRate(clientIp(req));
    if (!rate.ok) {
      return sendJson(req, res, 429, {
        success: false,
        error: 'Terlalu banyak permintaan unduhan. Coba lagi sebentar lagi.',
      }, { 'Retry-After': String(rate.retryAfter) });
    }

    if (activeDownloads >= MAX_CONCURRENT) {
      return sendJson(req, res, 429, {
        success: false,
        error: 'Engine unduhan sedang sibuk. Coba lagi sebentar lagi.',
      }, { 'Retry-After': '5' });
    }

    if (!consumeQuota()) {
      return sendJson(req, res, 429, {
        success: false,
        quotaExhausted: true,
        error: 'Kuota harian engine remote habis. Beralih ke engine lokal di perangkat Anda.',
      });
    }
    activeDownloads += 1;
    try {
      return await HANDLERS[platform](req, res, query(reqUrl));
    } catch (e) {
      if (!res.headersSent) {
        return sendJson(req, res, 500, { success: false, error: (e && e.message) || 'Gagal memproses unduhan.' });
      }
      try { res.end(); } catch {}
    } finally {
      activeDownloads -= 1;
    }
  }

  if (pathname === '/' && method === 'GET') {
    return sendJson(req, res, 200, {
      ok: true,
      engine: 'downloader-remote',
      version: VERSION,
      endpoints: ['/api/health', '/api/downloader/:platform/download'],
    });
  }

  return sendJson(req, res, 404, { success: false, error: 'Endpoint tidak ditemukan.' });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[downloader-engine] handler error:', err);
    if (!res.headersSent) return sendJson(req, res, 500, { success: false, error: 'Internal server error.' });
    try { res.end(); } catch {}
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`[downloader-engine] SENUX Downloader Engine v${VERSION} listening on http://${HOST}:${PORT}`);
    console.log(`[downloader-engine] quota/day: ${QUOTA_PER_DAY || 'unlimited'} | max concurrent: ${MAX_CONCURRENT}`);
    console.log(`[downloader-engine] CORS allow-list: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : '(any origin â€” dev only)'}`);
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
  process.on('SIGINT', () => process.exit(0));
}

module.exports = {
  server,
  __test: {
    quota,
    quotaSnapshot,
    consumeQuota,
    utcDay,
    checkIpRate,
    validatePlatformUrl,
    normalizeYouTubeUrl,
    safeFilename,
    isAllowedHost,
    COVER_HOSTS,
    PLATFORM_HOSTS,
    resetQuota: (day = utcDay()) => { quota.day = day; quota.used = 0; },
    setQuotaUsed: (n) => { quota.used = n; },
    ipHits,
  },
};
