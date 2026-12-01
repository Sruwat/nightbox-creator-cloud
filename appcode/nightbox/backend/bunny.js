/**
 * Bunny Storage + CDN wrapper.
 * Stores original MP4 objects and serves them through the Pull Zone.
 */
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ftp = require('basic-ftp');

const STORAGE_ZONE = process.env.BUNNY_STORAGE_ZONE;
const STORAGE_PASSWORD = process.env.BUNNY_STORAGE_PASSWORD;
const CDN_HOST = process.env.BUNNY_CDN_HOST;
const CDN_FALLBACK_HOST = process.env.BUNNY_CDN_FALLBACK_HOST || 'nightbox.b-cdn.net';
const STORAGE_PREFIX = String(process.env.BUNNY_STORAGE_PREFIX || 'nightbox').replace(/^\/+|\/+$/g, '');
const STORAGE_DRIVER = String(process.env.VIDEO_STORAGE_DRIVER || 'bunny').toLowerCase();
const LOCAL_STORAGE_ROOT = path.resolve(process.env.VIDEO_STORAGE_ROOT || path.join(__dirname, 'media'));
const DIRECTADMIN_FTP_HOST = String(process.env.DIRECTADMIN_FTP_HOST || '').trim();
const DIRECTADMIN_FTP_PORT = Number(process.env.DIRECTADMIN_FTP_PORT || 21);
const DIRECTADMIN_FTP_USERNAME = String(process.env.DIRECTADMIN_FTP_USERNAME || '').trim();
const DIRECTADMIN_FTP_PASSWORD = String(process.env.DIRECTADMIN_FTP_PASSWORD || '');
const DIRECTADMIN_FTP_ROOT = String(process.env.DIRECTADMIN_FTP_ROOT || '/').replace(/^\/+|\/+$/g, '');
const DIRECTADMIN_PUBLIC_URL = String(process.env.DIRECTADMIN_PUBLIC_URL || '').replace(/\/+$/, '');
const PUBLIC_API_URL = String(process.env.PUBLIC_API_URL || 'https://api.nightbox.in').replace(/\/+$/, '');
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const HLS_VERIFY_RETRIES = 8;
const HLS_VERIFY_CACHE_MS = 60_000;
const DIRECTADMIN_HLS_RETRIES = 4;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const TOKEN_AUTH_KEY = String(process.env.BUNNY_TOKEN_AUTH_KEY || '').trim();
const TOKEN_TTL_SECONDS = Math.max(60, Number(process.env.BUNNY_TOKEN_TTL_SECONDS || 600));
const hlsVerificationCache = new Map();

const bunnyApi = axios.create({
  baseURL: 'https://storage.bunnycdn.com',
  headers: { AccessKey: STORAGE_PASSWORD, Accept: 'application/json' },
});

function objectPath(videoId) {
  return `${STORAGE_ZONE}/${STORAGE_PREFIX}/${videoId}.mp4`;
}

function hlsObjectPath(videoId, fileName) {
  return `${STORAGE_ZONE}/${STORAGE_PREFIX}/hls/${videoId}/${fileName}`;
}

function creatorObjectPath(storageKey) {
  const safeKey = String(storageKey || '').replace(/^\/+/, '');
  if (!safeKey || safeKey.includes('..') || safeKey.includes('\\')) throw new Error('Invalid creator storage key');
  return `${STORAGE_ZONE}/${STORAGE_PREFIX}/${safeKey}`;
}

function creatorLocalPath(storageKey) {
  const root = path.resolve(LOCAL_STORAGE_ROOT);
  const candidate = path.resolve(root, String(storageKey || ''));
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) throw new Error('Invalid creator storage key');
  return candidate;
}

function localPath(videoId) {
  return path.join(LOCAL_STORAGE_ROOT, `${videoId}.mp4`);
}

function legacyLocalPath(videoId) {
  return localPath(videoId);
}

function isDirectAdminStorage() { return STORAGE_DRIVER === 'directadmin'; }

function directAdminPath(relativePath) {
  const safe = String(relativePath || '').replace(/^\/+/, '');
  if (!safe || safe.includes('..') || safe.includes('\\')) throw new Error('Invalid DirectAdmin storage path');
  return `${DIRECTADMIN_FTP_ROOT}/${safe}`;
}

async function withDirectAdminFtp(fn) {
  if (!DIRECTADMIN_FTP_HOST || !DIRECTADMIN_FTP_USERNAME || !DIRECTADMIN_FTP_PASSWORD || !DIRECTADMIN_PUBLIC_URL) {
    throw new Error('DirectAdmin FTP storage is not configured');
  }
  const client = new ftp.Client(120000);
  client.ftp.verbose = false;
  try {
    await client.access({
      host: DIRECTADMIN_FTP_HOST,
      port: DIRECTADMIN_FTP_PORT,
      user: DIRECTADMIN_FTP_USERNAME,
      password: DIRECTADMIN_FTP_PASSWORD,
      secure: false,
      passive: true,
    });
    return await fn(client);
  } finally {
    client.close();
  }
}

async function withRetry(fn, retries = MAX_RETRIES, label = 'API call') {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const code = String(error.code || '').toUpperCase();
      const message = String(error.message || '').toLowerCase();
      const responseStatus = Number(error.response?.status || 0);
      const hlsPropagationDelay = /^HLS (manifest|segment)/.test(label)
        && [404, 412, 502, 503, 504].includes(responseStatus);
      const transient = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', '421', '425', '426', '450', '451', '452'].includes(code)
        || responseStatus >= 500
        || hlsPropagationDelay
        || /connection|socket|timed out|temporarily unavailable|too many connections/.test(message);
      if (attempt < retries && transient) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (2 ** (attempt - 1))));
      else { console.error(`[Bunny CDN] ${label} failed:`, error.response?.data || error.message); throw error; }
    }
  }
  throw new Error(`${label} failed`);
}

function createVideo(title) { return { guid: crypto.randomUUID(), title: title || 'NightBox video' }; }

function assertConfigured() {
  if (!CDN_HOST) throw new Error('Bunny CDN host is not configured');
  if (isDirectAdminStorage()) {
    if (!DIRECTADMIN_FTP_HOST || !DIRECTADMIN_FTP_USERNAME || !DIRECTADMIN_FTP_PASSWORD || !DIRECTADMIN_PUBLIC_URL) {
      throw new Error('DirectAdmin FTP storage is not configured');
    }
    return;
  }
  if (STORAGE_DRIVER !== 'local' && (!STORAGE_ZONE || !STORAGE_PASSWORD)) throw new Error('Bunny Storage/CDN is not configured');
}

async function uploadVideo(videoId, filePath) {
  assertConfigured();
  const fileStats = fs.statSync(filePath);
  if (fileStats.size > MAX_VIDEO_BYTES) throw new Error('Video exceeds the 2GB upload limit');
  if (STORAGE_DRIVER === 'local') {
    fs.mkdirSync(LOCAL_STORAGE_ROOT, { recursive: true });
    const target = localPath(videoId);
    const temporaryTarget = `${target}.uploading`;
    fs.copyFileSync(filePath, temporaryTarget);
    fs.renameSync(temporaryTarget, target);
    console.log(`[NightBox VPS storage] Uploaded ${videoId}`);
    return { guid: videoId, storageSize: fileStats.size };
  }
  if (isDirectAdminStorage()) {
    const result = await withDirectAdminFtp((client) => client.uploadFrom(filePath, directAdminPath(`${videoId}.mp4`)));
    console.log(`[DirectAdmin FTP storage] Uploaded ${videoId}`);
    return { guid: videoId, storageSize: fileStats.size, result };
  }
  return withRetry(async () => {
    const fileStats = fs.statSync(filePath);
    if (fileStats.size > MAX_VIDEO_BYTES) throw new Error('Video exceeds the 2GB upload limit');
    const response = await bunnyApi.put(`/${objectPath(videoId)}`, fs.createReadStream(filePath), {
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': fileStats.size }, maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 1800000,
    });
    console.log(`[Bunny CDN] Uploaded ${videoId}`);
    return response.data;
  }, MAX_RETRIES, 'uploadVideo');
}

async function uploadVideoFromUrl(videoId, url, tempDir) {
  const tempFilePath = path.join(tempDir, `${videoId}_temp.mp4`);
  try {
    const response = await axios({ method: 'GET', url, responseType: 'stream', timeout: 600000, maxContentLength: MAX_VIDEO_BYTES, maxBodyLength: MAX_VIDEO_BYTES, headers: { 'User-Agent': 'NightBox/1.0' } });
    const advertisedLength = Number(response.headers['content-length'] || 0);
    if (advertisedLength > MAX_VIDEO_BYTES) throw new Error('Remote video exceeds the 2GB upload limit');
    const writer = fs.createWriteStream(tempFilePath);
    let bytes = 0;
    response.data.on('data', (chunk) => { bytes += chunk.length; if (bytes > MAX_VIDEO_BYTES) response.data.destroy(new Error('Remote video exceeds the 2GB upload limit')); });
    response.data.pipe(writer);
    await new Promise((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); response.data.on('error', reject); });
    if (fs.statSync(tempFilePath).size < 1000) throw new Error('Downloaded file too small');
    return await uploadVideo(videoId, tempFilePath);
  } finally { cleanupTempFile(tempFilePath); }
}

async function uploadCreatorFile(storageKey, filePath, mimeType = 'application/octet-stream') {
  assertConfigured();
  const fileStats = fs.statSync(filePath);
  if (fileStats.size > MAX_VIDEO_BYTES) throw new Error('File exceeds the 2GB upload limit');
  if (STORAGE_DRIVER === 'local') {
    const target = creatorLocalPath(storageKey);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporaryTarget = `${target}.uploading`;
    fs.copyFileSync(filePath, temporaryTarget);
    fs.renameSync(temporaryTarget, target);
    return { storageKey, size: fileStats.size };
  }
  if (isDirectAdminStorage()) {
    await withDirectAdminFtp((client) => client.uploadFrom(filePath, directAdminPath(storageKey)));
    return { storageKey, size: fileStats.size };
  }
  return withRetry(async () => {
    const response = await bunnyApi.put(`/${creatorObjectPath(storageKey)}`, fs.createReadStream(filePath), {
      headers: { 'Content-Type': mimeType || 'application/octet-stream', 'Content-Length': fileStats.size },
      maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 1800000,
    });
    return response.data;
  }, MAX_RETRIES, 'uploadCreatorFile');
}

async function deleteCreatorFile(storageKey) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    try { fs.unlinkSync(creatorLocalPath(storageKey)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { success: true };
  }
  if (isDirectAdminStorage()) {
    await withDirectAdminFtp((client) => client.remove(directAdminPath(storageKey)));
    return { success: true };
  }
  return withRetry(async () => (await bunnyApi.delete(`/${creatorObjectPath(storageKey)}`, { timeout: 30000 })).data, MAX_RETRIES, 'deleteCreatorFile');
}

function getCreatorFilePath(storageKey) {
  return STORAGE_DRIVER === 'local' ? creatorLocalPath(storageKey) : null;
}

function getCreatorFileUrl(storageKey) {
  if (isDirectAdminStorage()) return `${DIRECTADMIN_PUBLIC_URL}/${String(storageKey || '').replace(/^\/+/, '')}`;
  const host = CDN_HOST || CDN_FALLBACK_HOST;
  if (!host) throw new Error('Bunny CDN host is not configured');
  return `https://${host}/${STORAGE_PREFIX}/${String(storageKey || '').replace(/^\/+/, '')}`;
}

async function downloadVideoToFile(videoId, targetPath) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    fs.copyFileSync(localPath(videoId), targetPath);
    return;
  }
  if (isDirectAdminStorage()) {
    await withDirectAdminFtp((client) => client.downloadTo(targetPath, directAdminPath(`${videoId}.mp4`)));
    return;
  }
  const response = await axios({ method: 'GET', url: getDirectPlayUrl(videoId), responseType: 'stream', timeout: 600000, maxContentLength: MAX_VIDEO_BYTES, maxBodyLength: MAX_VIDEO_BYTES });
  const writer = fs.createWriteStream(targetPath);
  response.data.pipe(writer);
  await new Promise((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); response.data.on('error', reject); });
}

async function getVideo(videoId) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    try {
      const stats = fs.statSync(localPath(videoId));
      return { guid: videoId, status: 4, storageSize: stats.size, dateUploaded: stats.birthtime.toISOString() };
    } catch (error) {
      if (error.code === 'ENOENT') throw error;
      throw error;
    }
  }
  if (isDirectAdminStorage()) {
    const storageSize = await withDirectAdminFtp((client) => client.size(directAdminPath(`${videoId}.mp4`)));
    return { guid: videoId, status: 4, storageSize, dateUploaded: null };
  }
  return withRetry(async () => {
    const response = await bunnyApi.head(`/${objectPath(videoId)}`, { timeout: 15000 });
    return { guid: videoId, status: 4, storageSize: Number(response.headers['content-length'] || 0), dateUploaded: response.headers.date || null };
  }, MAX_RETRIES, 'getVideo');
}

async function deleteVideo(videoId) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    try { fs.unlinkSync(localPath(videoId)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { success: true };
  }
  if (isDirectAdminStorage()) {
    await withDirectAdminFtp((client) => client.remove(directAdminPath(`${videoId}.mp4`)));
    return { success: true };
  }
  return withRetry(async () => (await bunnyApi.delete(`/${objectPath(videoId)}`, { timeout: 30000 })).data, MAX_RETRIES, 'deleteVideo');
}

// Remove HLS artifacts when a permanently failed video is retired. Failed
// jobs can leave a partial HLS tree behind even when the source MP4 is gone.
async function deleteHlsDirectory(videoId) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    fs.rmSync(path.join(LOCAL_STORAGE_ROOT, 'hls', videoId), { recursive: true, force: true });
    return { success: true };
  }
  if (isDirectAdminStorage()) {
    await withDirectAdminFtp((client) => client.removeDir(directAdminPath(`hls/${videoId}`)));
    return { success: true };
  }
  // Bunny Storage does not expose a portable recursive-delete operation in
  // this adapter. Keep the DB/source cleanup safe and leave CDN lifecycle
  // cleanup to the provider in Bunny mode.
  return { success: false, skipped: true };
}

function contentTypeFor(fileName) {
  if (fileName.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (fileName.endsWith('.ts')) return 'video/mp2t';
  return 'application/octet-stream';
}

async function uploadHlsDirectory(videoId, directory, onProgress) {
  assertConfigured();
  if (STORAGE_DRIVER === 'local') {
    const target = path.join(LOCAL_STORAGE_ROOT, 'hls', videoId);
    fs.mkdirSync(target, { recursive: true });
    // Publish the playlist last so CDN viewers never see an incomplete set of segments.
    const files = fs.readdirSync(directory).filter((fileName) => /\.(m3u8|ts)$/i.test(fileName));
    const total = files.length || 1;
    let completed = 0;
    for (const fileName of files.filter((name) => !name.endsWith('.m3u8'))) {
      fs.copyFileSync(path.join(directory, fileName), path.join(target, fileName));
      completed += 1;
      onProgress?.(completed / total);
    }
    for (const fileName of files.filter((name) => name.endsWith('.m3u8'))) {
      fs.copyFileSync(path.join(directory, fileName), path.join(target, fileName));
      completed += 1;
      onProgress?.(completed / total);
    }
    return;
  }
  if (isDirectAdminStorage()) {
    const files = fs.readdirSync(directory).filter((fileName) => /\.(m3u8|ts)$/i.test(fileName));
    const total = files.length || 1;
    let completed = 0;
    // FTP connections can reset during large HLS trees. Reconnect and resume
    // the complete tree instead of leaving a partial archive permanently
    // failed; uploads are idempotent because every path is deterministic.
    await withRetry(() => withDirectAdminFtp(async (client) => {
      await client.ensureDir(directAdminPath(`hls/${videoId}`));
      for (const fileName of files) {
        const filePath = path.join(directory, fileName);
        await client.uploadFrom(filePath, directAdminPath(`hls/${videoId}/${fileName}`));
        completed += 1;
        onProgress?.(Math.min(completed, total) / total);
      }
    }), DIRECTADMIN_HLS_RETRIES, `DirectAdmin HLS upload:${videoId}`);
    return;
  }
  const files = fs.readdirSync(directory).filter((fileName) => /\.(m3u8|ts)$/i.test(fileName));
  const total = files.length || 1;
  let completed = 0;
  for (const fileName of files) {
    const filePath = path.join(directory, fileName);
    const size = fs.statSync(filePath).size;
    await withRetry(() => bunnyApi.put(`/${hlsObjectPath(videoId, fileName)}`, fs.createReadStream(filePath), {
      headers: { 'Content-Type': contentTypeFor(fileName), 'Content-Length': size, 'Cache-Control': fileName.endsWith('.m3u8') ? 'public, max-age=60' : 'public, max-age=31536000, immutable' },
      maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 300000,
    }), MAX_RETRIES, `uploadHls:${fileName}`);
    completed += 1;
    onProgress?.(completed / total);
  }
}

async function verifyHls(videoId) {
  const cachedAt = hlsVerificationCache.get(videoId) || 0;
  if (cachedAt > Date.now() - HLS_VERIFY_CACHE_MS) {
    return { cached: true };
  }
  const unsignedManifestUrl = getHlsUrl(videoId);
  const manifestUrl = TOKEN_AUTH_KEY
    ? getSignedHlsUrl(videoId)
    : verificationUrl(unsignedManifestUrl);
  if (!manifestUrl) throw new Error('Bunny CDN host is not configured');
  const manifest = await withRetry(async () => {
    const response = await axios.get(manifestUrl, { timeout: 15000, responseType: 'text', headers: { 'Cache-Control': 'no-cache' }, validateStatus: () => true });
    if (response.status < 200 || response.status >= 300 || !String(response.data || '').includes('#EXTM3U')) {
      const error = new Error(`CDN HLS manifest verification failed (${response.status})`);
      error.response = { status: response.status };
      throw error;
    }
    return response;
  }, HLS_VERIFY_RETRIES, 'HLS manifest verification');
  const segments = String(manifest.data).split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && /\.(ts|m4s)(\?|$)/i.test(line));
  if (!segments.length) throw new Error('CDN HLS manifest contains no media segment');
  const segmentUrls = segments.map((segment) => {
    const rawSegmentUrl = TOKEN_AUTH_KEY
      ? new URL(segment, unsignedManifestUrl).toString()
      : verificationUrl(new URL(segment, unsignedManifestUrl).toString());
    return TOKEN_AUTH_KEY
      ? getSignedCdnUrl(rawSegmentUrl, Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS)
      : rawSegmentUrl;
  });
  const verifySegment = async (segmentUrl) => withRetry(async () => {
    // Verify the real media path, not only HEAD support. A small ranged GET
    // catches CDN token/origin failures while avoiding a full segment download.
    // Bunny can reject a Range request for a freshly-published TS object
    // with 412 even though normal playback works. Read only the first stream
    // chunk instead of making verification depend on Range semantics.
    const response = await axios.get(segmentUrl, {
      timeout: 10000,
      responseType: 'stream',
      validateStatus: () => true,
    });
    let firstChunkBytes = 0;
    if (response.status >= 200 && response.status < 400) {
      firstChunkBytes = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          if (error) reject(error); else resolve(value);
        };
        response.data.once('data', (chunk) => {
          response.data.on('error', () => {});
          response.data.destroy();
          finish(null, chunk?.length || 0);
        });
        response.data.once('end', () => finish(null, 0));
        response.data.once('error', (error) => finish(error));
      });
    }
    if (response.status < 200 || response.status >= 400 || !firstChunkBytes) {
      const error = new Error(`CDN HLS segment verification failed (${response.status})`);
      error.response = { status: response.status };
      throw error;
    }
    return response;
  }, HLS_VERIFY_RETRIES, 'HLS segment verification');
  // Validate every VOD segment before publishing/returning HLS. Checking only
  // segment 0 allowed partially uploaded trees to reach the player, where a
  // later missing segment produced the recurring "video stream" error.
  for (const segmentUrl of segmentUrls) await verifySegment(segmentUrl);
  hlsVerificationCache.set(videoId, Date.now());
  return { manifestUrl, segmentUrl: segmentUrls[0], segmentCount: segmentUrls.length };
}

function base64Url(buffer) {
  return buffer.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Bunny CDN Token Authentication V2 signer.
 * The signature is HMAC-SHA256(key, signaturePath + expires + signingData)
 * and the token must include the HS256- prefix.
 */
function signCdnPath(pathname, expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS, extraParams = {}) {
  if (!TOKEN_AUTH_KEY) throw new Error('BUNNY_TOKEN_AUTH_KEY is not configured');
  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const params = Object.entries(extraParams)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  const signingData = params.map(([key, value]) => `${key}=${value}`).join('&');
  const payload = `${extraParams.token_path || normalizedPath}${expiresAt}${signingData}`;
  const token = `HS256-${base64Url(crypto.createHmac('sha256', TOKEN_AUTH_KEY).update(payload).digest())}`;
  return { token, expiresAt, params };
}

function appendSignedQuery(url, signed) {
  const target = new URL(url);
  target.searchParams.set('token', signed.token);
  for (const [key, value] of signed.params) target.searchParams.set(key, String(value));
  target.searchParams.set('expires', String(signed.expiresAt));
  return target.toString();
}

function verificationUrl(url) {
  const target = new URL(url);
  // Prevent a short-lived CDN 404, cached while DirectAdmin publishes the
  // HLS tree, from becoming the durable processing result.
  target.searchParams.set('_nb_verify', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  return target.toString();
}

function getSignedHlsUrl(videoId, expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS) {
  const base = new URL(getHlsUrl(videoId));
  const tokenPath = `/${STORAGE_PREFIX}/hls/${videoId}/`;
  return appendSignedQuery(base.toString(), signCdnPath(base.pathname, expiresAt, { token_path: tokenPath }));
}

function getSignedCdnUrl(url, expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS) {
  const target = new URL(url);
  return appendSignedQuery(target.toString(), signCdnPath(target.pathname, expiresAt));
}

function getDirectPlayUrl(videoId) {
  assertConfigured();
  if (isDirectAdminStorage()) return `${DIRECTADMIN_PUBLIC_URL}/${videoId}.mp4`;
  return `https://${CDN_HOST}/${STORAGE_PREFIX}/${videoId}.mp4`;
}
function getSignedDirectPlayUrl(videoId, expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS) {
  const url = getDirectPlayUrl(videoId);
  return appendSignedQuery(url, signCdnPath(new URL(url).pathname, expiresAt));
}
function getHlsUrl(videoId) {
  if (!CDN_HOST) return null;
  if (STORAGE_DRIVER === 'local') return `${PUBLIC_API_URL}/nightbox/hls/${encodeURIComponent(videoId)}/master.m3u8`;
  return `https://${CDN_HOST}/${STORAGE_PREFIX}/hls/${videoId}/master.m3u8`;
}
function getEmbedUrl(videoId) { return getDirectPlayUrl(videoId); }
const cdnAvailability = new Map();
async function getCdnUrlIfAvailable(videoId) {
  if (isDirectAdminStorage()) return getDirectPlayUrl(videoId);
  if (!CDN_HOST && !CDN_FALLBACK_HOST) return null;
  const cached = cdnAvailability.get(videoId);
  if (cached && cached.expiresAt > Date.now()) return cached.available ? cached.url : null;
  const hosts = [...new Set([CDN_HOST, CDN_FALLBACK_HOST].filter(Boolean))];
  for (const host of hosts) {
    const url = `https://${host}/${STORAGE_PREFIX}/${videoId}.mp4`;
    try {
      const response = await axios.head(url, { timeout: 4000, validateStatus: () => true });
      if (response.status >= 200 && response.status < 400) {
        cdnAvailability.set(videoId, { available: true, url, expiresAt: Date.now() + 60_000 });
        return url;
      }
    } catch (_) { /* Try the next configured CDN host. */ }
  }
  cdnAvailability.set(videoId, { available: false, url: null, expiresAt: Date.now() + 15_000 });
  return null;
}
// Share links are public-facing URLs. Keep the API origin configurable for
// legacy deployments, but default new links to the main NightBox domain.
function getWatchUrl(videoId) {
  const publicWatchUrl = String(process.env.PUBLIC_WATCH_URL || process.env.DOMAIN_URL || 'https://nightbox.in').replace(/\/$/, '');
  return `${publicWatchUrl}/watch/${videoId}`;
}
function cleanupTempFile(filePath) { try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (error) { console.error('[Cleanup] Failed:', error.message); } }

module.exports = { createVideo, uploadVideo, uploadVideoFromUrl, uploadCreatorFile, deleteCreatorFile, downloadVideoToFile, uploadHlsDirectory, verifyHls, signCdnPath, getSignedHlsUrl, getSignedCdnUrl, getVideo, deleteVideo, deleteHlsDirectory, getEmbedUrl, getDirectPlayUrl, getSignedDirectPlayUrl, getHlsUrl, getCdnUrlIfAvailable, getWatchUrl, getCreatorFilePath, getCreatorFileUrl, cleanupTempFile, getLocalPath: (videoId) => STORAGE_DRIVER === 'local' ? localPath(videoId) : null, getLegacyLocalPath: legacyLocalPath, isLocalStorage: () => STORAGE_DRIVER === 'local', isDirectAdminStorage, hasTokenAuth: () => Boolean(TOKEN_AUTH_KEY), hasSourceTokenAuth: () => Boolean(TOKEN_AUTH_KEY && !isDirectAdminStorage()) };
