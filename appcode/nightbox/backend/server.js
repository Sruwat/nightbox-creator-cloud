/**
 * Video Streaming Backend Server
 * Express API with Bunny.net Stream integration
 *
 * Security & Performance features:
 * - Helmet for security headers
 * - Compression for response optimization
 * - Rate limiting on upload endpoints
 * - API key auth for destructive operations
 * - Input sanitization
 * - Graceful shutdown
 * - Request logging
 */

require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const { OAuth2Client } = require('google-auth-library');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('node:child_process');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const axios = require('axios');
const bunny = require('./bunny');
const store = require('./database');
const transcoder = require('./transcoder');
const ipCountry = require('./ip-country');

const app = express();
const googleAuthClient = new OAuth2Client();
// The production path is Nginx (and optionally Cloudflare) -> Node. Trust one
// proxy hop so Express rate limiting uses the real client address.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const DOMAIN_URL = String(process.env.PUBLIC_SITE_URL || 'https://nightbox.in').replace(/\/$/, '');
const PUBLIC_API_URL = String(process.env.PUBLIC_API_URL || 'https://api.nightbox.in').replace(/\/$/, '');
// Aggregate creator storage is unlimited. Individual uploads still have the
// 2 GiB per-file limit enforced by multer/Bunny below.
const CREATOR_DEFAULT_QUOTA_BYTES = null;
const CREATOR_MAX_QUOTA_BYTES = null;
const BUNNY_STORAGE_PASSWORD = process.env.BUNNY_STORAGE_PASSWORD;
const BUNNY_STORAGE_ZONE = process.env.BUNNY_STORAGE_ZONE;
const BUNNY_LOCAL_STORAGE = String(process.env.VIDEO_STORAGE_DRIVER || '').toLowerCase() === 'local';
// Both storage drivers can publish HLS: local mode writes segments under the
// media origin's /nightbox/hls path, which the CDN pulls on demand.
const HLS_TRANSCODE_ENABLED = process.env.ENABLE_HLS_TRANSCODE !== 'false' && Boolean(process.env.BUNNY_CDN_HOST);
// Admin approval is optional. Keep it enabled only when explicitly requested;
// otherwise a completed, copyright-approved HLS asset becomes visible automatically.
const REQUIRE_ADMIN_APPROVAL = String(process.env.REQUIRE_ADMIN_APPROVAL || 'false').toLowerCase() === 'true';
const DISTRIBUTED_WORKER_MODE = String(process.env.DISTRIBUTED_WORKER_MODE || 'false').toLowerCase() === 'true';
const WORKER_SHARED_SECRET = String(process.env.WORKER_SHARED_SECRET || '').trim();
const WORKER_MAX_JOB_ATTEMPTS = Math.max(1, Number(process.env.WORKER_MAX_JOB_ATTEMPTS || 3));
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || crypto.randomBytes(32).toString('hex');
// Conversion bots can identify a creator by Telegram's verified sender ID.
// This is deliberately separate from creator API keys: the shared secret
// authenticates the bot service, while the Telegram ID selects the owner.
const NIGHTBOX_BOT_INTEGRATION_KEY = process.env.NIGHTBOX_BOT_INTEGRATION_KEY || '';
// Keep API keys valid across an AUTH_SECRET rotation. A dedicated
// API_KEY_HASH_SECRET can be used as a stable pepper in future deployments;
// AUTH_SECRET_PREVIOUS provides a safe migration window for existing keys.
const API_KEY_HASH_SECRETS = [...new Set([
  process.env.API_KEY_HASH_SECRET,
  process.env.AUTH_SECRET,
  process.env.AUTH_SECRET_PREVIOUS,
].filter(Boolean))];
const allowedOrigins = [...new Set([
  ...(process.env.WEB_ORIGINS || 'http://localhost:4173,http://localhost:4174').split(',').map((value) => value.trim()).filter(Boolean),
  'https://nightbox.in',
  'https://www.nightbox.in',
  // Android ExoPlayer sends the API origin on manifest/segment proxy requests.
  // Keep it explicitly allow-listed so playback does not fail after token auth.
  'https://api.nightbox.in',
  PUBLIC_API_URL,
  'https://admin.nightbox.in',
  'https://video.nightbox.in',
])];

if (process.env.NODE_ENV === 'production') {
  for (const name of ['AUTH_SECRET', 'IP_HASH_SECRET', 'VIEW_HASH_SECRET', 'ADMIN_API_KEY']) {
    if (!process.env[name] || process.env[name].length < 32) throw new Error(`${name} must be configured with at least 32 characters in production`);
  }
}

function bearerUser(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const user = store.verifyToken(header.slice(7));
  return user?.status === 'suspended' ? null : user;
}

function requireUser(req, res, next) {
  const user = bearerUser(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  const user = bearerUser(req);
  if (user?.role === 'admin') { req.user = user; return next(); }
  if ((req.headers['x-api-key'] || req.query.apiKey) === ADMIN_API_KEY) return next();
  return res.status(403).json({ error: 'Administrator access required' });
}

function apiKeyUser(req) {
  const value = String(req.headers['x-bot-key'] || req.headers['x-api-key'] || '');
  if (!value.startsWith('nb_live_')) return null;
  const key = API_KEY_HASH_SECRETS
    .map((secret) => store.hash(`${value}|${secret}`))
    .map((keyHash) => store.db.prepare('SELECT id,user_id FROM creator_api_keys WHERE key_hash=? AND revoked_at IS NULL').get(keyHash))
    .find(Boolean);
  if (!key) return null;
  store.db.prepare('UPDATE creator_api_keys SET last_used_at=? WHERE id=?').run(store.now(), key.id);
  const user = store.findUserById(key.user_id);
  return user?.status === 'suspended' ? null : user;
}

function telegramBotIdentity(req) {
  const supplied = String(req.headers['x-nightbox-bot-key'] || '');
  if (!NIGHTBOX_BOT_INTEGRATION_KEY || !supplied) return null;
  const expected = Buffer.from(NIGHTBOX_BOT_INTEGRATION_KEY);
  const actual = Buffer.from(supplied);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  const telegramUserId = String(req.headers['x-telegram-user-id'] || '').trim();
  if (!/^\d{1,32}$/.test(telegramUserId)) return null;
  return { telegramUserId };
}

function telegramBotUser(req) {
  const identity = telegramBotIdentity(req);
  if (!identity) return null;
  const user = store.db.prepare(
    "SELECT id,email,role,status,telegram_user_id FROM users WHERE telegram_user_id=? AND role='creator'"
  ).get(identity.telegramUserId);
  return user?.status === 'suspended' ? null : user;
}

function uploadOwner(req) {
  return bearerUser(req) || apiKeyUser(req) || telegramBotUser(req);
}

function isBotRequest(req) {
  return Boolean(req.headers['x-bot-key'] || req.headers['x-nightbox-bot-key']);
}

function requestIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwardedIp = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'];
    if (forwardedIp && net.isIP(String(forwardedIp).trim())) return String(forwardedIp).trim();
  }
  return String(req.ip || req.socket.remoteAddress || '').trim();
}

function viewerCountry(req) {
  const testCountry = process.env.NODE_ENV === 'production' ? null : req.headers['x-country-code'];
  if (typeof testCountry === 'string' && /^[A-Z]{2}$/i.test(testCountry)) return testCountry.toUpperCase();
  return ipCountry(requestIp(req));
}

async function viewerIsBlocked(req) {
  const ip = requestIp(req);
  const userAgent = String(req.headers['user-agent'] || '').toLowerCase();
  if (/\b(bot|crawler|spider|headless|curl|wget)\b/.test(userAgent)) return true;
  const blocked = new Set(String(process.env.BLOCKED_IP_HASHES || '').split(',').map((value) => value.trim()).filter(Boolean));
  const ipHash = store.hash(`${ip}|${process.env.IP_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
  if (blocked.has(ipHash)) return true;
  // Basic bot filtering and the per-IP view cap remain active when no reputation vendor is configured.
  if (!process.env.IPQUALITYSCORE_API_KEY) return false;
  if (!ip || ip === '::1' || ip === '127.0.0.1') return false;
  try {
    const response = await axios.get(`https://ipqualityscore.com/api/json/ip/${process.env.IPQUALITYSCORE_API_KEY}/${encodeURIComponent(ip)}`, { timeout: 2500 });
    return Boolean(response.data?.vpn || response.data?.proxy || response.data?.tor || response.data?.bot_status);
  } catch (error) {
    console.warn('IP reputation lookup unavailable:', error.message);
    return process.env.NODE_ENV === 'production' || process.env.BLOCK_ON_REPUTATION_FAILURE === 'true';
  }
}

async function validateRemoteUrl(value) {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Invalid remote URL');
  const addresses = await dns.lookup(parsed.hostname, { all: true });
  const isPrivate = (address) => {
    if (address === '::1' || address.startsWith('fc') || address.startsWith('fd') || address.startsWith('fe80')) return true;
    if (net.isIPv4(address)) return /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(address);
    if (net.isIPv6(address) && address.startsWith('::ffff:')) return isPrivate(address.slice(7));
    return false;
  };
  if (!addresses.length || addresses.some(({ address }) => isPrivate(address))) throw new Error('Remote URL resolves to a private network');
  return parsed.toString();
}

function fileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const digest = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(digest.digest('hex')));
  });
}

const PLAYBACK_TOKEN_SECRET = process.env.PLAYBACK_TOKEN_SECRET || process.env.AUTH_SECRET || '';
const PLAYBACK_TOKEN_TTL_SECONDS = Math.max(30, Number(process.env.PLAYBACK_TOKEN_TTL_SECONDS || 60));

function encodePlaybackToken(videoId, sessionId, expiresAt) {
  if (!PLAYBACK_TOKEN_SECRET) throw new Error('PLAYBACK_TOKEN_SECRET is not configured');
  const payload = Buffer.from(JSON.stringify({ videoId, sessionId, exp: expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', PLAYBACK_TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function decodePlaybackToken(value) {
  if (!PLAYBACK_TOKEN_SECRET || typeof value !== 'string' || !value.includes('.')) return null;
  const [payload, signature] = value.split('.', 2);
  const expected = crypto.createHmac('sha256', PLAYBACK_TOKEN_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!decoded.videoId || !decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch (_) { return null; }
}

function authorizedPlaybackToken(req, videoId) {
  const supplied = String(req.query?.token || req.headers['x-playback-token'] || '');
  const decoded = decodePlaybackToken(supplied);
  return decoded && decoded.videoId === videoId ? decoded : null;
}

function playbackReady(video) {
  return Boolean(video
    && video.processing_status === 'completed'
    && (!REQUIRE_ADMIN_APPROVAL || video.copyright_status === 'approved')
    && video.visibility === 'visible'
    && video.cdn_verified_at
    && (!REQUIRE_ADMIN_APPROVAL || video.approval_status === 'approved'));
}

function videoLifecycle(videoId) {
  return store.db.prepare(`SELECT id,title,status,playback_status AS playbackStatus,playback_error AS playbackError,
    processing_status, copyright_status, approval_status, visibility, processing_stage, processing_progress AS processingProgress, processing_attempts, processing_error,
    hls_ready_at, cdn_verified_at, approved_at, rejected_at, rejection_reason, thumbnail_url AS thumbnailUrl,
    owner_id AS ownerId, file_size AS fileSize, created_at AS createdAt
    FROM videos WHERE id=?`).get(videoId) || null;
}

function updateProcessing(videoId, stage, progress) {
  const safeProgress = Math.max(0, Math.min(100, Number(progress) || 0));
  const processingStatus = stage === 'cdn_verifying' ? 'cdn_verifying' : stage === 'completed' ? 'completed' : stage === 'queued' ? 'queued' : 'transcoding';
  store.db.prepare("UPDATE videos SET processing_status=?,processing_stage=?,processing_progress=?,processing_started_at=COALESCE(processing_started_at,?) WHERE id=?")
    .run(processingStatus, stage, safeProgress, store.now(), videoId);
}

function publicProcessingStage(stage) {
  return ({
    queued: 'Preparing video', downloading: 'Preparing video', uploading: 'Uploading video',
    transcoding: 'Converting video', cdn_upload: 'Finalizing video', cdn_verifying: 'Making video ready',
    completed: 'Ready', failed: 'Could not prepare video',
  })[stage] || 'Preparing video';
}

function notifyVideo(videoId, type, payload = {}) {
  const video = videoLifecycle(videoId);
  if (!video) return;
  store.db.prepare('INSERT INTO video_notifications (id,video_id,owner_id,notification_type,payload_json,created_at) VALUES (?,?,?,?,?,?)')
    .run(store.id(), videoId, video.ownerId || null, type, JSON.stringify(payload), store.now());
}

function finalizeVideoVisibility(videoId) {
  const video = videoLifecycle(videoId);
  if (!video || video.processing_status !== 'completed' || !video.cdn_verified_at) return video;
  const approvalReady = !REQUIRE_ADMIN_APPROVAL || video.approval_status === 'approved';
  const copyrightReady = !REQUIRE_ADMIN_APPROVAL || video.copyright_status === 'approved';
  const needsAutoNormalization = !REQUIRE_ADMIN_APPROVAL && (video.approval_status !== 'approved' || video.copyright_status !== 'approved');
  if (approvalReady && copyrightReady && (video.visibility !== 'visible' || needsAutoNormalization)) {
    store.db.prepare("UPDATE videos SET approval_status=CASE WHEN ? THEN 'approved' ELSE approval_status END,visibility='visible',approved_at=COALESCE(approved_at,?),processing_stage='completed' WHERE id=?")
      // better-sqlite3 does not bind JavaScript booleans. Use SQLite's
      // integer representation so playback-token generation cannot crash
      // while normalizing visibility for an already-ready video.
      .run(REQUIRE_ADMIN_APPROVAL ? 0 : 1, store.now(), videoId);
    if (!REQUIRE_ADMIN_APPROVAL && video.copyright_status !== 'approved') {
      store.db.prepare("UPDATE videos SET copyright_status='approved' WHERE id=?").run(videoId);
    }
    notifyVideo(videoId, 'video_ready', { watchUrl: bunny.getWatchUrl(videoId) });
  }
  return videoLifecycle(videoId);
}

// Track active uploads for health monitoring
let activeUploads = 0;
const startTime = Date.now();

// ─────────────────────────────────────────────
// Security Middleware
// ─────────────────────────────────────────────

// Helmet for security headers (disable CSP for iframe embeds)
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  // Google Identity Services uses a popup and window.postMessage during sign-in.
  // Allow that popup flow without disabling the isolation policy entirely.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));

// Compression for performance
app.use(compression({
  threshold: 1024, // Only compress responses > 1KB
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  },
}));

// Request logging
app.use(morgan(':method :url :status :res[content-length] - :response-time ms'));

// CORS — restrict in production
app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin || allowedOrigins.includes(origin)) {
      cb(null, true);
    } else cb(new Error('Origin is not allowed'));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Country-Code'],
}));

app.use('/api/webhooks/razorpay', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));

function workerAuthorized(req) {
  if (!WORKER_SHARED_SECRET) return false;
  const supplied = String(req.headers['x-worker-key'] || '');
  const expected = Buffer.from(WORKER_SHARED_SECRET);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function requireWorker(req, res, next) {
  if (!workerAuthorized(req)) return res.status(401).json({ error: 'Worker authorization required' });
  next();
}

function workerLoadAllowsClaim(worker) {
  const cpu = Number(worker?.cpuLoad || 0);
  const memory = Number(worker?.memoryRatio || 0);
  const disk = Number(worker?.diskRatio || 0);
  const concurrency = Math.max(1, Number(worker?.concurrency || 1));
  const active = Math.max(0, Number(worker?.activeJobs || 0));
  return cpu < 0.9 && memory < 0.9 && disk < 0.9 && active < concurrency;
}

// Distributed workers use the primary only as a durable coordinator. The
// worker never receives creator credentials; it receives a short-lived source
// URL and reports state using the shared worker key.
app.post('/internal/workers/heartbeat', requireWorker, (req, res) => {
  const workerId = String(req.body?.workerId || '').trim().slice(0, 120);
  if (!workerId) return res.status(400).json({ error: 'workerId is required' });
  const now = store.now();
  store.db.prepare(`INSERT INTO processing_worker_nodes
    (id,status,concurrency,active_jobs,cpu_load,memory_ratio,disk_ratio,last_seen_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,concurrency=excluded.concurrency,
      active_jobs=excluded.active_jobs,cpu_load=excluded.cpu_load,memory_ratio=excluded.memory_ratio,
      disk_ratio=excluded.disk_ratio,last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at`)
    .run(workerId, 'online', Math.max(1, Number(req.body?.concurrency || 1)), Math.max(0, Number(req.body?.activeJobs || 0)),
      Math.max(0, Number(req.body?.cpuLoad || 0)), Math.max(0, Number(req.body?.memoryRatio || 0)),
      Math.max(0, Number(req.body?.diskRatio || 0)), now, now);
  res.json({ ok: true, serverTime: now });
});

// The Traffic VPS autoscaler uses this small authenticated view to decide
// whether another bounded worker container is needed. It deliberately
// exposes queue depth and worker load only to the worker control plane.
app.post('/internal/workers/queue-status', requireWorker, (req, res) => {
  const pending = store.db.prepare(`SELECT COUNT(*) AS count FROM video_jobs j
    JOIN videos v ON v.id=j.video_id
    WHERE j.status IN ('queued','retry','processing')
      AND v.processing_status <> 'completed'`).get();
  const workers = store.db.prepare(`SELECT id,status,concurrency,active_jobs AS activeJobs,
      cpu_load AS cpuLoad,memory_ratio AS memoryRatio,disk_ratio AS diskRatio,last_seen_at AS lastSeenAt
    FROM processing_worker_nodes ORDER BY id`).all();
  res.json({ pending: Number(pending?.count || 0), workers });
});

function recoverStaleProcessingJobs() {
  const now = store.now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const stale = store.db.prepare(`
      SELECT video_id AS videoId
      FROM video_jobs
      WHERE status='processing'
        AND locked_at IS NOT NULL
        AND locked_at < datetime('now','-30 minutes')
      LIMIT 100
    `).all();
    if (!stale.length) {
      store.db.exec('COMMIT');
      return 0;
    }
    const recover = store.db.prepare(`
      UPDATE video_jobs
      SET status='retry', next_attempt_at=?, locked_at=NULL, claimed_by=NULL,
          last_error=COALESCE(last_error,'Worker lease expired; job requeued'), updated_at=?
      WHERE video_id=? AND status='processing'
    `);
    const requeueVideo = store.db.prepare(`
      UPDATE videos
      SET processing_status='queued', processing_stage='queued', processing_error=?
      WHERE id=? AND status <> 'deleted' AND processing_status <> 'completed'
    `);
    for (const row of stale) {
      recover.run(now, now, row.videoId);
      requeueVideo.run('Worker lease expired; processing job requeued', row.videoId);
    }
    store.db.exec('COMMIT');
    console.warn(`[Worker recovery] Requeued ${stale.length} stale processing job(s).`);
    return stale.length;
  } catch (error) {
    try { store.db.exec('ROLLBACK'); } catch (_) { /* no-op */ }
    console.error('[Worker recovery] Failed:', error.message);
    return 0;
  }
}

app.post('/internal/workers/claim', requireWorker, (req, res) => {
  const workerId = String(req.body?.workerId || '').trim().slice(0, 120);
  if (!workerId) return res.status(400).json({ error: 'workerId is required' });
  const worker = {
    concurrency: Number(req.body?.concurrency || 1),
    activeJobs: Number(req.body?.activeJobs || 0),
    cpuLoad: Number(req.body?.cpuLoad || 0),
    memoryRatio: Number(req.body?.memoryRatio || 0),
    diskRatio: Number(req.body?.diskRatio || 0),
  };
  if (!workerLoadAllowsClaim(worker)) return res.status(204).end();

  recoverStaleProcessingJobs();
  const now = store.now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    // Fairness is based first on active jobs per creator, then on the last
    // assignment timestamp. This gives every creator a turn during bursts.
    const job = store.db.prepare(`
      SELECT j.video_id AS videoId, j.attempts, v.title, v.owner_id AS ownerId,
        COALESCE((SELECT COUNT(*) FROM video_jobs aj JOIN videos av ON av.id=aj.video_id
          WHERE av.owner_id IS v.owner_id AND aj.status='processing'), 0) AS activeForCreator,
        COALESCE(f.last_assigned_at, '') AS lastAssignedAt
      FROM video_jobs j
      JOIN videos v ON v.id=j.video_id
      LEFT JOIN processing_fairness f ON f.creator_id=COALESCE(v.owner_id, 'unassigned')
      WHERE j.status IN ('queued','retry')
        AND v.status <> 'deleted'
        AND v.processing_status <> 'completed'
        AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
        AND (j.locked_at IS NULL OR j.locked_at < datetime('now','-10 minutes'))
      ORDER BY activeForCreator ASC, lastAssignedAt ASC, j.updated_at ASC
      LIMIT 1`).get(now);
    if (!job) {
      store.db.exec('COMMIT');
      return res.status(204).end();
    }
    const creatorKey = job.ownerId || 'unassigned';
    const attempts = Number(job.attempts || 0) + 1;
    store.db.prepare(`UPDATE video_jobs SET status='processing',attempts=?,claimed_by=?,locked_at=?,updated_at=? WHERE video_id=?`).run(attempts, workerId, now, now, job.videoId);
    store.db.prepare(`INSERT INTO processing_fairness (creator_id,last_assigned_at) VALUES (?,?) ON CONFLICT(creator_id) DO UPDATE SET last_assigned_at=excluded.last_assigned_at`).run(creatorKey, now);
    store.db.prepare(`UPDATE videos SET processing_status='transcoding',processing_stage='queued',processing_started_at=COALESCE(processing_started_at,?),processing_error=NULL WHERE id=?`).run(now, job.videoId);
    store.db.exec('COMMIT');

    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    // Traffic workers cannot read the primary VPS filesystem directly. In
    // local-storage mode give them a short-lived, signed source URL served by
    // this backend; Bunny URLs are still used for Bunny/DirectAdmin modes.
    const sourceToken = encodePlaybackToken(job.videoId, null, expiresAt);
    const sourceUrl = bunny.isLocalStorage()
      ? `${PUBLIC_API_URL}/internal/workers/jobs/${encodeURIComponent(job.videoId)}/source?token=${encodeURIComponent(sourceToken)}`
      : (bunny.hasSourceTokenAuth()
        ? bunny.getSignedDirectPlayUrl(job.videoId, expiresAt)
        : bunny.getDirectPlayUrl(job.videoId));
    return res.json({ job: { videoId: job.videoId, title: job.title, attempts, sourceUrl, sourceExpiresAt: new Date(expiresAt * 1000).toISOString() } });
  } catch (error) {
    try { store.db.exec('ROLLBACK'); } catch (_) { /* no-op */ }
    console.error('[Worker claim] Failed:', error.message);
    return res.status(500).json({ error: 'Unable to claim processing job' });
  }
});

// Secure source handoff for distributed workers when the primary uses local
// storage. The worker receives only a short-lived signed URL and streams the
// file; it never gets filesystem access or storage credentials.
app.get('/internal/workers/jobs/:id/source', (req, res) => {
  const decoded = decodePlaybackToken(String(req.query.token || ''));
  if (!decoded || decoded.videoId !== req.params.id) return res.status(401).send('Invalid or expired worker source token');
  if (!bunny.isLocalStorage()) return res.status(404).send('Local worker source is not enabled');
  const sourcePath = bunny.getLocalPath(req.params.id);
  if (!sourcePath || !fs.existsSync(sourcePath)) return res.status(404).send('Worker source not found');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.sendFile(sourcePath, { acceptRanges: true, cacheControl: false });
});

app.post('/internal/workers/jobs/:id/progress', requireWorker, (req, res) => {
  const videoId = String(req.params.id || '');
  const workerId = String(req.body?.workerId || '').trim();
  const job = store.db.prepare('SELECT claimed_by,status FROM video_jobs WHERE video_id=?').get(videoId);
  // A worker can finish just after another worker/recovery pass has reclaimed
  // the job. Treat that late progress report as an idempotent no-op instead of
  // making the worker retry a permanently stale callback.
  if (!job || job.claimed_by !== workerId || job.status !== 'processing') return res.status(204).end();
  const stage = String(req.body?.stage || 'transcoding').slice(0, 40);
  const progress = Math.max(0, Math.min(99, Number(req.body?.progress || 0)));
  updateProcessing(videoId, stage, progress);
  store.db.prepare('UPDATE video_jobs SET updated_at=? WHERE video_id=?').run(store.now(), videoId);
  res.json({ ok: true });
});

function runTar(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `tar exited with code ${code}`)));
  });
}

function archiveEntriesAreSafe(list) {
  return String(list).split(/\r?\n/).filter(Boolean).every((entry) => {
    const normalized = entry.replace(/\\/g, '/');
    return !normalized.startsWith('/') && !normalized.split('/').includes('..');
  });
}

async function markWorkerCompleted(videoId) {
  const now = store.now();
  const hlsUrl = bunny.getHlsUrl(videoId);
  store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
  store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',processing_progress=100,cdn_verified_at=?,hls_ready_at=? WHERE id=?").run(now, now, videoId);
  store.db.prepare("UPDATE video_jobs SET status='completed',last_error=NULL,locked_at=NULL,claimed_by=NULL,updated_at=? WHERE video_id=?").run(now, videoId);
  notifyVideo(videoId, 'hls_ready', { videoId });
  finalizeVideoVisibility(videoId);
  return hlsUrl;
}

// Workers keep Bunny credentials off the Traffic VPS. They send a validated
// tar.gz HLS handoff to the primary, which performs Bunny upload and verify.
app.post('/internal/workers/jobs/:id/hls-archive', requireWorker, async (req, res) => {
  const videoId = String(req.params.id || '');
  const workerId = String(req.headers['x-worker-id'] || req.body?.workerId || '').trim();
  const job = store.db.prepare('SELECT claimed_by,status FROM video_jobs WHERE video_id=?').get(videoId);
  // Late archives from a reclaimed/completed worker are harmless; acknowledge
  // them so the worker does not loop on a stale 409 forever.
  if (!job || job.claimed_by !== workerId || job.status !== 'processing') return res.status(204).end();
  const advertisedSize = Number(req.headers['content-length'] || 0);
  if (advertisedSize > 2 * 1024 * 1024 * 1024) return res.status(413).json({ error: 'HLS handoff exceeds the 2GB limit' });
  // A handoff needs room for the compressed archive and its extracted HLS
  // tree. Reject early instead of letting tar fail halfway with ENOSPC and
  // leaving a broken processing job behind.
  try {
    const stat = fs.statfsSync(TEMP_DIR);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    const requiredBytes = Math.max(512 * 1024 * 1024, advertisedSize * 2 + 256 * 1024 * 1024);
    if (freeBytes < requiredBytes) return res.status(507).json({ error: 'Primary processing storage is temporarily full; retrying on an available worker.' });
  } catch (_) { /* continue on filesystems without statfs support */ }
  const archivePath = path.join(TEMP_DIR, `worker-handoff-${videoId}.tar.gz`);
  const extractDir = path.join(TEMP_DIR, `worker-handoff-${videoId}`);
  try {
    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    await fs.promises.rm(extractDir, { recursive: true, force: true });
    await fs.promises.rm(archivePath, { force: true });
    await new Promise((resolve, reject) => {
      const writer = fs.createWriteStream(archivePath);
      req.pipe(writer);
      writer.on('finish', resolve);
      writer.on('error', reject);
      req.on('error', reject);
    });
    const entries = await runTar(['-tzf', archivePath]);
    if (!archiveEntriesAreSafe(entries)) throw new Error('Unsafe HLS archive path');
    await fs.promises.mkdir(extractDir, { recursive: true });
    await runTar(['-xzf', archivePath, '-C', extractDir, '--no-same-owner', '--no-same-permissions']);
    const hlsFiles = fs.readdirSync(extractDir).filter((name) => /\.(m3u8|ts)$/i.test(name));
    if (!hlsFiles.some((name) => name === 'master.m3u8')) throw new Error('HLS archive does not contain master.m3u8');
    await bunny.uploadHlsDirectory(videoId, extractDir, (ratio) => { updateProcessing(videoId, 'cdn_upload', 72 + Math.round(ratio * 18)); });
    updateProcessing(videoId, 'cdn_verifying', 95);
    await bunny.verifyHls(videoId);
    const hlsUrl = await markWorkerCompleted(videoId);
    res.json({ ok: true, videoId, hlsUrl });
  } catch (error) {
    console.error('[Worker HLS handoff] Failed:', error.message);
    res.status(502).json({ error: 'HLS handoff failed' });
  } finally {
    await fs.promises.rm(archivePath, { force: true }).catch(() => {});
    await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.post('/internal/workers/jobs/:id/complete', requireWorker, (req, res) => {
  const videoId = String(req.params.id || '');
  const workerId = String(req.body?.workerId || '').trim();
  const job = store.db.prepare('SELECT claimed_by,status FROM video_jobs WHERE video_id=?').get(videoId);
  if (!job || job.claimed_by !== workerId || job.status !== 'processing') return res.status(409).json({ error: 'Job is not owned by this worker' });
  Promise.resolve(markWorkerCompleted(videoId)).then((hlsUrl) => res.json({ ok: true, videoId, hlsUrl })).catch(() => res.status(500).json({ error: 'Unable to finalize job' }));
});

app.post('/internal/workers/jobs/:id/fail', requireWorker, (req, res) => {
  const videoId = String(req.params.id || '');
  const workerId = String(req.body?.workerId || '').trim();
  const job = store.db.prepare('SELECT claimed_by,status,attempts FROM video_jobs WHERE video_id=?').get(videoId);
  if (!job || job.claimed_by !== workerId || job.status !== 'processing') return res.status(409).json({ error: 'Job is not owned by this worker' });
  const message = String(req.body?.error || 'Worker processing failed').slice(0, 2000);
  const now = store.now();
  // Storage/CDN handoff errors are transient. The source MP4 is already
  // playable through the authorized range fallback, so never turn a healthy
  // upload into a dead link just because Bunny/FTP briefly returned 404/502.
  // Keep the job queued for a later retry while the watch page continues
  // serving MP4 until HLS is verified.
  const transientHlsFailure = /HLS handoff|DirectAdmin|CDN HLS|manifest verification|segment verification|ECONNRESET|ETIMEDOUT|502|503|504/i.test(message);
  if (transientHlsFailure && Number(job.attempts || 0) >= WORKER_MAX_JOB_ATTEMPTS) {
    store.db.prepare("UPDATE video_jobs SET status='retry',last_error=?,next_attempt_at=datetime('now','+5 minutes'),locked_at=NULL,claimed_by=NULL,updated_at=? WHERE video_id=?").run(message, now, videoId);
    store.db.prepare("UPDATE videos SET processing_status='queued',processing_stage='queued',processing_error=?,playback_status='processing',hls_url=NULL WHERE id=?").run(message, videoId);
    return res.json({ ok: true, retrying: true, transient: true });
  }
  if (Number(job.attempts || 0) < WORKER_MAX_JOB_ATTEMPTS) {
    store.db.prepare("UPDATE video_jobs SET status='retry',last_error=?,next_attempt_at=datetime('now','+30 seconds'),locked_at=NULL,claimed_by=NULL,updated_at=? WHERE video_id=?").run(message, now, videoId);
    store.db.prepare("UPDATE videos SET processing_status='queued',processing_stage='queued',processing_error=? WHERE id=?").run(message, videoId);
    return res.json({ ok: true, retrying: true });
  }
  store.db.prepare("UPDATE video_jobs SET status='failed',last_error=?,locked_at=NULL,claimed_by=NULL,updated_at=? WHERE video_id=?").run(message, now, videoId);
  store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed',processing_error=? WHERE id=?").run(message, videoId);
  notifyVideo(videoId, 'processing_failed', { videoId, error: message });
  res.json({ ok: true, retrying: false });
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.get(['/ads.txt', '/app-ads.txt'], (_req, res) => {
  const { content } = store.db.prepare('SELECT content FROM ads_txt_content WHERE id=1').get();
  res.status(200).type('text/plain').set('Cache-Control', 'no-store').send(content);
});

// HSTS Header
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// ─────────────────────────────────────────────
// Rate Limiting
// ─────────────────────────────────────────────

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // All Telegram bots share the VPS egress IP. Key authenticated uploads by
  // creator instead of making one creator's traffic throttle every bot.
  max: 120,
  keyGenerator: (req) => {
    const owner = uploadOwner(req);
    return owner?.id ? `creator:${owner.id}` : requestIp(req);
  },
  message: { error: 'Too many upload requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { error: 'Too many requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

const viewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  message: { error: 'Too many view requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

const downloadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many download requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Authentication is shared by creator and admin routes. Count only failed
  // attempts so normal sign-ins do not consume the same budget as retries.
  max: 30,
  skipSuccessfulRequests: true,
  message: { error: 'Too many authentication attempts' },
  standardHeaders: true,
  legacyHeaders: false,
});

const subscriptionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many subscription requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply rate limiting to the correct routes
app.use('/upload-file', uploadLimiter);
app.use('/upload-from-url', uploadLimiter);
app.use('/video', apiLimiter);
app.use('/api/links', viewLimiter);
app.use('/api/views', viewLimiter);
app.use('/download', downloadLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/google', authLimiter);
app.use('/api/admin/login', authLimiter);
app.use('/api/subscriptions', subscriptionLimiter);

// ─────────────────────────────────────────────
// Input Sanitization
// ─────────────────────────────────────────────

function sanitizeInput(str) {
  if (!str || typeof str !== 'string') return '';
  // Remove HTML tags
  str = str.replace(/<[^>]*>/g, '');
  // Remove dangerous characters
  str = str.replace(/[<>"';{}()\\]/g, '');
  // Limit length
  return str.trim().substring(0, 200);
}

// ─────────────────────────────────────────────
// Auth Middleware
// ─────────────────────────────────────────────

function requireApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'] || req.query.apiKey;
  if (!apiKey || apiKey !== ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized. API key required.' });
  }
  next();
}

function creatorStorageQuota(creatorId) {
  return null;
}

function creatorStorageUsage(creatorId) {
  const staleBefore = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  store.db.prepare('DELETE FROM creator_storage_reservations WHERE created_at < ?').run(staleBefore);
  const filesBytes = Number(store.db.prepare('SELECT COALESCE(SUM(size_bytes),0) AS total FROM creator_files WHERE owner_id=?').get(creatorId).total);
  const videosBytes = Number(store.db.prepare("SELECT COALESCE(SUM(file_size),0) AS total FROM videos WHERE owner_id=? AND status <> 'deleted'").get(creatorId).total);
  const usedBytes = filesBytes + videosBytes;
  const reservedBytes = Number(store.db.prepare('SELECT COALESCE(SUM(size_bytes),0) AS total FROM creator_storage_reservations WHERE creator_id=?').get(creatorId).total);
  return { usedBytes, reservedBytes, quotaBytes: creatorStorageQuota(creatorId), maximumBytes: CREATOR_MAX_QUOTA_BYTES };
}

function reserveCreatorStorage(creatorId, sizeBytes) {
  const reservationId = store.id();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const storage = creatorStorageUsage(creatorId);
    if (storage.quotaBytes !== null && storage.usedBytes + storage.reservedBytes + sizeBytes > storage.quotaBytes) {
      store.db.exec('ROLLBACK');
      return { allowed: false, storage };
    }
    store.db.prepare('INSERT INTO creator_storage_reservations (id,creator_id,size_bytes,created_at) VALUES (?,?,?,?)').run(reservationId, creatorId, sizeBytes, store.now());
    store.db.exec('COMMIT');
    return { allowed: true, reservationId };
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

function releaseCreatorStorageReservation(reservationId) {
  if (reservationId) store.db.prepare('DELETE FROM creator_storage_reservations WHERE id=?').run(reservationId);
}

function creatorFileUploadMiddleware(req, res, next) {
  creatorFileUpload.single('file')(req, res, next);
}

// ─────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────

app.post('/api/auth/register', (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== 'string' || password.length < 10) {
    return res.status(400).json({ error: 'A valid email and password of at least 10 characters are required' });
  }
  try {
    const user = store.createUser(email, password);
    res.status(201).json({ user, token: store.signToken(user) });
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'Email already registered' });
    res.status(500).json({ error: 'Unable to create account' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = typeof email === 'string' ? store.findUser(email) : null;
  if (!user || typeof password !== 'string' || !store.verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  if (user.status === 'suspended') return res.status(403).json({ error: 'This account is suspended' });
  res.json({ user: { id: user.id, email: user.email, role: user.role }, token: store.signToken(user) });
});

app.post('/api/auth/google', async (req, res) => {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const credential = req.body?.credential;
  if (!clientId) return res.status(503).json({ error: 'Google sign-in is not configured on the server' });
  if (typeof credential !== 'string' || credential.length > 12000) {
    return res.status(400).json({ error: 'A valid Google credential is required' });
  }

  try {
    const ticket = await googleAuthClient.verifyIdToken({ idToken: credential, audience: clientId });
    const claims = ticket.getPayload();
    if (!claims?.sub || !claims.email || (claims.email_verified !== true && claims.email_verified !== 'true')) {
      return res.status(401).json({ error: 'Google did not return a verified email identity' });
    }

    const user = store.linkGoogleUser(claims.email, claims.sub);
    if (user.role !== 'creator') return res.status(403).json({ error: 'Google sign-in is only available for creator accounts' });
    if (user.status === 'suspended') return res.status(403).json({ error: 'This account is suspended' });
    return res.json({ user: { id: user.id, email: user.email, role: user.role, name: claims.name || claims.email.split('@')[0], picture: claims.picture || null }, token: store.signToken(user) });
  } catch (error) {
    if (String(error.message).includes('already linked')) {
      return res.status(409).json({ error: 'This email is already linked to a different Google account' });
    }
    return res.status(401).json({ error: 'Google sign-in could not be verified' });
  }
});

app.post('/api/admin/login', (req, res) => {
  const submittedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  const configuredEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const configuredPassword = process.env.ADMIN_PASSWORD;
  if (!configuredEmail || !configuredPassword) return res.status(503).json({ error: 'Admin credentials are not configured on the server' });
  if (submittedEmail !== configuredEmail || password !== configuredPassword) return res.status(401).json({ error: 'Invalid administrator credentials' });
  let admin = store.findUser(configuredEmail);
  if (!admin) admin = store.createUser(configuredEmail, configuredPassword, 'admin');
  if (admin.role !== 'admin') return res.status(403).json({ error: 'Account is not an administrator' });
  res.json({ user: { id: admin.id, email: admin.email, role: admin.role }, token: store.signToken(admin) });
});

app.get('/api/me', requireUser, (req, res) => res.json({ user: store.findUserById(req.user.id) }));
app.post('/api/account/password', requireUser, (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  const user = store.findUserById(req.user.id);
  const stored = store.findUser(user.email);
  if (!stored || !store.verifyPassword(currentPassword, stored.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  if (newPassword.length < 10) return res.status(400).json({ error: 'New password must be at least 10 characters' });
  store.db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(store.hashPassword(newPassword), req.user.id);
  res.json({ updated: true });
});

app.get('/api/creator/api-keys', requireUser, (req, res) => res.json({ keys: store.db.prepare('SELECT id,key_prefix AS prefix,created_at AS createdAt,last_used_at AS lastUsedAt,revoked_at AS revokedAt FROM creator_api_keys WHERE user_id=? ORDER BY created_at DESC').all(req.user.id) }));
app.get('/api/creator/bot-identity', (req, res) => {
  const user = apiKeyUser(req);
  if (!user) return res.status(401).json({ error: 'Valid creator bot key is required' });
  res.json({ user: { id: user.id, email: user.email } });
});
app.post('/api/creator/telegram-link', (req, res) => {
  const user = apiKeyUser(req);
  const identity = telegramBotIdentity(req);
  if (!user || !identity) return res.status(401).json({ error: 'Creator key and bot identity are required' });

  const alreadyLinked = store.db.prepare(
    "SELECT id,email FROM users WHERE telegram_user_id=? AND id<>? AND role='creator'"
  ).get(identity.telegramUserId, user.id);
  if (alreadyLinked) return res.status(409).json({ error: 'This Telegram account is already linked to another creator account' });

  store.db.prepare("UPDATE users SET telegram_user_id=? WHERE id=? AND role='creator'").run(identity.telegramUserId, user.id);
  res.json({ linked: true, user: { id: user.id, email: user.email, telegramUserId: identity.telegramUserId } });
});
app.post('/api/creator/api-keys', requireUser, (req, res) => {
  const raw = `nb_live_${crypto.randomBytes(24).toString('base64url')}`;
  const keyHashSecret = API_KEY_HASH_SECRETS[0] || 'local-development-secret-change-me';
  const keyHash = store.hash(`${raw}|${keyHashSecret}`);
  const record = { id: store.id(), prefix: raw.slice(0, 16), createdAt: store.now() };
  store.db.prepare('INSERT INTO creator_api_keys (id,user_id,key_hash,key_prefix,created_at) VALUES (?,?,?,?,?)').run(record.id, req.user.id, keyHash, record.prefix, record.createdAt);
  res.status(201).json({ key: { ...record, value: raw } });
});
app.delete('/api/creator/api-keys/:id', requireUser, (req, res) => {
  const result = store.db.prepare('UPDATE creator_api_keys SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(store.now(), req.params.id, req.user.id);
  if (!result.changes) return res.status(404).json({ error: 'API key not found' });
  res.json({ revoked: true });
});
app.get('/api/creator/bot-events', requireUser, (req, res) => res.json({ events: store.db.prepare('SELECT id,bot_name AS botName,event_type AS eventType,external_id AS externalId,video_id AS videoId,status,error,created_at AS createdAt FROM bot_events WHERE user_id=? ORDER BY created_at DESC LIMIT 100').all(req.user.id) }));
app.post('/api/bot-events', (req, res) => {
  const owner = apiKeyUser(req);
  if (!owner) return res.status(401).json({ error: 'Valid creator bot key is required' });
  const eventType = String(req.body?.eventType || 'bot').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'bot';
  const status = String(req.body?.status || 'unknown').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'unknown';
  const botName = String(req.headers['x-bot-name'] || 'bot').slice(0, 40);
  const externalId = String(req.body?.externalId || '').slice(0, 120) || null;
  const videoId = String(req.body?.videoId || '').slice(0, 120) || null;
  const error = req.body?.error ? String(req.body.error).slice(0, 500) : null;
  store.db.prepare('INSERT INTO bot_events (id,user_id,bot_name,event_type,external_id,video_id,status,error,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(store.id(), owner.id, botName, eventType, externalId, videoId, status, error, store.now());
  res.status(201).json({ recorded: true });
});
app.get('/api/creator/folders', requireUser, (req, res) => {
  const folders = store.db.prepare('SELECT id,name,parent_id AS parentId,created_at AS createdAt FROM creator_folders WHERE owner_id=? ORDER BY name COLLATE NOCASE').all(req.user.id);
  res.json({ folders });
});
app.post('/api/creator/folders', requireUser, (req, res) => {
  const name = String(req.body?.name || '').trim().replace(/[\\/\u0000-\u001f]/g, '').slice(0, 100);
  const parentId = req.body?.parentId ? String(req.body.parentId) : null;
  if (!name) return res.status(400).json({ error: 'Folder name is required' });
  if (parentId && !store.db.prepare('SELECT id FROM creator_folders WHERE id=? AND owner_id=?').get(parentId, req.user.id)) return res.status(404).json({ error: 'Parent folder not found' });
  const folder = { id: store.id(), ownerId: req.user.id, parentId, name, createdAt: store.now() };
  try {
    store.db.prepare('INSERT INTO creator_folders (id,owner_id,parent_id,name,created_at) VALUES (?,?,?,?,?)').run(folder.id, folder.ownerId, folder.parentId, folder.name, folder.createdAt);
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'A folder with that name already exists here' });
    throw error;
  }
  res.status(201).json({ folder });
});
app.patch('/api/creator/folders/:id', requireUser, (req, res) => {
  const name = String(req.body?.name || '').trim().replace(/[\\/\u0000-\u001f]/g, '').slice(0, 100);
  if (!name) return res.status(400).json({ error: 'Folder name is required' });
  const current = store.db.prepare('SELECT id,parent_id AS parentId FROM creator_folders WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!current) return res.status(404).json({ error: 'Folder not found' });
  try {
    store.db.prepare('UPDATE creator_folders SET name=? WHERE id=? AND owner_id=?').run(name, current.id, req.user.id);
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'A folder with that name already exists here' });
    throw error;
  }
  res.json({ folder: { id: current.id, name, parentId: current.parentId } });
});
app.delete('/api/creator/folders/:id', requireUser, (req, res) => {
  const folder = store.db.prepare('SELECT id FROM creator_folders WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found' });
  const children = store.db.prepare('SELECT 1 AS found FROM creator_folders WHERE parent_id=? LIMIT 1').get(folder.id);
  const files = store.db.prepare('SELECT 1 AS found FROM creator_files WHERE folder_id=? LIMIT 1').get(folder.id);
  if (children || files) return res.status(409).json({ error: 'Move or delete this folder’s contents before deleting it' });
  store.db.prepare('DELETE FROM creator_folders WHERE id=? AND owner_id=?').run(folder.id, req.user.id);
  res.json({ deleted: true });
});
app.get('/api/creator/files', requireUser, (req, res) => {
  const folderId = String(req.query.folderId || '');
  if (folderId && !store.db.prepare('SELECT id FROM creator_folders WHERE id=? AND owner_id=?').get(folderId, req.user.id)) return res.status(404).json({ error: 'Folder not found' });
  const files = folderId
    ? store.db.prepare('SELECT id,folder_id AS folderId,original_name AS name,mime_type AS mimeType,size_bytes AS sizeBytes,share_slug AS shareSlug,created_at AS createdAt FROM creator_files WHERE owner_id=? AND folder_id=? ORDER BY created_at DESC').all(req.user.id, folderId)
    : store.db.prepare('SELECT id,folder_id AS folderId,original_name AS name,mime_type AS mimeType,size_bytes AS sizeBytes,share_slug AS shareSlug,created_at AS createdAt FROM creator_files WHERE owner_id=? AND folder_id IS NULL ORDER BY created_at DESC').all(req.user.id);
  res.json({ files: files.map((file) => ({ ...file, shareUrl: file.shareSlug ? `${PUBLIC_API_URL}/f/${file.shareSlug}` : null })), storage: creatorStorageUsage(req.user.id) });
});
app.post('/api/creator/files', uploadLimiter, requireUser, creatorFileUploadMiddleware, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file to upload' });
  const filePath = req.file.path;
  let storageKey;
  let reservationId;
  try {
    const folderId = req.body?.folderId ? String(req.body.folderId) : null;
    if (folderId && !store.db.prepare('SELECT id FROM creator_folders WHERE id=? AND owner_id=?').get(folderId, req.user.id)) return res.status(404).json({ error: 'Folder not found' });
    const rawName = path.basename(String(req.file.originalname || 'upload').replace(/\\/g, '/'));
    const originalName = rawName.replace(/[\u0000-\u001f]/g, '').slice(0, 255) || 'upload';
    const extension = path.extname(originalName).toLowerCase().replace('.', '').replace(/[^a-z0-9]/g, '').slice(0, 12);
    const id = store.id();
    storageKey = `files/${req.user.id}/${id}${extension ? `.${extension}` : ''}`;
    const reservation = reserveCreatorStorage(req.user.id, req.file.size);
    if (!reservation.allowed) return res.status(413).json({ error: 'Creator storage capacity exceeded', storage: reservation.storage });
    reservationId = reservation.reservationId;
    const contentHash = await fileSha256(filePath);
    await bunny.uploadCreatorFile(storageKey, filePath, req.file.mimetype);
    const createdAt = store.now();
    store.db.exec('BEGIN IMMEDIATE');
    try {
      store.db.prepare('INSERT INTO creator_files (id,owner_id,folder_id,original_name,mime_type,size_bytes,storage_key,content_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, req.user.id, folderId, originalName, String(req.file.mimetype || 'application/octet-stream').slice(0, 150), req.file.size, storageKey, contentHash, createdAt);
      releaseCreatorStorageReservation(reservationId);
      store.db.exec('COMMIT');
      reservationId = null;
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    res.status(201).json({ file: { id, folderId, name: originalName, mimeType: req.file.mimetype || 'application/octet-stream', sizeBytes: req.file.size, shareUrl: null, createdAt } });
  } catch (error) {
    releaseCreatorStorageReservation(reservationId);
    if (storageKey) {
      try { await bunny.deleteCreatorFile(storageKey); } catch (cleanupError) { console.error('[Creator file cleanup] Failed:', cleanupError.message); }
    }
    console.error('[Creator file upload] Failed:', error.message);
    res.status(502).json({ error: 'File could not be stored. Check storage configuration and retry.' });
  } finally {
    bunny.cleanupTempFile(filePath);
  }
});
app.patch('/api/creator/files/:id/move', requireUser, (req, res) => {
  const folderId = req.body?.folderId ? String(req.body.folderId) : null;
  const file = store.db.prepare('SELECT id FROM creator_files WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!file) return res.status(404).json({ error: 'File not found' });
  if (folderId && !store.db.prepare('SELECT id FROM creator_folders WHERE id=? AND owner_id=?').get(folderId, req.user.id)) return res.status(404).json({ error: 'Folder not found' });
  store.db.prepare('UPDATE creator_files SET folder_id=? WHERE id=? AND owner_id=?').run(folderId, file.id, req.user.id);
  res.json({ moved: true, folderId });
});
app.post('/api/creator/files/:id/share', requireUser, (req, res) => {
  const file = store.db.prepare('SELECT id,share_slug AS shareSlug FROM creator_files WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!file) return res.status(404).json({ error: 'File not found' });
  const slug = file.shareSlug || crypto.randomBytes(18).toString('base64url');
  store.db.prepare('UPDATE creator_files SET share_slug=? WHERE id=? AND owner_id=?').run(slug, file.id, req.user.id);
  res.json({ shareUrl: `${PUBLIC_API_URL}/f/${slug}` });
});
app.delete('/api/creator/files/:id/share', requireUser, (req, res) => {
  const result = store.db.prepare('UPDATE creator_files SET share_slug=NULL WHERE id=? AND owner_id=? AND share_slug IS NOT NULL').run(req.params.id, req.user.id);
  if (!result.changes) return res.status(404).json({ error: 'File or active share link not found' });
  res.json({ revoked: true });
});
app.delete('/api/creator/files/:id', requireUser, async (req, res) => {
  const file = store.db.prepare('SELECT id,storage_key AS storageKey FROM creator_files WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!file) return res.status(404).json({ error: 'File not found' });
  try {
    await bunny.deleteCreatorFile(file.storageKey);
    store.db.prepare('DELETE FROM creator_files WHERE id=? AND owner_id=?').run(file.id, req.user.id);
    res.json({ deleted: true });
  } catch (error) {
    console.error('[Creator file delete] Failed:', error.message);
    res.status(502).json({ error: 'File could not be removed from storage. Retry later.' });
  }
});
app.get('/f/:slug', downloadLimiter, async (req, res) => {
  const file = store.db.prepare('SELECT storage_key AS storageKey,original_name AS name,mime_type AS mimeType,size_bytes AS sizeBytes FROM creator_files WHERE share_slug=?').get(req.params.slug);
  if (!file) return res.status(404).send('This share link is unavailable.');
  const safeMime = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/xml|application\/javascript)/i.test(file.mimeType)
    ? 'application/octet-stream'
    : file.mimeType;
  const fallbackName = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 180) || 'download';
  res.setHeader('Content-Type', safeMime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('Content-Length', String(file.sizeBytes));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (bunny.isLocalStorage()) {
      const localFile = bunny.getCreatorFilePath(file.storageKey);
      if (!localFile || !fs.existsSync(localFile)) return res.status(404).end();
      return fs.createReadStream(localFile).on('error', (error) => {
        console.error('[Creator file share] Local stream failed:', error.message);
        if (!res.headersSent) res.status(503).end(); else res.destroy(error);
      }).pipe(res);
    }
    const upstream = await axios.get(bunny.getCreatorFileUrl(file.storageKey), {
      responseType: 'stream', timeout: 30000,
      headers: req.headers.range ? { Range: req.headers.range } : {},
      validateStatus: (status) => status >= 200 && status < 500,
    });
    if (upstream.status !== 200 && upstream.status !== 206) {
      upstream.data.destroy();
      return res.status(upstream.status === 404 ? 404 : 503).end();
    }
    if (upstream.status === 206) res.status(206);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    res.setHeader('Accept-Ranges', 'bytes');
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    upstream.data.on('error', (error) => {
      console.error('[Creator file share] CDN stream failed:', error.message);
      if (!res.headersSent) res.status(503).end(); else res.destroy(error);
    });
    upstream.data.pipe(res);
  } catch (error) {
    console.error('[Creator file share] Failed:', error.message);
    if (!res.headersSent) res.status(503).send('File delivery is temporarily unavailable.'); else res.destroy(error);
  }
});
const supportMessagesFor = (ticketId) => store.db.prepare('SELECT id,author_type AS authorType,message,created_at AS createdAt FROM support_messages WHERE ticket_id=? ORDER BY created_at ASC,id ASC').all(ticketId);
const withSupportMessages = (ticket) => ({ ...ticket, messages: supportMessagesFor(ticket.id) });
app.get('/api/creator/tickets', requireUser, (req, res) => {
  const tickets = store.db.prepare('SELECT id,subject,message,status,admin_note AS adminNote,created_at AS createdAt,updated_at AS updatedAt FROM support_tickets WHERE user_id=? ORDER BY created_at DESC').all(req.user.id).map(withSupportMessages);
  res.json({ tickets });
});
app.post('/api/creator/tickets', requireUser, (req, res) => {
  const subject = sanitizeInput(req.body?.subject);
  const message = sanitizeInput(req.body?.message);
  if (!subject || !message) return res.status(400).json({ error: 'Subject and message are required' });
  const ticket = { id: store.id(), userId: req.user.id, subject, message, createdAt: store.now() };
  store.db.prepare('INSERT INTO support_tickets (id,user_id,subject,message,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(ticket.id, ticket.userId, ticket.subject, ticket.message, ticket.createdAt, ticket.createdAt);
  store.db.prepare('INSERT INTO support_messages (id,ticket_id,author_type,author_user_id,message,created_at) VALUES (?,?,?,?,?,?)').run(store.id(), ticket.id, 'creator', ticket.userId, ticket.message, ticket.createdAt);
  res.status(201).json({ ticket: { ...ticket, status: 'open', adminNote: null, updatedAt: ticket.createdAt, messages: [{ authorType: 'creator', message: ticket.message, createdAt: ticket.createdAt }] } });
});
app.post('/api/creator/tickets/:id/messages', requireUser, (req, res) => {
  const message = sanitizeInput(req.body?.message);
  if (!message) return res.status(400).json({ error: 'Reply message is required' });
  if (message.length > 5000) return res.status(400).json({ error: 'Reply must be 5,000 characters or fewer' });
  const ticket = store.db.prepare('SELECT id,status FROM support_tickets WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!ticket) return res.status(404).json({ error: 'Support ticket not found' });
  if (ticket.status === 'closed') return res.status(409).json({ error: 'This support ticket is closed' });
  // Telegram/mobile clients may retry a timed-out request. Treat an identical
  // creator message received within 30 seconds as the same submission.
  const recentDuplicate = store.db.prepare(`
    SELECT id,created_at AS createdAt FROM support_messages
    WHERE ticket_id=? AND author_type='creator' AND message=?
      AND created_at >= datetime('now','-30 seconds')
    ORDER BY created_at DESC,id DESC LIMIT 1
  `).get(ticket.id, message);
  if (recentDuplicate) {
    return res.status(200).json({ message: { id: recentDuplicate.id, authorType: 'creator', message, createdAt: recentDuplicate.createdAt } });
  }
  const createdAt = store.now();
  const messageId = store.id();
  store.db.prepare('INSERT INTO support_messages (id,ticket_id,author_type,author_user_id,message,created_at) VALUES (?,?,?,?,?,?)').run(messageId, ticket.id, 'creator', req.user.id, message, createdAt);
  store.db.prepare("UPDATE support_tickets SET status='open',updated_at=? WHERE id=?").run(createdAt, ticket.id);
  res.status(201).json({ message: { id: messageId, authorType: 'creator', message, createdAt } });
});
app.get('/api/creator/rewards', requireUser, (req, res) => {
  const eligibleViews = Number(store.db.prepare('SELECT COUNT(*) AS total FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1').get(req.user.id).total);
  const claims = new Map(store.db.prepare('SELECT milestone_id AS milestoneId,status FROM reward_claims WHERE creator_id=?').all(req.user.id).map((claim) => [claim.milestoneId, claim.status]));
  const milestones = store.db.prepare('SELECT id,title,description,threshold_views AS thresholdViews,reward_note AS rewardNote FROM reward_milestones WHERE active=1 ORDER BY threshold_views').all();
  res.json({ eligibleViews, milestones: milestones.map((milestone) => ({ ...milestone, claimStatus: claims.get(milestone.id) || null, eligible: eligibleViews >= milestone.thresholdViews })) });
});
app.post('/api/creator/rewards/:id/claim', requireUser, (req, res) => {
  const milestone = store.db.prepare('SELECT id,threshold_views AS thresholdViews FROM reward_milestones WHERE id=? AND active=1').get(req.params.id);
  if (!milestone) return res.status(404).json({ error: 'Active reward milestone not found' });
  const eligibleViews = Number(store.db.prepare('SELECT COUNT(*) AS total FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1').get(req.user.id).total);
  if (eligibleViews < milestone.thresholdViews) return res.status(403).json({ error: 'This milestone has not been reached yet' });
  const now = store.now();
  try {
    const claim = { id: store.id(), milestoneId: milestone.id, creatorId: req.user.id, createdAt: now };
    store.db.prepare("INSERT INTO reward_claims (id,milestone_id,creator_id,status,created_at,updated_at) VALUES (?,?,?,'claimed',?,?)").run(claim.id, claim.milestoneId, claim.creatorId, now, now);
    return res.status(201).json({ claim: { id: claim.id, milestoneId: claim.milestoneId, status: 'claimed', createdAt: now } });
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'This milestone has already been claimed' });
    throw error;
  }
});
app.get('/api/events', (req, res) => res.json({ events: store.db.prepare("SELECT id,title,description,starts_at AS startsAt,ends_at AS endsAt,reward_note AS rewardNote FROM platform_events WHERE active=1 ORDER BY starts_at ASC,created_at DESC").all() }));
app.post('/api/contact', apiLimiter, (req, res) => {
  const name = sanitizeInput(req.body?.name);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = sanitizeInput(req.body?.subject);
  const message = sanitizeInput(req.body?.message);
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || !subject || !message) return res.status(400).json({ error: 'Name, valid email, subject, and message are required' });
  const timestamp = store.now();
  store.db.prepare('INSERT INTO contact_messages (id,name,email,subject,message,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(store.id(), name, email, subject, message, timestamp, timestamp);
  res.status(201).json({ received: true });
});
app.post('/api/dmca-reports', apiLimiter, (req, res) => {
  const name = sanitizeInput(req.body?.name);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const reason = sanitizeInput(req.body?.reason);
  const videoUrl = sanitizeInput(req.body?.videoUrl);
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || !reason) return res.status(400).json({ error: 'Name, valid email, and report reason are required' });
  const timestamp = store.now();
  store.db.prepare('INSERT INTO dmca_reports (id,reporter_name,reporter_email,video_url,reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(store.id(), name, email, videoUrl || null, reason, timestamp, timestamp);
  res.status(201).json({ received: true });
});

app.get('/api/plans', (req, res) => {
  res.json({ plans: store.db.prepare('SELECT id,name,price_minor,currency,duration_days,video_ads_removed,all_ads_removed,recurring FROM subscription_plans WHERE active = 1 ORDER BY price_minor').all() });
});

app.get('/api/feed', (req, res) => {
  const requestedLimit = Number(req.query.limit || 20);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : 20;
  const videos = store.db.prepare(`SELECT v.id,v.title,v.embed_url AS embedUrl,v.watch_url AS watchUrl,MIN(l.slug) AS slug,v.created_at AS createdAt FROM videos v LEFT JOIN creator_links l ON l.video_id=v.id WHERE v.status <> 'deleted' AND v.playback_status = 'ready' GROUP BY v.id ORDER BY v.created_at DESC LIMIT ${limit}`).all();
  res.json({ videos });
});

function razorpayConfigured() {
  return process.env.PAYMENT_PROVIDER === 'razorpay' && process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET;
}

function razorpayAuth() {
  return { username: process.env.RAZORPAY_KEY_ID, password: process.env.RAZORPAY_KEY_SECRET };
}

function signatureMatches(payload, signature, secret) {
  if (!payload || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return expected.length === String(signature).length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

function activateSubscription(subscriptionId, paymentId, rawEvent) {
  const subscription = store.db.prepare(`SELECT s.*, p.duration_days, p.recurring FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE s.id = ?`).get(subscriptionId);
  if (!subscription) throw new Error('Subscription not found');
  // A client retry or a repeated provider notification must not grant the same payment twice.
  const previousPayment = paymentId
    ? store.db.prepare('SELECT status FROM payments WHERE provider_payment_id=? AND subscription_id=?').get(String(paymentId), subscriptionId)
    : null;
  if (subscription.status === 'active' && previousPayment?.status === 'paid') {
    return store.db.prepare(`SELECT s.id,s.plan_id,s.status,s.started_at AS startedAt,s.expires_at AS expiresAt,s.renews_at AS renewsAt,p.video_ads_removed AS videoAdsRemoved,p.all_ads_removed AS allAdsRemoved FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=?`).get(subscriptionId);
  }
  const startedAt = subscription.started_at || store.now();
  const currentExpiry = subscription.expires_at ? Date.parse(subscription.expires_at) : 0;
  const baseTime = Math.max(Date.now(), Number.isFinite(currentExpiry) ? currentExpiry : 0);
  const expiresAt = new Date(baseTime + subscription.duration_days * 86400000).toISOString();
  store.db.exec('BEGIN');
  try {
    store.db.prepare('UPDATE subscriptions SET status = ?, started_at = COALESCE(started_at, ?), expires_at = ?, renews_at = ? WHERE id = ?').run('active', startedAt, expiresAt, subscription.recurring ? expiresAt : null, subscriptionId);
    if (paymentId) {
      store.db.prepare(`UPDATE payments SET status = 'paid', subscription_id = COALESCE(subscription_id, ?), raw_event = ?, updated_at = ? WHERE provider_payment_id = ?`).run(subscriptionId, rawEvent || null, store.now(), paymentId);
    }
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  return store.db.prepare(`SELECT s.id,s.plan_id,s.status,s.started_at AS startedAt,s.expires_at AS expiresAt,s.renews_at AS renewsAt,p.video_ads_removed AS videoAdsRemoved,p.all_ads_removed AS allAdsRemoved FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=?`).get(subscriptionId);
}

function upsertProviderPayment(subscriptionId, paymentId, entity, status, rawEvent) {
  if (!subscriptionId || !paymentId) return;
  const subscription = store.db.prepare('SELECT s.user_id,p.price_minor,p.currency FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=?').get(subscriptionId);
  if (!subscription) return;
  const existing = store.db.prepare('SELECT id FROM payments WHERE provider_payment_id=?').get(String(paymentId));
  const amount = Number(entity?.amount || subscription.price_minor);
  const currency = String(entity?.currency || subscription.currency || 'INR');
  const timestamp = store.now();
  if (existing) {
    store.db.prepare('UPDATE payments SET subscription_id=COALESCE(subscription_id,?),status=?,amount_minor=?,currency=?,raw_event=?,updated_at=? WHERE id=?').run(subscriptionId, status, amount, currency, rawEvent || null, timestamp, existing.id);
    return;
  }
  store.db.prepare('INSERT INTO payments (id,user_id,subscription_id,provider,provider_payment_id,amount_minor,currency,status,raw_event,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(store.id(), subscription.user_id, subscriptionId, 'razorpay', String(paymentId), amount, currency, status, rawEvent || null, timestamp, timestamp);
}

app.get('/api/me/subscription', requireUser, (req, res) => {
  store.db.prepare("UPDATE subscriptions SET status='expired' WHERE user_id=? AND status='active' AND expires_at IS NOT NULL AND expires_at <= ?").run(req.user.id, store.now());
  const subscription = store.db.prepare(`SELECT s.id,s.plan_id,s.status,s.started_at AS startedAt,s.expires_at AS expiresAt,s.renews_at AS renewsAt,s.cancelled_at AS cancelledAt,p.name,p.video_ads_removed AS videoAdsRemoved,p.all_ads_removed AS allAdsRemoved,p.recurring FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.user_id=? AND s.status IN ('pending','active','cancelled') ORDER BY s.created_at DESC LIMIT 1`).get(req.user.id);
  res.json({ subscription: subscription || null });
});

app.post('/api/subscriptions/:id/cancel', requireUser, async (req, res) => {
  const subscription = store.db.prepare('SELECT * FROM subscriptions WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!subscription) return res.status(404).json({ error: 'Subscription not found' });
  if (!['pending', 'active'].includes(subscription.status)) return res.status(409).json({ error: `Subscription is already ${subscription.status}` });
  try {
    if (subscription.provider_subscription_id && razorpayConfigured()) {
      await axios.post(`https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscription.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: 1 }, { auth: razorpayAuth() });
    }
    const cancelledAt = store.now();
    store.db.prepare("UPDATE subscriptions SET status='cancelled',cancelled_at=?,renews_at=NULL WHERE id=? AND user_id=?").run(cancelledAt, subscription.id, req.user.id);
    res.json({ subscription: store.db.prepare(`SELECT s.id,s.plan_id,s.status,s.started_at AS startedAt,s.expires_at AS expiresAt,s.renews_at AS renewsAt,s.cancelled_at AS cancelledAt,p.name,p.video_ads_removed AS videoAdsRemoved,p.all_ads_removed AS allAdsRemoved,p.recurring FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.id=?`).get(subscription.id) });
  } catch (error) {
    console.error('Subscription cancellation failed:', error.response?.data || error.message);
    res.status(502).json({ error: 'Unable to cancel subscription with payment provider' });
  }
});

app.get('/api/creator/videos', requireUser, (req, res) => {
  const videos = store.db.prepare(`
    SELECT v.id, v.title, v.status, v.playback_status AS playbackStatus, v.playback_error AS playbackError, v.file_size AS fileSize, v.watch_url AS watchUrl, v.embed_url AS embedUrl, v.created_at AS createdAt,
      v.processing_status AS processingStatus, v.copyright_status AS copyrightStatus, v.approval_status AS approvalStatus,
      v.visibility, v.processing_stage AS processingStage, v.processing_attempts AS processingAttempts,
      v.cdn_verified_at AS cdnVerifiedAt, v.approved_at AS approvedAt, v.rejected_at AS rejectedAt, v.rejection_reason AS rejectionReason,
      (SELECT MIN(l.slug) FROM creator_links l WHERE l.video_id = v.id AND l.creator_id = v.owner_id) AS linkSlug,
      COALESCE((SELECT COUNT(*) FROM view_sessions s JOIN creator_links l ON l.id = s.link_id WHERE l.video_id = v.id AND l.creator_id = v.owner_id AND s.counted = 1), 0) AS eligibleViews
      ,COALESCE((SELECT SUM(e.amount_micros) FROM earnings e JOIN creator_links l2 ON l2.id = e.link_id WHERE l2.video_id = v.id AND l2.creator_id = v.owner_id), 0) AS earningsMicros
    FROM videos v WHERE v.owner_id = ? ORDER BY v.created_at DESC
  `).all(req.user.id);
  res.json({ videos: videos.map((video) => ({ ...video, link: video.linkSlug ? `${DOMAIN_URL}/l/${video.linkSlug}` : null })) });
});

app.delete('/api/creator/videos/:id', requireUser, (req, res) => {
  const video = store.db.prepare('SELECT id FROM videos WHERE id = ? AND owner_id = ?').get(req.params.id, req.user.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  store.db.prepare('DELETE FROM videos WHERE id = ? AND owner_id = ?').run(req.params.id, req.user.id);
  res.json({ deleted: true });
});

app.post('/api/creator/videos/:id/link', requireUser, (req, res) => {
  const video = store.db.prepare('SELECT id FROM videos WHERE id = ? AND owner_id = ?').get(req.params.id, req.user.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const link = store.createLink(video.id, req.user.id);
  res.status(201).json({ link: { ...link, url: `${DOMAIN_URL}/l/${link.slug}` } });
});

// Let the NightBox-to-NightBox bot create a new earning link for an existing
// NightBox video without copying the media. The source link must be a public
// NightBox /l/ or /watch/ link, and the destination creator must authenticate with a
// valid creator API key.
app.post('/api/creator/import-link', (req, res) => {
  const owner = uploadOwner(req);
  if (!owner) return res.status(401).json({ error: 'Creator authentication or a linked Telegram creator account is required' });

  const rawUrl = String(req.body?.url || '').trim();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return res.status(400).json({ error: 'Enter a valid NightBox link' });
  }

  const allowedHosts = new Set(['nightbox.in', 'www.nightbox.in', 'api.nightbox.in']);
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    return res.status(400).json({ error: 'Only NightBox links can be imported' });
  }
  const linkMatch = parsed.pathname.match(/^\/l\/([^/]+)$/);
  const watchMatch = parsed.pathname.match(/^\/watch\/([a-f0-9-]+)$/i);
  if (!linkMatch && !watchMatch) return res.status(400).json({ error: 'Use a NightBox /l/ or /watch/ link' });

  const source = linkMatch
    ? store.db.prepare(`
        SELECT v.id, v.status, v.title, v.embed_url AS embedUrl, v.watch_url AS watchUrl
        FROM creator_links l JOIN videos v ON v.id = l.video_id
        WHERE l.slug = ? AND v.status <> 'deleted'
      `).get(linkMatch[1])
    : store.db.prepare(`
        SELECT id, status, title, embed_url AS embedUrl, watch_url AS watchUrl
        FROM videos WHERE id = ? AND status <> 'deleted'
      `).get(watchMatch[1]);
  if (!source) return res.status(404).json({ error: 'NightBox link not found' });

  // Reuse the existing video/media row, but keep a canonical earning link
  // for the authenticated creator. A global link belongs to its original
  // owner, so using it here would hide qualified views from the importing
  // creator's dashboard and ledger.
  const link = store.createLink(source.id, owner.id);
  if (!link) return res.status(409).json({ error: 'This video does not have a reusable NightBox link yet' });
  const sourceState = finalizeVideoVisibility(source.id);
  const playable = playbackReady(sourceState);
  res.status(201).json({
    link: playable ? `${DOMAIN_URL}/l/${link.slug}` : null,
    slug: link.slug,
    videoId: source.id,
    title: source.title,
    watchUrl: source.watchUrl,
    embedUrl: source.embedUrl,
    playable,
    processingStatus: sourceState?.processing_status || 'processing',
    approvalStatus: sourceState?.approval_status || 'pending',
    shared: true,
    message: 'NightBox link imported successfully. Media reused; creator view tracking is linked to this account.',
  });
});

app.get('/api/links/:slug', (req, res) => {
  const link = store.db.prepare(`SELECT l.id, l.slug, v.id AS videoId, v.title, v.embed_url AS embedUrl, v.watch_url AS watchUrl FROM creator_links l JOIN videos v ON v.id = l.video_id WHERE l.slug = ?`).get(req.params.slug);
  if (!link) return res.status(404).json({ error: 'Link not found' });
  res.json({ link });
});

function canManageVideo(req, video) {
  const user = bearerUser(req) || apiKeyUser(req) || telegramBotUser(req);
  return Boolean(user && (user.role === 'admin' || user.id === video.ownerId));
}

function publicVideoState(video) {
  if (!video) return 'missing';
  if (video.processing_status === 'failed') return 'failed';
  if (video.approval_status === 'rejected' || video.copyright_status === 'rejected') return 'rejected';
  if (video.processing_status !== 'completed') return 'processing';
  if ((REQUIRE_ADMIN_APPROVAL && video.approval_status !== 'approved') || video.visibility !== 'visible') return 'awaiting_approval';
  return 'ready';
}

app.get('/api/videos/:id/status', (req, res) => {
  let video = videoLifecycle(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  if (!canManageVideo(req, video)) return res.status(401).json({ error: 'Authentication required' });
  video = finalizeVideoVisibility(video.id);
  const playable = playbackReady(video);
  // A successful authenticated status poll is an acknowledgement from the
  // owning bot/dashboard. Reconcile the durable notification queue here so a
  // completed or failed job cannot remain indefinitely in "undelivered" state
  // when the client uses status polling instead of push notifications.
  if (['ready', 'failed', 'rejected'].includes(publicVideoState(video))) {
    store.db.prepare(`UPDATE video_notifications SET delivered_at=?
      WHERE video_id=? AND owner_id=? AND delivered_at IS NULL`).run(store.now(), video.id, video.ownerId);
  }
  res.json({
    videoId: video.id,
    state: publicVideoState(video),
    playable,
    watchUrl: playable ? bunny.getWatchUrl(video.id) : null,
    processing: video.processing_status !== 'completed',
    stage: publicProcessingStage(video.processing_stage),
    progress: Number(video.processingProgress || 0),
    message: video.processing_status === 'failed' ? 'We could not prepare this video.' : null,
    video,
  });
});

app.get('/api/creator/video-notifications', (req, res) => {
  const owner = uploadOwner(req);
  if (!owner) return res.status(401).json({ error: 'Valid creator bot key is required' });
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const notifications = store.db.prepare(`SELECT id,video_id AS videoId,notification_type AS type,payload_json AS payload,created_at AS createdAt
    FROM video_notifications WHERE owner_id=? AND delivered_at IS NULL ORDER BY created_at ASC LIMIT ?`).all(owner.id, limit).map((row) => ({ ...row, payload: JSON.parse(row.payload || '{}') }));
  res.json({ notifications });
});

app.post('/api/creator/video-notifications/:id/ack', (req, res) => {
  const owner = uploadOwner(req);
  if (!owner) return res.status(401).json({ error: 'Valid creator bot key is required' });
  const result = store.db.prepare('UPDATE video_notifications SET delivered_at=? WHERE id=? AND owner_id=? AND delivered_at IS NULL').run(store.now(), req.params.id, owner.id);
  if (!result.changes) return res.status(404).json({ error: 'Notification not found' });
  res.json({ delivered: true });
});

app.post('/api/videos/:id/playback-token', async (req, res) => {
  let video = videoLifecycle(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  // A previous cleanup could mark a DB row deleted after the local copy was
  // removed even though the DirectAdmin MP4 migration had already succeeded.
  // Reconcile that state on the first playback request instead of making the
  // creator re-upload a video that still exists in the configured storage.
  if (video.status === 'deleted' && bunny.isDirectAdminStorage()) {
    try {
      await bunny.getVideo(video.id);
      store.db.prepare("UPDATE videos SET status='active',playback_status='processing',playback_error=NULL,processing_status='queued',processing_stage='queued',processing_progress=0,processing_error=NULL,processing_attempts=0,hls_url=NULL,visibility=CASE WHEN approval_status='approved' THEN 'hidden' ELSE visibility END WHERE id=?").run(video.id);
      store.db.prepare("INSERT OR REPLACE INTO video_jobs (video_id,job_type,status,attempts,last_error,next_attempt_at,locked_at,updated_at) VALUES (?, 'hls', 'queued', 0, NULL, NULL, NULL, ?)").run(video.id, store.now());
      video = videoLifecycle(video.id);
    } catch (error) {
      console.warn(`[Playback] Deleted video ${video.id} has no recoverable DirectAdmin source: ${String(error.message || error).slice(0, 300)}`);
    }
  }
  if (!video || video.status === 'deleted') return res.status(404).json({ error: 'Video not found' });
  // A failed HLS job must not block playback when the original MP4 still
  // exists. Repair/requeue the HLS job and let the existing MP4 fallback play
  // immediately. Previously this 409 short-circuit was reached before the
  // fallback response, which caused older apps to show "Repairing" and then X.
  if (video.processing_status === 'failed') {
    const repairedPlayback = ensureHlsForLegacyVideo(video.id, store.getVideoPlayback(video.id));
    video = videoLifecycle(video.id);
    const localSource = bunny.isLocalStorage() ? bunny.getLocalPath(video.id) : null;
    const sourceAvailable = Boolean((localSource && fs.existsSync(localSource)) || bunny.isDirectAdminStorage());
    if (video.processing_status === 'failed' && !sourceAvailable) {
      return res.status(409).json({ error: video.processingError || video.playbackError || 'Video processing failed', code: 'VIDEO_PROCESSING_FAILED', state: 'failed' });
    }
    if (sourceAvailable && video.processing_status === 'failed') {
      store.db.prepare("UPDATE videos SET processing_status='queued',processing_stage='queued',processing_error=NULL,playback_status=CASE WHEN playback_status='failed' THEN 'processing' ELSE playback_status END WHERE id=?").run(video.id);
      video = videoLifecycle(video.id);
    }
  }
  if (video.approval_status === 'rejected' || video.copyright_status === 'rejected') return res.status(403).json({ error: video.rejection_reason || 'Video was rejected', code: 'VIDEO_REJECTED', state: 'rejected' });
  // Auto-publish mode must also finalize the legacy copyright/visibility gates.
  // Without this refresh, old completed videos remain hidden forever even
  // though HLS and CDN verification have already succeeded.
  video = finalizeVideoVisibility(video.id);
  if (await viewerIsBlocked(req)) return res.status(403).json({ error: 'Viewer did not pass traffic quality checks', code: 'VIEWER_BLOCKED' });
  // Bunny token authentication is optional for the current production Pull
  // Zone. When it is enabled, the manifest proxy signs every CDN URL. When it
  // is disabled, the same authorized backend session still gates playback and
  // the proxy returns normal CDN URLs so existing videos remain playable.

  const requestedSlug = String(req.body?.linkSlug || '').trim();
  // Direct /watch/:videoId links are the stable links sent by the Telegram
  // bots. Older uploads (and some imported videos) may not have had a
  // creator_links row when they were published. Playback must still create a
  // trackable owner link; otherwise the video plays successfully but no view
  // session can ever be attributed to the creator.
  let link = requestedSlug
    ? store.db.prepare('SELECT id,slug FROM creator_links WHERE slug=? AND video_id=?').get(requestedSlug, video.id)
    : store.db.prepare('SELECT id,slug FROM creator_links WHERE video_id=? ORDER BY canonical DESC,created_at ASC LIMIT 1').get(video.id);
  if (!link && video.ownerId) {
    link = store.createLink(video.id, video.ownerId);
  }
  let sessionId = null;
  let viewToken = null;
  if (link) {
    const ip = requestIp(req);
    const userAgent = req.headers['user-agent'] || '';
    const viewerHash = store.hash(`${ip}|${userAgent}|${process.env.VIEW_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
    const ipHash = store.hash(`${ip}|${process.env.IP_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
    const viewer = bearerUser(req);
    viewToken = crypto.randomBytes(32).toString('base64url');
    sessionId = store.id();
    store.db.prepare('INSERT INTO view_sessions (id,link_id,viewer_user_id,viewer_hash,ip_hash,view_token_hash,country,started_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(sessionId, link.id, viewer?.id || null, viewerHash, ipHash, store.hash(`${viewToken}|${process.env.VIEW_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`), viewerCountry(req), store.now());
  }
  const expiresAt = Math.floor(Date.now() / 1000) + PLAYBACK_TOKEN_TTL_SECONDS;
  const token = encodePlaybackToken(video.id, sessionId, expiresAt);
  const downloadUrl = `${PUBLIC_API_URL}/download/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`;
  if (video.processing_status !== 'completed') {
    // Always use the authorized range proxy while HLS is being prepared.
    // This keeps MP4 fallback working even when Bunny URL-token settings are
    // being changed, and prevents the client from downloading the full file.
    const mediaUrl = `${PUBLIC_API_URL}/api/playback-media/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`;
    // Return 200 with the authorized MP4 fallback as well as processing=true.
    // Older app builds only inspect successful (200) prefetch responses.
    return res.json({
      mediaUrl,
      downloadUrl,
      mediaType: 'progressive',
      processing: true,
      processingStage: publicProcessingStage(video.processing_stage),
      processingProgress: Number(video.processingProgress || 0),
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      expiresAtEpoch: expiresAt,
      sessionId,
      viewToken,
      minWatchSeconds: store.db.prepare('SELECT minimum_watch_seconds AS seconds FROM view_rules WHERE id=1').get().seconds,
    });
  }
  // Auto-publish mode must keep the same watch link playable while the final
  // HLS/CDN visibility flags are being reconciled. The source MP4 is already
  // in storage at this point, so use the authorized range proxy as a
  // temporary fallback instead of returning 403 and making the app wait.
  if (!playbackReady(video)) {
    if (REQUIRE_ADMIN_APPROVAL) {
      return res.status(403).json({ error: 'Video is awaiting admin approval', code: 'VIDEO_AWAITING_APPROVAL', state: publicVideoState(video) });
    }
    const mediaUrl = `${PUBLIC_API_URL}/api/playback-media/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`;
    return res.json({
      mediaUrl,
      downloadUrl,
      mediaType: 'progressive',
      processing: true,
      processingStage: publicProcessingStage(video.processing_stage),
      processingProgress: Number(video.processingProgress || 0),
      fallbackReason: 'hls_not_ready',
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      expiresAtEpoch: expiresAt,
      sessionId,
      viewToken,
      minWatchSeconds: store.db.prepare('SELECT minimum_watch_seconds AS seconds FROM view_rules WHERE id=1').get().seconds,
    });
  }
  // Older DirectAdmin-migrated records can have a cached manifest whose first
  // segment was not copied successfully. Detect that before returning HLS so
  // old links immediately use the authorized MP4 fallback while the HLS tree
  // is rebuilt in the background.
  if (bunny.isDirectAdminStorage()) {
    try {
      await bunny.verifyHls(video.id);
    } catch (error) {
      const message = `HLS asset repair queued: ${String(error.message || error).slice(0, 500)}`;
      // Do not downgrade an already-published video because a CDN edge
      // briefly returned 404/502. The source MP4 remains playable through the
      // authorized range proxy while the worker repairs HLS in the background.
      // A completed job is explicitly requeued so the repair is durable.
      store.db.prepare("UPDATE videos SET playback_error=? WHERE id=? AND status <> 'deleted'").run(message, video.id);
      store.db.prepare("INSERT OR REPLACE INTO video_jobs (video_id,job_type,status,attempts,last_error,next_attempt_at,locked_at,updated_at) VALUES (?, 'hls', 'queued', 0, ?, NULL, NULL, ?)").run(video.id, message, store.now());
      return res.json({
        mediaUrl: `${PUBLIC_API_URL}/api/playback-media/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`,
        downloadUrl,
        mediaType: 'progressive',
        processing: true,
        processingStage: 'Repairing video quality',
        processingProgress: 0,
        fallbackReason: 'hls_segment_unavailable',
        expiresAt: new Date(expiresAt * 1000).toISOString(),
        expiresAtEpoch: expiresAt,
        sessionId,
        viewToken,
        minWatchSeconds: store.db.prepare('SELECT minimum_watch_seconds AS seconds FROM view_rules WHERE id=1').get().seconds,
      });
    }
  }
  // Return the authorized MP4 range proxy together with HLS.  HLS is the
  // preferred path, but the client must be able to continue playback when a
  // manifest/segment temporarily fails or a CDN edge is still converging.
  // The proxy keeps the same playback token and forwards Range requests, so
  // this does not expose an unsigned storage URL or download the whole file.
  const mediaUrl = `${PUBLIC_API_URL}/api/playback-media/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`;
  res.json({ manifestUrl: `${PUBLIC_API_URL}/api/playback-manifest/${encodeURIComponent(video.id)}?token=${encodeURIComponent(token)}`, mediaUrl, downloadUrl, mediaType: 'hls', expiresAt: new Date(expiresAt * 1000).toISOString(), expiresAtEpoch: expiresAt, sessionId, viewToken, minWatchSeconds: store.db.prepare('SELECT minimum_watch_seconds AS seconds FROM view_rules WHERE id=1').get().seconds });
});

// Authorized progressive fallback while HLS is still processing. Range
// forwarding lets ExoPlayer seek without downloading the complete MP4.
app.get('/api/playback-media/:id', async (req, res) => {
  const decoded = decodePlaybackToken(String(req.query.token || ''));
  if (!decoded || decoded.videoId !== req.params.id) return res.status(401).send('Invalid or expired playback token');
  const video = videoLifecycle(req.params.id);
  if (!video || video.status === 'deleted' || video.approval_status === 'rejected' || video.copyright_status === 'rejected') return res.status(403).send('Playback is not available');
  // Local-storage deployments must serve the original MP4 locally while an
  // HLS repair is queued. The old path tried Bunny first, which returns 404
  // for local-only records and made the fallback unusable.
  const localSource = bunny.isLocalStorage() ? bunny.getLocalPath(req.params.id) : null;
  if (localSource && fs.existsSync(localSource)) {
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(localSource, { acceptRanges: true, cacheControl: false });
  }
  try {
    const sourceUrl = bunny.hasSourceTokenAuth()
      ? bunny.getSignedDirectPlayUrl(req.params.id, decoded.exp)
      : bunny.getDirectPlayUrl(req.params.id);
    const upstream = await axios.get(sourceUrl, {
      responseType: 'stream', timeout: 30000,
      headers: req.headers.range ? { Range: req.headers.range } : {},
      validateStatus: (status) => status >= 200 && status < 500,
    });
    if (upstream.status >= 400) {
      upstream.data.destroy();
      const legacyPath = bunny.getLegacyLocalPath?.(req.params.id);
      if (bunny.isDirectAdminStorage() && legacyPath && fs.existsSync(legacyPath)) {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'bytes');
        return res.sendFile(legacyPath, { acceptRanges: true, cacheControl: false });
      }
      return res.status(upstream.status).end();
    }
    res.status(upstream.status);
    for (const header of ['content-length', 'content-range', 'accept-ranges', 'content-type']) {
      if (upstream.headers[header]) res.setHeader(header, upstream.headers[header]);
    }
    res.setHeader('Cache-Control', 'private, no-store');
    upstream.data.on('error', (error) => { if (!res.headersSent) res.status(502); res.destroy(error); });
    req.on('close', () => { if (!res.writableEnded) upstream.data.destroy(); });
    upstream.data.pipe(res);
  } catch (error) {
    const legacyPath = bunny.getLegacyLocalPath?.(req.params.id);
    if (bunny.isDirectAdminStorage() && legacyPath && fs.existsSync(legacyPath)) {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      return res.sendFile(legacyPath, { acceptRanges: true, cacheControl: false });
    }
    console.error('[Playback media] Failed:', error.message);
    if (!res.headersSent) res.status(502).send('Playback media unavailable');
  }
});

app.get('/api/playback-manifest/:id', async (req, res) => {
  const decoded = decodePlaybackToken(String(req.query.token || ''));
  if (!decoded || decoded.videoId !== req.params.id) return res.status(401).send('Invalid or expired playback token');
  const video = finalizeVideoVisibility(req.params.id);
  if (!playbackReady(video)) return res.status(403).send('Playback is not available');
  try {
    // Bunny rejects an unsigned manifest when Pull Zone token authentication
    // is enabled. Fetch through the same signed directory URL that will be
    // used for the playlist's segment requests.
    const sourceUrl = bunny.hasTokenAuth()
      ? bunny.getSignedHlsUrl(req.params.id, decoded.exp)
      : bunny.getHlsUrl(req.params.id);
    const response = await axios.get(sourceUrl, { timeout: 15000, responseType: 'text' });
    const expiresAt = decoded.exp;
    const playlist = String(response.data || '').split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      const absolute = new URL(trimmed, sourceUrl).toString();
      return bunny.hasTokenAuth() ? bunny.getSignedCdnUrl(absolute, expiresAt) : absolute;
    }).join('\n');
    res.status(200).type('application/vnd.apple.mpegurl').set('Cache-Control', 'private, no-store').send(playlist);
  } catch (error) {
    const legacyPath = bunny.getLegacyLocalPath?.(req.params.id);
    const legacyManifest = legacyPath ? path.join(path.dirname(legacyPath), 'hls', req.params.id, 'master.m3u8') : null;
    if (bunny.isDirectAdminStorage() && legacyManifest && fs.existsSync(legacyManifest)) {
      const localPlaylist = fs.readFileSync(legacyManifest, 'utf8').split(/\r?\n/).map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        return `${PUBLIC_API_URL}/api/playback-hls/${encodeURIComponent(req.params.id)}/${encodeURIComponent(trimmed)}?token=${encodeURIComponent(req.query.token)}`;
      }).join('\n');
      return res.status(200).type('application/vnd.apple.mpegurl').set('Cache-Control', 'private, no-store').send(localPlaylist);
    }
    console.error('[Playback manifest] Failed:', error.message);
    res.status(502).send('Playback manifest unavailable');
  }
});

// Existing local-storage uploads may be marked ready even though only the
// original (possibly incompatible or slow-starting) MP4 exists. Convert them
// when first requested, then expose the CDN HLS playlist after it is complete.
const queuedTranscodeIds = new Set();

function creatorQueueKey(videoId) {
  const owner = store.db.prepare('SELECT owner_id AS ownerId FROM videos WHERE id=?').get(videoId);
  return owner?.ownerId || 'unassigned';
}

function enqueueTrackedTranscode(job) {
  if (DISTRIBUTED_WORKER_MODE) {
    const now = store.now();
    store.db.prepare(`UPDATE video_jobs
      SET status=CASE WHEN status='completed' THEN status ELSE 'queued' END,
          locked_at=NULL,claimed_by=NULL,next_attempt_at=NULL,updated_at=?
      WHERE video_id=?`).run(now, job.videoId);
    store.db.prepare("UPDATE videos SET processing_status=CASE WHEN processing_status='completed' THEN processing_status ELSE 'queued' END,processing_stage=CASE WHEN processing_status='completed' THEN processing_stage ELSE 'queued' END WHERE id=?").run(job.videoId);
    return true;
  }
  if (queuedTranscodeIds.has(job.videoId)) {
    if (job.priority !== 'background') transcoder.promote(job.videoId);
    return false;
  }
  queuedTranscodeIds.add(job.videoId);
  try {
    transcoder.enqueue({
      ...job,
      onReady: async (url) => {
        try { await job.onReady(url); } finally { queuedTranscodeIds.delete(job.videoId); }
      },
      onError: async (error) => {
        try { await job.onError(error); } finally { queuedTranscodeIds.delete(job.videoId); }
      },
    });
    return true;
  } catch (error) {
    queuedTranscodeIds.delete(job.videoId);
    throw error;
  }
}

function queueVideoProcessing(videoId, priority = 'background') {
  if (!HLS_TRANSCODE_ENABLED || !videoId || queuedTranscodeIds.has(videoId)) return false;
  const sourcePath = BUNNY_LOCAL_STORAGE
    ? bunny.getLocalPath(videoId)
    : path.join(TEMP_DIR, `transcode-${videoId}.mp4`);
  const job = {
    videoId,
    creatorKey: creatorQueueKey(videoId),
    priority,
    sourcePath: BUNNY_LOCAL_STORAGE ? sourcePath : null,
    preserveSource: BUNNY_LOCAL_STORAGE,
    prepareSource: BUNNY_LOCAL_STORAGE
      ? () => Promise.resolve(sourcePath)
      : () => bunny.downloadVideoToFile(videoId, sourcePath).then(() => sourcePath),
    uploadHlsDirectory: bunny.uploadHlsDirectory,
    getHlsUrl: bunny.getHlsUrl,
    verifyHls: bunny.verifyHls,
    onStage: async (stage, progress = 0) => {
      updateProcessing(videoId, stage, progress);
      if (stage === 'transcoding') store.db.prepare('UPDATE videos SET processing_attempts=processing_attempts+1 WHERE id=?').run(videoId);
      store.db.prepare('UPDATE video_jobs SET status=?,locked_at=?,updated_at=? WHERE video_id=?').run(stage, store.now(), store.now(), videoId);
    },
    onProgress: async (progress) => updateProcessing(videoId, 'transcoding', progress),
    onReady: async (hlsUrl) => {
      store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
      store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',processing_progress=100,cdn_verified_at=?,hls_ready_at=? WHERE id=?").run(store.now(), store.now(), videoId);
      store.db.prepare("UPDATE video_jobs SET status='completed',last_error=NULL,locked_at=NULL,updated_at=? WHERE video_id=?").run(store.now(), videoId);
      notifyVideo(videoId, 'hls_ready', { videoId });
      finalizeVideoVisibility(videoId);
    },
    onError: async (error) => {
      const message = String(error.message || error).slice(0, 2000);
      store.updateVideoPlayback(videoId, 'failed', null, message);
      store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed',processing_error=? WHERE id=?").run(message, videoId);
      store.db.prepare("UPDATE video_jobs SET status='failed',last_error=?,locked_at=NULL,updated_at=? WHERE video_id=?").run(message, store.now(), videoId);
      notifyVideo(videoId, 'processing_failed', { videoId, error: message });
    },
  };
  return enqueueTrackedTranscode(job);
}

function ensureHlsForLegacyVideo(videoId, playback) {
  if (!HLS_TRANSCODE_ENABLED || !playback) return playback;
  if (BUNNY_LOCAL_STORAGE) {
    // Local mode must not trust a stale database URL: an older Bunny-backed
    // record can say "ready" even when its source/HLS files are no longer on
    // this VPS. Requeue valid sources, and expose a clear failure for missing
    // media instead of returning a dead 200 playback URL.
    const sourcePath = bunny.getLocalPath(videoId);
    const hlsPath = sourcePath ? path.join(path.dirname(sourcePath), 'hls', videoId, 'master.m3u8') : null;
    const sourceExists = Boolean(sourcePath && fs.existsSync(sourcePath));
    const hlsExists = Boolean(hlsPath && fs.existsSync(hlsPath));
    if (!sourceExists) {
      // A verified HLS asset may remain playable after its local source MP4
      // has been safely migrated off this VPS. Do not overwrite that healthy
      // state with a misleading "missing local storage" failure.
      const verified = store.db.prepare(`
        SELECT processing_status, playback_status, cdn_verified_at, hls_url
        FROM videos WHERE id=? AND status <> 'deleted'
      `).get(videoId);
      if (verified?.processing_status === 'completed' &&
          verified.playback_status === 'ready' && verified.cdn_verified_at &&
          (verified.hls_url || playback.hlsUrl)) {
        const hlsUrl = bunny.getHlsUrl(videoId);
        return { ...playback, playbackStatus: 'ready', hlsUrl, playbackError: null };
      }
      if (playback.playbackStatus !== 'failed') {
        store.updateVideoPlayback(videoId, 'failed', null, 'Media file is missing from local storage. Please upload the video again.');
      }
      return store.getVideoPlayback(videoId);
    }
    if (hlsExists) {
      // A previous transcode can have completed successfully while the
      // database was left in a stale failed state (for example after a
      // container restart). Trust the verified local HLS artifact and heal
      // the status instead of making an otherwise playable video return 409.
      const hlsUrl = bunny.getHlsUrl(videoId);
      if (playback.playbackStatus !== 'ready' || playback.hlsUrl !== hlsUrl || playback.playbackError) {
        store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
      }
      return { ...playback, playbackStatus: 'ready', hlsUrl, playbackError: null };
    }
    if (playback.playbackStatus === 'ready' || playback.hlsUrl || playback.playbackStatus === 'failed') {
      store.db.prepare(`
        UPDATE videos SET playback_status = 'processing', playback_error = NULL
        WHERE id = ? AND status <> 'deleted'
      `).run(videoId);
      playback = store.getVideoPlayback(videoId);
    }
  }
  // A Pull Zone hostname can be replaced without changing the stored HLS
  // object. Always publish the current configured host for local media.
  if (playback.hlsUrl) return BUNNY_LOCAL_STORAGE
    ? { ...playback, hlsUrl: bunny.getHlsUrl(videoId) }
    : playback;
  if (playback.playbackStatus === 'ready') {
    store.db.prepare(`
      UPDATE videos SET playback_status = 'processing', playback_error = NULL
      WHERE id = ? AND status <> 'deleted' AND playback_status = 'ready' AND hls_url IS NULL
    `).run(videoId);
    playback = store.getVideoPlayback(videoId);
  }
  if (playback?.playbackStatus === 'processing' && !playback.hlsUrl) {
    const sourcePath = BUNNY_LOCAL_STORAGE
      ? bunny.getLocalPath(videoId)
      : path.join(TEMP_DIR, `transcode-${videoId}.mp4`);
    enqueueTrackedTranscode({
      videoId,
      creatorKey: creatorQueueKey(videoId),
      priority: 'urgent',
      preserveSource: BUNNY_LOCAL_STORAGE,
      prepareSource: BUNNY_LOCAL_STORAGE
        ? () => Promise.resolve(sourcePath)
        : () => bunny.downloadVideoToFile(videoId, sourcePath).then(() => sourcePath),
      uploadHlsDirectory: bunny.uploadHlsDirectory,
      getHlsUrl: bunny.getHlsUrl,
      verifyHls: bunny.verifyHls,
      onStage: (stage, progress = 0) => updateProcessing(videoId, stage, progress),
      onProgress: (progress) => updateProcessing(videoId, 'transcoding', progress),
      onReady: async (hlsUrl) => {
        store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
        store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',processing_progress=100,cdn_verified_at=?,hls_ready_at=? WHERE id=?").run(store.now(), store.now(), videoId);
        finalizeVideoVisibility(videoId);
      },
      onError: async (error) => {
        const message = String(error.message || error).slice(0, 2000);
        store.updateVideoPlayback(videoId, 'failed', null, message);
        store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed' WHERE id=?").run(videoId);
      },
    });
  }
  return store.getVideoPlayback(videoId);
}

// Compatibility mode for older Android builds that only call view/start and
// never send the later qualify callback. The backend remains the source of
// truth for limits, filtering, earnings, and referral ledger writes.
// Apply the configured percentage as a deterministic quota instead of a
// random hash filter. A hash makes a 60% rule look wrong for small samples
// (for example, all of the first few views can be accepted), while this
// keeps the ratio exact over every 100 qualified sessions. Rejected sessions
// still retain their qualification timestamp for auditing, but do not count
// toward the IP cap or creator earnings.
function eligibleViewForRules(session, rules) {
  const eligiblePercent = Math.max(0, Math.min(100, Number(rules?.eligible_percent ?? 100)));
  if (eligiblePercent >= 100) return true;
  if (eligiblePercent <= 0) return false;
  const qualifiedBefore = store.db.prepare(`
    SELECT COUNT(*) AS count
    FROM view_sessions
    WHERE link_id = ? AND qualified_at IS NOT NULL AND id <> ?
  `).get(session.link_id, session.id);
  const ordinal = Number(qualifiedBefore?.count || 0);
  return (ordinal % 100) < eligiblePercent;
}

function globalCpmCents() {
  const rate = store.db.prepare("SELECT cpm_cents FROM cpm_rates WHERE country = 'ZZ'").get();
  return Number(rate?.cpm_cents || 0);
}

function recordViewAtStart(session) {
  const rules = store.db.prepare('SELECT * FROM view_rules WHERE id = 1').get();
  const ipRule = store.db.prepare('SELECT max_views_per_ip_24h AS maxViews FROM view_rules WHERE id=1').get();
  const link = store.db.prepare('SELECT creator_id AS creatorId FROM creator_links WHERE id = ?').get(session.link_id);
  if (!link) return { counted: false, reason: 'link_not_found' };

  const recent = store.db.prepare(`
    SELECT COUNT(*) AS count
    FROM view_sessions existing
    WHERE existing.link_id = ?
      AND existing.ip_hash = ?
      AND existing.started_at >= datetime('now', '-24 hours')
      AND existing.counted = 1
  `).get(session.link_id, session.ip_hash);
  if (recent.count >= ipRule.maxViews) return { counted: false, duplicate: true };

  if (!eligibleViewForRules(session, rules)) return { counted: false, filtered: true };

  const cpmCents = globalCpmCents();
  const grossAmountMicros = cpmCents * 10;
  const referralPercent = Math.max(0, Math.min(100, Number(process.env.REFERRAL_PERCENT || 5)));
  const videoOwner = store.db.prepare('SELECT v.owner_id AS ownerId, v.id AS videoId FROM videos v JOIN creator_links l ON l.video_id=v.id WHERE l.id=?').get(session.link_id);
  const referralAmountMicros = videoOwner?.ownerId && videoOwner.ownerId !== link.creatorId
    ? Math.floor(grossAmountMicros * referralPercent / 100) : 0;
  const amountMicros = grossAmountMicros - referralAmountMicros;
  const timestamp = store.now();

  store.db.exec('BEGIN');
  try {
    store.db.prepare('UPDATE view_sessions SET qualified_at = ?, counted = 1 WHERE id = ? AND counted = 0').run(timestamp, session.id);
    if (amountMicros > 0) store.db.prepare('INSERT OR IGNORE INTO earnings (id,creator_id,link_id,view_id,country,cpm_cents,amount_micros,created_at) VALUES (?,?,?,?,?,?,?,?)').run(store.id(), link.creatorId, session.link_id, session.id, session.country, cpmCents, amountMicros, timestamp);
    if (referralAmountMicros > 0) store.db.prepare('INSERT OR IGNORE INTO referral_earnings (id,source_creator_id,importing_creator_id,video_id,link_id,view_id,percentage,amount_micros,country,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(store.id(), videoOwner.ownerId, link.creatorId, videoOwner.videoId, session.link_id, session.id, referralPercent, referralAmountMicros, session.country, timestamp);
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  console.info(`[View] Counted at start: session=${session.id} link=${session.link_id}`);
  return { counted: true, country: session.country, cpmCents, amountMicros, countedAtStart: true };
}

app.post('/api/links/:slug/view/start', async (req, res) => {
  const link = store.db.prepare('SELECT id, creator_id AS creatorId FROM creator_links WHERE slug = ?').get(req.params.slug);
  if (!link) return res.status(404).json({ error: 'Link not found' });
  const videoId = store.db.prepare('SELECT video_id AS videoId FROM creator_links WHERE id=?').get(link.id)?.videoId;
  const playback = ensureHlsForLegacyVideo(videoId, store.getVideoPlayback(videoId));
  if (!playback) return res.status(404).json({ error: 'Video not found' });
  const lifecycle = finalizeVideoVisibility(videoId);
  if (!playbackReady(lifecycle)) return res.status(403).json({ error: 'Direct MP4 playback is disabled; request an authorized HLS playback token', code: 'PLAYBACK_TOKEN_REQUIRED', state: publicVideoState(lifecycle) });
  if (playback.playbackStatus === 'failed') {
    return res.status(409).json({ error: 'Video processing failed', code: 'VIDEO_PROCESSING_FAILED', playbackStatus: 'failed' });
  }
  if (playback.playbackStatus !== 'ready') {
    res.setHeader('Retry-After', '5');
    return res.status(202).json({ error: 'Video is still processing', code: 'VIDEO_PROCESSING', playbackStatus: playback.playbackStatus || 'processing' });
  }
  if (await viewerIsBlocked(req)) return res.status(403).json({ error: 'Viewer did not pass traffic quality checks' });
  const ip = requestIp(req);
  const userAgent = req.headers['user-agent'] || '';
  const viewerHash = store.hash(`${ip}|${userAgent}|${process.env.VIEW_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
  const ipHash = store.hash(`${ip}|${process.env.IP_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
  const viewer = bearerUser(req);
  const viewToken = crypto.randomBytes(32).toString('base64url');
  const session = { id: store.id(), linkId: link.id, viewerUserId: viewer?.id || null, viewerHash, ipHash, viewTokenHash: store.hash(`${viewToken}|${process.env.VIEW_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`), country: viewerCountry(req) };
  store.db.prepare('INSERT INTO view_sessions (id,link_id,viewer_user_id,viewer_hash,ip_hash,view_token_hash,country,started_at) VALUES (?,?,?,?,?,?,?,?)').run(session.id, session.linkId, session.viewerUserId, session.viewerHash, session.ipHash, session.viewTokenHash, session.country, store.now());
  // Legacy clients may still call this compatibility endpoint, but a view
  // must not be counted at link-open time. Qualification after the minimum
  // watch duration is the only default counting path.
  const counted = process.env.COUNT_VIEWS_ON_START === 'true' ? recordViewAtStart({ ...session, link_id: session.linkId, ip_hash: session.ipHash }) : { counted: false };
  res.status(201).json({ sessionId: session.id, viewToken, counted: counted.counted, countedAtStart: counted.countedAtStart === true, minimumWatchSeconds: store.db.prepare('SELECT minimum_watch_seconds AS seconds FROM view_rules WHERE id = 1').get().seconds });
});

app.post('/api/views/:id/qualify', (req, res) => {
  const session = store.db.prepare('SELECT * FROM view_sessions WHERE id = ?').get(req.params.id);
  if (!session) return res.status(404).json({ error: 'View session not found' });
  const viewToken = String(req.body?.viewToken || req.headers['x-view-token'] || '');
  const expectedTokenHash = store.hash(`${viewToken}|${process.env.VIEW_HASH_SECRET || process.env.AUTH_SECRET || 'change-me'}`);
  const suppliedHash = Buffer.from(String(session.view_token_hash || ''), 'utf8');
  const expectedHash = Buffer.from(expectedTokenHash, 'utf8');
  if (!viewToken || !session.view_token_hash || suppliedHash.length !== expectedHash.length || !crypto.timingSafeEqual(suppliedHash, expectedHash)) {
    console.warn(`[View] Qualification rejected: invalid token for session ${session.id}`);
    return res.status(403).json({ error: 'View authorization failed', code: 'INVALID_VIEW_TOKEN' });
  }
  if (session.counted) return res.json({ counted: true, duplicate: false });
  const rules = store.db.prepare('SELECT * FROM view_rules WHERE id = 1').get();
  const elapsed = (Date.now() - Date.parse(session.started_at)) / 1000;
  if (elapsed < rules.minimum_watch_seconds) {
    return res.status(400).json({ error: `Watch at least ${rules.minimum_watch_seconds} seconds`, code: 'WATCH_TIME_NOT_REACHED', retryAfterSeconds: Math.ceil(rules.minimum_watch_seconds - elapsed) });
  }
  const ipRule = store.db.prepare('SELECT max_views_per_ip_24h AS maxViews FROM view_rules WHERE id=1').get();
  const link = store.db.prepare('SELECT creator_id AS creatorId FROM creator_links WHERE id = ?').get(session.link_id);
  if (!link) return res.status(404).json({ error: 'Link not found' });
  const recent = store.db.prepare(`
    SELECT COUNT(*) AS count
    FROM view_sessions existing
    WHERE existing.link_id = ?
      AND existing.ip_hash = ?
      AND existing.started_at >= datetime('now', '-24 hours')
      AND existing.counted = 1
  `).get(session.link_id, session.ip_hash);
  if (recent.count >= ipRule.maxViews) {
    store.db.prepare('UPDATE view_sessions SET qualified_at = ?, counted = 0 WHERE id = ?').run(store.now(), session.id);
    return res.json({ counted: false, duplicate: true });
  }
  if (!eligibleViewForRules(session, rules)) {
    store.db.prepare('UPDATE view_sessions SET qualified_at = ?, counted = 0 WHERE id = ?').run(store.now(), session.id);
    return res.json({ counted: false, filtered: true });
  }
  const cpmCents = globalCpmCents();
  const grossAmountMicros = cpmCents * 10;
  const referralPercent = Math.max(0, Math.min(100, Number(process.env.REFERRAL_PERCENT || 5)));
  const videoOwner = store.db.prepare('SELECT v.owner_id AS ownerId, v.id AS videoId FROM videos v JOIN creator_links l ON l.video_id=v.id WHERE l.id=?').get(session.link_id);
  const hasReferral = Boolean(videoOwner?.ownerId && videoOwner.ownerId !== link.creatorId && referralPercent > 0);
  const referralAmountMicros = hasReferral ? Math.floor(grossAmountMicros * referralPercent / 100) : 0;
  const amountMicros = grossAmountMicros - referralAmountMicros;
  store.db.exec('BEGIN');
  try {
    store.db.prepare('UPDATE view_sessions SET qualified_at = ?, counted = 1 WHERE id = ?').run(store.now(), session.id);
    if (amountMicros > 0) store.db.prepare('INSERT INTO earnings (id,creator_id,link_id,view_id,country,cpm_cents,amount_micros,created_at) VALUES (?,?,?,?,?,?,?,?)').run(store.id(), link.creatorId, session.link_id, session.id, session.country, cpmCents, amountMicros, store.now());
    if (referralAmountMicros > 0) store.db.prepare('INSERT INTO referral_earnings (id,source_creator_id,importing_creator_id,video_id,link_id,view_id,percentage,amount_micros,country,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(store.id(), videoOwner.ownerId, link.creatorId, videoOwner.videoId, session.link_id, session.id, referralPercent, referralAmountMicros, session.country, store.now());
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  console.info(`[View] Qualified session ${session.id}: link=${session.link_id} country=${session.country} amountMicros=${amountMicros}`);
  res.json({ counted: true, country: session.country, cpmCents, amountMicros });
});

app.get('/api/creator/analytics', requireUser, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const summary = store.db.prepare(`SELECT COUNT(s.id) AS views, COALESCE(SUM(e.amount_micros),0) AS earningsMicros FROM view_sessions s JOIN creator_links l ON l.id=s.link_id LEFT JOIN earnings e ON e.view_id=s.id WHERE l.creator_id = ? AND s.counted = 1`).get(req.user.id);
  const referralSummary = store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS earningsMicros FROM referral_earnings WHERE source_creator_id=?').get(req.user.id);
  const adjustmentSummary = store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS earningsMicros FROM admin_earning_adjustments WHERE creator_id=?').get(req.user.id);
  const countries = store.db.prepare(`SELECT s.country, COUNT(s.id) AS views, COALESCE(SUM(e.amount_micros),0) AS earningsMicros, COALESCE(MAX(e.cpm_cents),0) AS cpmCents FROM view_sessions s JOIN creator_links l ON l.id=s.link_id LEFT JOIN earnings e ON e.view_id=s.id WHERE l.creator_id = ? AND s.counted = 1 GROUP BY s.country ORDER BY views DESC`).all(req.user.id);
  const rates = store.db.prepare("SELECT country,cpm_cents AS cpmCents FROM cpm_rates WHERE country='ZZ'").all();
  res.json({
    summary: { views: Number(summary?.views || 0), earningsMicros: Number(summary?.earningsMicros || 0) + Number(referralSummary?.earningsMicros || 0) + Number(adjustmentSummary?.earningsMicros || 0) },
    countries: countries.map((row) => ({ ...row, views: Number(row.views || 0), earningsMicros: Number(row.earningsMicros || 0), cpmCents: Number(row.cpmCents || 0) })),
    rates,
  });
});

app.get('/api/creator/overview', requireUser, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const cutoff = req.query.range === 'all' ? '' : "AND DATE(s.qualified_at) >= DATE('now','-6 days')";
  let dailyActivity = store.db.prepare(`
    SELECT DATE(s.qualified_at) AS date, COUNT(s.id) AS views,
      COALESCE(SUM(e.amount_micros),0) AS earningsMicros
    FROM view_sessions s
    JOIN creator_links l ON l.id=s.link_id
    LEFT JOIN earnings e ON e.view_id=s.id
    WHERE l.creator_id = ? AND s.counted = 1 AND s.qualified_at IS NOT NULL
      ${cutoff}
    GROUP BY DATE(s.qualified_at)
    ORDER BY DATE(s.qualified_at) ASC
  `).all(req.user.id);
  const referralCutoff = req.query.range === 'all' ? '' : "AND DATE(created_at)>=DATE('now','-6 days')";
  const referralDaily = store.db.prepare(`SELECT DATE(created_at) AS date, COALESCE(SUM(amount_micros),0) AS earningsMicros FROM referral_earnings WHERE source_creator_id=? ${referralCutoff} GROUP BY DATE(created_at)`).all(req.user.id);
  const adjustmentDaily = store.db.prepare(`SELECT DATE(created_at) AS date, COALESCE(SUM(amount_micros),0) AS earningsMicros FROM admin_earning_adjustments WHERE creator_id=? ${referralCutoff} GROUP BY DATE(created_at)`).all(req.user.id);
  const byDate = new Map(referralDaily.map(row => [row.date, Number(row.earningsMicros || 0)]));
  const merged = new Map(dailyActivity.map(row => [row.date, { ...row, views: Number(row.views || 0), earningsMicros: Number(row.earningsMicros || 0) }]));
  for (const row of referralDaily) {
    if (!merged.has(row.date)) merged.set(row.date, { date: row.date, views: 0, earningsMicros: 0 });
    merged.get(row.date).earningsMicros += byDate.get(row.date) || 0;
  }
  for (const row of adjustmentDaily) {
    if (!merged.has(row.date)) merged.set(row.date, { date: row.date, views: 0, earningsMicros: 0 });
    merged.get(row.date).earningsMicros += Number(row.earningsMicros || 0);
  }
  res.json({ dailyActivity: [...merged.values()].sort((a, b) => a.date.localeCompare(b.date)) });
});

function ensureCreatorProfile(creatorId) {
  let profile = store.db.prepare('SELECT creator_id AS creatorId,display_name AS displayName,bio,avatar_url AS avatarUrl,brand_color AS brandColor,public_slug AS publicSlug,updated_at AS updatedAt FROM creator_profiles WHERE creator_id=?').get(creatorId);
  if (!profile) {
    const slug = `creator-${String(creatorId).replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase() || store.id().slice(0, 12)}`;
    store.db.prepare('INSERT INTO creator_profiles (creator_id,display_name,bio,avatar_url,brand_color,public_slug,updated_at) VALUES (?,?,?,?,?,?,?)').run(creatorId, '', '', null, '#2563eb', slug, store.now());
    profile = store.db.prepare('SELECT creator_id AS creatorId,display_name AS displayName,bio,avatar_url AS avatarUrl,brand_color AS brandColor,public_slug AS publicSlug,updated_at AS updatedAt FROM creator_profiles WHERE creator_id=?').get(creatorId);
  }
  return profile;
}

app.get('/api/creator/profile', requireUser, (req, res) => res.json({ profile: ensureCreatorProfile(req.user.id) }));
app.put('/api/creator/profile', requireUser, (req, res) => {
  const displayName = sanitizeInput(req.body?.displayName).slice(0, 80);
  const bio = sanitizeInput(req.body?.bio).slice(0, 280);
  const avatarUrl = sanitizeInput(req.body?.avatarUrl).slice(0, 500) || null;
  const brandColor = String(req.body?.brandColor || '#2563eb').trim();
  if (brandColor && !/^#[0-9a-f]{6}$/i.test(brandColor)) return res.status(400).json({ error: 'Brand color must be a six-digit hex color' });
  ensureCreatorProfile(req.user.id);
  store.db.prepare('UPDATE creator_profiles SET display_name=?,bio=?,avatar_url=?,brand_color=?,updated_at=? WHERE creator_id=?').run(displayName, bio, avatarUrl, brandColor || '#2563eb', store.now(), req.user.id);
  res.json({ profile: ensureCreatorProfile(req.user.id) });
});
app.get('/api/public/creators/:slug/profile', (req, res) => {
  const profile = store.db.prepare(`SELECT p.display_name AS displayName,p.bio,p.avatar_url AS avatarUrl,p.brand_color AS brandColor,p.public_slug AS publicSlug,u.email FROM creator_profiles p JOIN users u ON u.id=p.creator_id WHERE p.public_slug=? AND u.role='creator' AND u.status='active'`).get(req.params.slug);
  if (!profile) return res.status(404).json({ error: 'Creator profile not found' });
  res.json({ profile });
});

app.get('/api/cpm', (_req, res) => {
  const rates = store.db.prepare("SELECT country,cpm_cents AS cpmCents FROM cpm_rates WHERE country='ZZ'").all();
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ rates });
});

function creatorBalance(creatorId) {
  const earned = Number(store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS amount FROM earnings WHERE creator_id=?').get(creatorId).amount)
    + Number(store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS amount FROM referral_earnings WHERE source_creator_id=?').get(creatorId).amount)
    + Number(store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS amount FROM admin_earning_adjustments WHERE creator_id=?').get(creatorId).amount);
  const reserved = store.db.prepare("SELECT COALESCE(SUM(amount_micros),0) AS amount FROM withdrawal_requests WHERE creator_id=? AND status IN ('pending','approved','paid')").get(creatorId).amount;
  return Math.max(0, earned - reserved);
}

function creatorEarningsTotal(creatorId, dateWhere = null) {
  const directSql = dateWhere
    ? `SELECT COALESCE(SUM(amount_micros),0) AS amount FROM earnings WHERE creator_id=? AND ${dateWhere}`
    : 'SELECT COALESCE(SUM(amount_micros),0) AS amount FROM earnings WHERE creator_id=?';
  const referralSql = dateWhere
    ? `SELECT COALESCE(SUM(amount_micros),0) AS amount FROM referral_earnings WHERE source_creator_id=? AND ${dateWhere}`
    : 'SELECT COALESCE(SUM(amount_micros),0) AS amount FROM referral_earnings WHERE source_creator_id=?';
  const adjustmentSql = dateWhere
    ? `SELECT COALESCE(SUM(amount_micros),0) AS amount FROM admin_earning_adjustments WHERE creator_id=? AND ${dateWhere}`
    : 'SELECT COALESCE(SUM(amount_micros),0) AS amount FROM admin_earning_adjustments WHERE creator_id=?';
  return Number(store.db.prepare(directSql).get(creatorId).amount || 0)
    + Number(store.db.prepare(referralSql).get(creatorId).amount || 0)
    + Number(store.db.prepare(adjustmentSql).get(creatorId).amount || 0);
}

function validPayoutAccount(method, account) {
  if (method === 'UPI') return /^[A-Za-z0-9][A-Za-z0-9._-]{1,253}@[A-Za-z][A-Za-z0-9.-]{1,63}$/.test(account);
  if (method === 'PayPal') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account) && account.length <= 254;
  return false;
}

app.get('/api/creator/withdrawals', requireUser, (req, res) => {
  const balanceMicros = creatorBalance(req.user.id);
  const withdrawals = store.db.prepare('SELECT id,amount_micros AS amountMicros,currency,method,payout_account AS payoutAccount,status,note,requested_at AS requestedAt,reviewed_at AS reviewedAt,paid_at AS paidAt FROM withdrawal_requests WHERE creator_id=? ORDER BY requested_at DESC').all(req.user.id);
  res.json({ balanceMicros, minimumMicros: Number(process.env.MIN_WITHDRAWAL_USD_MICROS || 10000000), withdrawals });
});
app.post('/api/creator/withdrawals', requireUser, (req, res) => {
  const amountMicros = Number(req.body?.amountMicros);
  const method = sanitizeInput(req.body?.method);
  const payoutAccount = typeof req.body?.payoutAccount === 'string' ? req.body.payoutAccount.trim() : '';
  const minimumMicros = Number(process.env.MIN_WITHDRAWAL_USD_MICROS || 10000000);
  if (!Number.isSafeInteger(amountMicros) || amountMicros < minimumMicros) return res.status(400).json({ error: 'A valid amount above the configured minimum is required' });
  if (!validPayoutAccount(method, payoutAccount)) return res.status(400).json({ error: method === 'UPI' ? 'Enter a valid UPI ID (for example, name@bank)' : 'Enter a valid PayPal email address' });
  const balanceMicros = creatorBalance(req.user.id);
  if (amountMicros > balanceMicros) return res.status(409).json({ error: 'Withdrawal exceeds the available creator balance', balanceMicros });
  const request = { id: store.id(), creatorId: req.user.id, amountMicros, method, payoutAccount, requestedAt: store.now() };
  store.db.prepare('INSERT INTO withdrawal_requests (id,creator_id,amount_micros,method,payout_account,status,requested_at) VALUES (?,?,?,?,?,?,?)').run(request.id, request.creatorId, request.amountMicros, request.method, payoutAccount, 'pending', request.requestedAt);
  res.status(201).json({ withdrawal: { id: request.id, amountMicros, method, payoutAccount, status: 'pending', requestedAt: request.requestedAt }, balanceMicros: creatorBalance(req.user.id) });
});

app.get('/api/admin/cpm', requireAdmin, (req, res) => res.json({ rates: store.db.prepare("SELECT country,cpm_cents AS cpmCents,updated_at AS updatedAt FROM cpm_rates WHERE country='ZZ'").all() }));
app.get('/api/admin/revenue-controls', requireAdmin, (req, res) => {
  const rates = store.db.prepare("SELECT country,cpm_cents AS cpmCents,updated_at AS updatedAt FROM cpm_rates WHERE country='ZZ'").all();
  const rules = store.db.prepare('SELECT eligible_percent AS eligiblePercent,max_views_per_ip_24h AS maxViewsPerIp24h,minimum_watch_seconds AS minimumWatchSeconds FROM view_rules WHERE id = 1').get();
  res.json({ rates, rules });
});
app.get('/api/admin/referrals', requireAdmin, (req, res) => res.json({ referrals: store.db.prepare(`SELECT r.id,r.video_id AS videoId,r.view_id AS viewId,r.percentage,r.amount_micros AS amountMicros,r.country,r.created_at AS createdAt,source.email AS sourceEmail,importing.email AS importingEmail FROM referral_earnings r JOIN users source ON source.id=r.source_creator_id JOIN users importing ON importing.id=r.importing_creator_id ORDER BY r.created_at DESC LIMIT 500`).all() }));

app.get('/api/admin/creators/:id/earning-adjustments', requireAdmin, (req, res) => {
  const creator = store.db.prepare("SELECT id,email FROM users WHERE id=? AND role='creator'").get(req.params.id);
  if (!creator) return res.status(404).json({ error: 'Creator not found' });
  const adjustments = store.db.prepare(`SELECT a.id,a.amount_micros AS amountMicros,a.reason,a.created_at AS createdAt,
      a.admin_user_id AS adminUserId,u.email AS adminEmail
    FROM admin_earning_adjustments a LEFT JOIN users u ON u.id=a.admin_user_id
    WHERE a.creator_id=? ORDER BY a.created_at DESC`).all(creator.id);
  res.json({ creator, totalAdjustmentMicros: Number(store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS total FROM admin_earning_adjustments WHERE creator_id=?').get(creator.id).total || 0), adjustments });
});

app.post('/api/admin/creators/:id/earning-adjustment', requireAdmin, (req, res) => {
  const creator = store.db.prepare("SELECT id,email FROM users WHERE id=? AND role='creator'").get(req.params.id);
  if (!creator) return res.status(404).json({ error: 'Creator not found' });
  const amountMicros = Number(req.body?.amountMicros ?? req.body?.deltaMicros);
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!Number.isSafeInteger(amountMicros) || amountMicros === 0 || Math.abs(amountMicros) > 1_000_000_000_000) {
    return res.status(400).json({ error: 'amountMicros must be a non-zero whole number between -1000000000000 and 1000000000000' });
  }
  if (!reason) return res.status(400).json({ error: 'A reason is required for every earning adjustment' });
  const id = store.id();
  const createdAt = store.now();
  store.db.prepare('INSERT INTO admin_earning_adjustments (id,creator_id,admin_user_id,amount_micros,reason,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, creator.id, req.user?.id || null, amountMicros, reason, createdAt);
  const totalAdjustmentMicros = Number(store.db.prepare('SELECT COALESCE(SUM(amount_micros),0) AS total FROM admin_earning_adjustments WHERE creator_id=?').get(creator.id).total || 0);
  const totalEarnedMicros = creatorEarningsTotal(creator.id);
  const availableMicros = creatorBalance(creator.id);
  res.status(201).json({ adjustment: { id, creatorId: creator.id, amountMicros, reason, createdAt }, totalAdjustmentMicros, totalEarnedMicros, availableMicros });
});

app.put('/api/admin/cpm/:country', requireAdmin, (req, res) => {
  const country = String(req.params.country).toUpperCase();
  const cpmCents = Number(req.body?.cpmCents);
  if (!/^[A-Z]{2}$/.test(country) || !Number.isInteger(cpmCents) || cpmCents < 0) return res.status(400).json({ error: 'Country must be ISO-3166 alpha-2 and CPM must be a non-negative integer in cents' });
  if (country !== 'ZZ') return res.status(400).json({ error: 'NightBox uses one global CPM; update the ZZ fallback rate' });
  store.db.prepare('INSERT INTO cpm_rates(country,cpm_cents,updated_at) VALUES(?,?,?) ON CONFLICT(country) DO UPDATE SET cpm_cents=excluded.cpm_cents,updated_at=excluded.updated_at').run(country, cpmCents, store.now());
  res.json({ country, cpmCents });
});
app.delete('/api/admin/cpm/:country', requireAdmin, (req, res) => {
  const country = String(req.params.country).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return res.status(400).json({ error: 'Country must be ISO-3166 alpha-2' });
  if (country === 'ZZ') return res.status(400).json({ error: 'The global fallback rate cannot be deleted; update it instead' });
  const result = store.db.prepare('DELETE FROM cpm_rates WHERE country=?').run(country);
  if (!result.changes) return res.status(404).json({ error: 'Country override not found' });
  res.json({ deleted: true, country });
});
app.get('/api/admin/view-rules', requireAdmin, (req, res) => res.json({ rules: store.db.prepare('SELECT eligible_percent AS eligiblePercent,max_views_per_ip_24h AS maxViewsPerIp24h,minimum_watch_seconds AS minimumWatchSeconds FROM view_rules WHERE id = 1').get() }));
app.put('/api/admin/view-rules', requireAdmin, (req, res) => {
  const eligiblePercent = Number(req.body?.eligiblePercent);
  const maxViews = Number(req.body?.maxViewsPerIp24h);
  const minimum = Number(req.body?.minimumWatchSeconds);
  if (![eligiblePercent, maxViews, minimum].every(Number.isInteger) || eligiblePercent < 0 || eligiblePercent > 100 || maxViews < 1 || maxViews > 10000 || minimum < 5) return res.status(400).json({ error: 'Invalid view rules; IP cap must be 1-10000 and minimum watch time at least 5 seconds' });
  store.db.prepare('UPDATE view_rules SET eligible_percent=?,max_views_per_ip_24h=?,minimum_watch_seconds=?,updated_at=? WHERE id=1').run(eligiblePercent, maxViews, minimum, store.now());
  res.json({ eligiblePercent, maxViewsPerIp24h: maxViews, minimumWatchSeconds: minimum });
});
app.get('/api/admin/users', requireAdmin, (req, res) => res.json({ users: store.db.prepare(`SELECT u.id,u.email,u.role,u.status,u.telegram_user_id AS telegramUserId,u.created_at AS createdAt,
  CASE WHEN u.role='creator' THEN NULL ELSE 0 END AS storageQuotaBytes,
  CASE WHEN u.role='creator' THEN COALESCE((SELECT SUM(f.size_bytes) FROM creator_files f WHERE f.owner_id=u.id),0)+COALESCE((SELECT SUM(v.file_size) FROM videos v WHERE v.owner_id=u.id AND v.status <> 'deleted'),0)+COALESCE((SELECT SUM(r.size_bytes) FROM creator_storage_reservations r WHERE r.creator_id=u.id),0) ELSE 0 END AS storageUsedBytes,
  CASE WHEN u.role='creator' THEN
    COALESCE((SELECT SUM(e.amount_micros) FROM earnings e WHERE e.creator_id=u.id AND DATE(e.created_at)=DATE('now')),0)
    + COALESCE((SELECT SUM(r.amount_micros) FROM referral_earnings r WHERE r.source_creator_id=u.id AND DATE(r.created_at)=DATE('now')),0)
    + COALESCE((SELECT SUM(a.amount_micros) FROM admin_earning_adjustments a WHERE a.creator_id=u.id AND DATE(a.created_at)=DATE('now')),0)
  ELSE 0 END AS todayEarningsMicros,
  CASE WHEN u.role='creator' THEN
    COALESCE((SELECT SUM(e.amount_micros) FROM earnings e WHERE e.creator_id=u.id),0)
    + COALESCE((SELECT SUM(r.amount_micros) FROM referral_earnings r WHERE r.source_creator_id=u.id),0)
    + COALESCE((SELECT SUM(a.amount_micros) FROM admin_earning_adjustments a WHERE a.creator_id=u.id),0)
  ELSE 0 END AS totalEarningsMicros,
  CASE WHEN u.role='creator' THEN COALESCE((SELECT COUNT(*) FROM videos v WHERE v.owner_id=u.id AND v.status <> 'deleted'),0) ELSE 0 END AS uploads,
  CASE WHEN u.role='creator' THEN COALESCE((SELECT COUNT(DISTINCT s.viewer_hash) FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=u.id AND s.counted=1 AND DATE(s.qualified_at)=DATE('now')),0) ELSE 0 END AS todayUsers
  FROM users u LEFT JOIN creator_storage_limits l ON l.creator_id=u.id ORDER BY u.created_at DESC`).all() }));
const ACCOUNT_ACTIVITY_QUERIES = {
  videos: "SELECT id,title,status,playback_status AS playbackStatus,file_size AS fileSize,created_at AS createdAt FROM videos WHERE owner_id=? AND status <> 'deleted' ORDER BY created_at DESC LIMIT ? OFFSET ?",
  files: 'SELECT id,original_name AS name,mime_type AS mimeType,size_bytes AS sizeBytes,share_slug AS shareSlug,created_at AS createdAt FROM creator_files WHERE owner_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?',
  links: 'SELECT l.id,l.slug,l.video_id AS videoId,v.title AS videoTitle,l.created_at AS createdAt FROM creator_links l JOIN videos v ON v.id=l.video_id WHERE l.creator_id=? ORDER BY l.created_at DESC LIMIT ? OFFSET ?',
  payouts: 'SELECT id,amount_micros AS amountMicros,currency,method,payout_account AS payoutAccount,status,requested_at AS requestedAt,paid_at AS paidAt FROM withdrawal_requests WHERE creator_id=? ORDER BY requested_at DESC LIMIT ? OFFSET ?',
  tickets: 'SELECT id,subject,status,created_at AS createdAt,updated_at AS updatedAt FROM support_tickets WHERE user_id=? ORDER BY updated_at DESC LIMIT ? OFFSET ?',
  subscriptions: 'SELECT s.id,p.name AS planName,s.status,s.started_at AS startedAt,s.expires_at AS expiresAt,s.created_at AS createdAt FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.user_id=? ORDER BY s.created_at DESC LIMIT ? OFFSET ?',
  payments: 'SELECT id,provider,amount_minor AS amountMinor,currency,status,created_at AS createdAt FROM payments WHERE user_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?',
  botEvents: 'SELECT id,bot_name AS botName,event_type AS eventType,video_id AS videoId,status,error,created_at AS createdAt FROM bot_events WHERE user_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?',
  apiKeys: 'SELECT id,key_prefix AS prefix,created_at AS createdAt,last_used_at AS lastUsedAt,revoked_at AS revokedAt FROM creator_api_keys WHERE user_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?',
  earningAdjustments: 'SELECT a.id,a.amount_micros AS amountMicros,a.reason,a.created_at AS createdAt,a.admin_user_id AS adminUserId,u.email AS adminEmail FROM admin_earning_adjustments a LEFT JOIN users u ON u.id=a.admin_user_id WHERE a.creator_id=? ORDER BY a.created_at DESC LIMIT ? OFFSET ?',
  viewedVideos: 'SELECT s.id,v.title AS videoTitle,s.country,s.started_at AS startedAt,s.qualified_at AS qualifiedAt,s.counted FROM view_sessions s JOIN creator_links l ON l.id=s.link_id JOIN videos v ON v.id=l.video_id WHERE s.viewer_user_id=? ORDER BY s.started_at DESC LIMIT ? OFFSET ?',
};
function accountActivity(section, id, limit = 100, offset = 0) {
  return store.db.prepare(ACCOUNT_ACTIVITY_QUERIES[section]).all(id, limit, offset);
}
app.get('/api/admin/users/:id/details', requireAdmin, (req, res) => {
  const id = req.params.id;
  const account = store.db.prepare(`SELECT id,email,role,status,telegram_user_id AS telegramUserId,created_at AS createdAt,
    (google_sub IS NOT NULL) AS hasGoogleLogin,(password_hash IS NOT NULL) AS hasPasswordLogin
    FROM users WHERE id=?`).get(id);
  if (!account) return res.status(404).json({ error: 'Account not found' });
  const profile = account.role === 'creator'
    ? store.db.prepare('SELECT display_name AS displayName,bio,avatar_url AS avatarUrl,brand_color AS brandColor,public_slug AS publicSlug,updated_at AS updatedAt FROM creator_profiles WHERE creator_id=?').get(id) || null
    : null;
  const count = (sql) => Number(store.db.prepare(sql).get(id).total || 0);
  const summary = {
    videos: count("SELECT COUNT(*) AS total FROM videos WHERE owner_id=? AND status <> 'deleted'"),
    files: count('SELECT COUNT(*) AS total FROM creator_files WHERE owner_id=?'),
    links: count('SELECT COUNT(*) AS total FROM creator_links WHERE creator_id=?'),
    qualifiedViews: count('SELECT COUNT(*) AS total FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1'),
    viewingSessions: count('SELECT COUNT(*) AS total FROM view_sessions WHERE viewer_user_id=?'),
    tickets: count('SELECT COUNT(*) AS total FROM support_tickets WHERE user_id=?'),
    payouts: count('SELECT COUNT(*) AS total FROM withdrawal_requests WHERE creator_id=?'),
    subscriptions: count('SELECT COUNT(*) AS total FROM subscriptions WHERE user_id=?'),
    payments: count('SELECT COUNT(*) AS total FROM payments WHERE user_id=?'),
    botEvents: count('SELECT COUNT(*) AS total FROM bot_events WHERE user_id=?'),
    apiKeys: count('SELECT COUNT(*) AS total FROM creator_api_keys WHERE user_id=?'),
    earningsMicros: creatorEarningsTotal(id),
    storage: account.role === 'creator' ? creatorStorageUsage(id) : null,
  };
  const payoutTotals = store.db.prepare("SELECT COALESCE(SUM(CASE WHEN status='paid' THEN amount_micros ELSE 0 END),0) AS paid,COALESCE(SUM(CASE WHEN status IN ('pending','approved') THEN amount_micros ELSE 0 END),0) AS pending FROM withdrawal_requests WHERE creator_id=?").get(id);
  summary.paidMicros = Number(payoutTotals.paid || 0);
  summary.pendingMicros = Number(payoutTotals.pending || 0);
  summary.availableMicros = Math.max(0, summary.earningsMicros - summary.paidMicros - summary.pendingMicros);
  const todayEarningsMicros = account.role === 'creator'
    ? creatorEarningsTotal(id, "DATE(created_at)=DATE('now')")
    : 0;
  const todayUsers = account.role === 'creator'
    ? count("SELECT COUNT(DISTINCT s.viewer_hash) AS total FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1 AND DATE(s.qualified_at)=DATE('now')")
    : 0;
  const activity = Object.fromEntries(Object.keys(ACCOUNT_ACTIVITY_QUERIES).map(section => [section, accountActivity(section, id)]));
  res.json({ account, profile, summary, todayEarningsMicros, todayUsers, ...activity, listLimit: 100 });
});
app.get('/api/admin/users/:id/activity/:section', requireAdmin, (req, res) => {
  if (!Object.hasOwn(ACCOUNT_ACTIVITY_QUERIES, req.params.section)) return res.status(404).json({ error: 'Activity section not found' });
  if (!store.db.prepare('SELECT id FROM users WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Account not found' });
  const offset = Number(req.query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) return res.status(400).json({ error: 'Invalid offset' });
  res.json({ records: accountActivity(req.params.section, req.params.id, 100, offset), limit: 100, offset });
});
app.get('/api/admin/creators/:id', requireAdmin, (req, res) => {
  const creator = store.db.prepare(`SELECT u.id,u.email,u.status,u.telegram_user_id AS telegramUserId,u.created_at AS createdAt,
    NULL AS storageQuotaBytes,
    COALESCE((SELECT SUM(f.size_bytes) FROM creator_files f WHERE f.owner_id=u.id),0)+COALESCE((SELECT SUM(v.file_size) FROM videos v WHERE v.owner_id=u.id AND v.status <> 'deleted'),0)+COALESCE((SELECT SUM(r.size_bytes) FROM creator_storage_reservations r WHERE r.creator_id=u.id),0) AS storageUsedBytes
    FROM users u LEFT JOIN creator_storage_limits l ON l.creator_id=u.id WHERE u.id=? AND u.role='creator'`).get(req.params.id);
  if (!creator) return res.status(404).json({ error: 'Creator not found' });
  const ranges = { today: "DATE('now','-1 day')", yesterday: "DATE('now','-2 day')", week: "DATE('now','-7 day')", month: "DATE('now','-30 day')" };
  const earningsFor = (where) => creatorEarningsTotal(creator.id, where);
  const viewsFor = (where) => Number(store.db.prepare(`SELECT COUNT(*) AS count FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1 AND ${where}`).get(creator.id).count);
  const usersFor = (where) => Number(store.db.prepare(`SELECT COUNT(DISTINCT s.viewer_hash) AS count FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=? AND s.counted=1 AND ${where}`).get(creator.id).count);
  const lifetimeViews = viewsFor('1=1');
  const minimumSeconds = Number(store.db.prepare('SELECT minimum_watch_seconds AS value FROM view_rules WHERE id=1').get()?.value || 5);
  const earningsLifetime = earningsFor('1=1');
  const paid = Number(store.db.prepare("SELECT COALESCE(SUM(amount_micros),0) AS amount FROM withdrawal_requests WHERE creator_id=? AND status='paid'").get(creator.id).amount);
  const available = creatorBalance(creator.id);
  const files = store.db.prepare("SELECT id,original_name AS name,size_bytes AS sizeBytes,created_at AS createdAt,'file' AS status FROM creator_files WHERE owner_id=? UNION ALL SELECT id,title AS name,COALESCE(file_size,0) AS sizeBytes,created_at AS createdAt,status FROM videos WHERE owner_id=? AND status <> 'deleted' ORDER BY createdAt DESC LIMIT 12").all(creator.id, creator.id);
  const payouts = store.db.prepare("SELECT id,amount_micros AS amountMicros,currency,method,status,requested_at AS requestedAt,paid_at AS paidAt FROM withdrawal_requests WHERE creator_id=? ORDER BY requested_at DESC LIMIT 12").all(creator.id);
  const views = { today: viewsFor(`DATE(s.qualified_at) >= ${ranges.today}`), week: viewsFor(`DATE(s.qualified_at) >= ${ranges.week}`), month: viewsFor(`DATE(s.qualified_at) >= ${ranges.month}`), lifetime: lifetimeViews };
  const earningsMicros = { today: earningsFor(`DATE(created_at) >= ${ranges.today}`), yesterday: earningsFor("DATE(created_at)=DATE('now','-1 day')"), week: earningsFor(`DATE(created_at) >= ${ranges.week}`), month: earningsFor(`DATE(created_at) >= ${ranges.month}`), lifetime: earningsLifetime, available, paid };
  const activeUsers = { today: usersFor(`DATE(s.qualified_at) >= ${ranges.today}`), week: usersFor(`DATE(s.qualified_at) >= ${ranges.week}`), month: usersFor(`DATE(s.qualified_at) >= ${ranges.month}`), lifetime: usersFor('1=1') };
  const watchMinutes = Object.fromEntries(Object.entries(views).map(([key, value]) => [key, Math.round(value * minimumSeconds / 60)]));
  res.json({ creator, metrics: { views, earningsMicros, activeUsers, watchMinutes }, files, payouts });
});
app.put('/api/admin/creators/:id', requireAdmin, (req, res) => {
  const creator = store.db.prepare("SELECT id,email,status,telegram_user_id AS telegramUserId,created_at AS createdAt FROM users WHERE id=? AND role='creator'").get(req.params.id);
  if (!creator) return res.status(404).json({ error: 'Creator not found' });
  const email = String(req.body?.email ?? creator.email).trim();
  const telegramUserId = String(req.body?.telegramUserId ?? creator.telegramUserId ?? '').trim() || null;
  const status = String(req.body?.status ?? creator.status);
  if (!email || !email.includes('@') || !['active','suspended'].includes(status)) return res.status(400).json({ error: 'Valid email and status are required' });
  const editProfile = ['displayName','bio','avatarUrl','brandColor'].some(key => Object.hasOwn(req.body || {}, key));
  const displayName = sanitizeInput(req.body?.displayName).slice(0, 80);
  const bio = sanitizeInput(req.body?.bio).slice(0, 280);
  const avatarUrl = sanitizeInput(req.body?.avatarUrl).slice(0, 500) || null;
  const brandColor = String(req.body?.brandColor || '#2563eb').trim();
  if (editProfile && !/^#[0-9a-f]{6}$/i.test(brandColor)) return res.status(400).json({ error: 'Brand color must be a six-digit hex color' });
  try {
    store.db.exec('BEGIN');
    store.db.prepare("UPDATE users SET email=?,telegram_user_id=?,status=? WHERE id=? AND role='creator'").run(email, telegramUserId, status, req.params.id);
    if (editProfile) {
      ensureCreatorProfile(req.params.id);
      store.db.prepare('UPDATE creator_profiles SET display_name=?,bio=?,avatar_url=?,brand_color=?,updated_at=? WHERE creator_id=?').run(displayName, bio, avatarUrl, brandColor, store.now(), req.params.id);
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    if (String(error.message).includes('UNIQUE')) return res.status(409).json({ error: 'That email is already in use' });
    throw error;
  }
  res.json({ creator: store.db.prepare('SELECT id,email,status,telegram_user_id AS telegramUserId,created_at AS createdAt FROM users WHERE id=?').get(req.params.id) });
});
app.put('/api/admin/users/:id', requireAdmin, (req, res) => {
  const status = String(req.body?.status || '');
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'Invalid user status' });
  const result = store.db.prepare("UPDATE users SET status=? WHERE id=? AND role='creator'").run(status, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Creator not found' });
  res.json({ user: store.db.prepare('SELECT id,email,role,status,telegram_user_id AS telegramUserId,created_at AS createdAt FROM users WHERE id=?').get(req.params.id) });
});
app.put('/api/admin/users/:id/storage-limit', requireAdmin, (req, res) => {
  const creator = store.db.prepare("SELECT id FROM users WHERE id=? AND role='creator'").get(req.params.id);
  if (!creator) return res.status(404).json({ error: 'Creator not found' });
  store.db.prepare('DELETE FROM creator_storage_limits WHERE creator_id=?').run(creator.id);
  res.json({ creatorId: creator.id, quotaBytes: null, unlimited: true });
});
app.get('/api/admin/videos', requireAdmin, (req, res) => res.json({ videos: store.db.prepare(`
  SELECT v.id,v.title,v.status,v.playback_status AS playbackStatus,v.playback_error AS playbackError,v.owner_id AS ownerId,v.file_size AS fileSize,v.created_at AS createdAt,
    v.processing_status AS processingStatus,v.copyright_status AS copyrightStatus,v.approval_status AS approvalStatus,v.visibility,
    v.processing_stage AS processingStage,v.processing_attempts AS processingAttempts,v.cdn_verified_at AS cdnVerifiedAt,
    v.approved_at AS approvedAt,v.rejected_at AS rejectedAt,v.rejection_reason AS rejectionReason,v.thumbnail_url AS thumbnailUrl,
    u.email AS ownerEmail,
    u.telegram_user_id AS ownerTelegramUserId,
    COALESCE((SELECT be.bot_name FROM bot_events be WHERE be.video_id=v.id ORDER BY be.created_at DESC LIMIT 1),
      CASE WHEN v.owner_id IS NULL THEN 'Bot upload' ELSE 'Creator dashboard' END) AS uploadSource,
    (SELECT be.event_type FROM bot_events be WHERE be.video_id=v.id ORDER BY be.created_at DESC LIMIT 1) AS uploadEventType,
    COALESCE(SUM(CASE WHEN s.counted = 1 THEN 1 ELSE 0 END),0) AS eligibleViews
  FROM videos v
  LEFT JOIN users u ON u.id=v.owner_id
  LEFT JOIN creator_links l ON l.video_id = v.id
  LEFT JOIN view_sessions s ON s.link_id = l.id
  GROUP BY v.id
  ORDER BY v.created_at DESC
`).all() }));

app.post('/api/admin/videos/:id/approve', requireAdmin, (req, res) => {
  const video = videoLifecycle(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  if (video.approval_status === 'rejected') return res.status(409).json({ error: 'Rejected videos must be reviewed before approval' });
  const now = store.now();
  store.db.prepare("UPDATE videos SET approval_status='approved',copyright_status=CASE WHEN copyright_status='rejected' THEN 'pending' ELSE 'approved' END,approved_at=?,rejected_at=NULL,rejection_reason=NULL,visibility=CASE WHEN processing_status='completed' AND cdn_verified_at IS NOT NULL THEN 'visible' ELSE 'hidden' END WHERE id=?").run(now, video.id);
  const updated = finalizeVideoVisibility(video.id);
  res.json({ video: updated, playable: playbackReady(updated), state: publicVideoState(updated) });
});

app.post('/api/admin/videos/:id/reject', requireAdmin, (req, res) => {
  const video = videoLifecycle(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const reason = sanitizeInput(req.body?.reason || req.body?.rejectionReason || 'Video rejected by administrator').slice(0, 2000);
  const now = store.now();
  store.db.prepare("UPDATE videos SET approval_status='rejected',visibility='hidden',rejected_at=?,rejection_reason=? WHERE id=?").run(now, reason, video.id);
  notifyVideo(video.id, 'video_rejected', { reason });
  const updated = videoLifecycle(video.id);
  res.json({ video: updated, playable: false, state: publicVideoState(updated) });
});
app.get('/api/admin/bot-events', requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 500);
  res.json({ events: store.db.prepare(`SELECT e.id,e.user_id AS userId,u.email,e.bot_name AS botName,e.event_type AS eventType,e.external_id AS externalId,e.video_id AS videoId,e.status,e.error,e.created_at AS createdAt FROM bot_events e LEFT JOIN users u ON u.id=e.user_id ORDER BY e.created_at DESC LIMIT ?`).all(limit) });
});
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(req.query.start || '');
  const endDate = String(req.query.end || '');
  if ((startDate || endDate) && (!datePattern.test(startDate) || !datePattern.test(endDate) || startDate > endDate)) {
    return res.status(400).json({ error: 'Provide a valid start and end date in YYYY-MM-DD format' });
  }
  const dateFilter = startDate ? ' AND DATE(s.qualified_at) BETWEEN ? AND ?' : '';
  const dateParams = startDate ? [startDate, endDate] : [];
  const creators = store.db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='creator'").get().count;
  const users = store.db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  const videos = store.db.prepare('SELECT COUNT(*) AS count FROM videos').get().count;
  const qualifiedViews = store.db.prepare(`SELECT COUNT(*) AS count FROM view_sessions s WHERE s.counted=1 AND s.qualified_at IS NOT NULL${dateFilter}`).get(...dateParams).count;
  const directEarningsMicros = store.db.prepare(`SELECT COALESCE(SUM(e.amount_micros),0) AS amount FROM earnings e${startDate ? ' WHERE DATE(e.created_at) BETWEEN ? AND ?' : ''}`).get(...dateParams).amount;
  const referralEarningsMicros = store.db.prepare(`SELECT COALESCE(SUM(r.amount_micros),0) AS amount FROM referral_earnings r${startDate ? ' WHERE DATE(r.created_at) BETWEEN ? AND ?' : ''}`).get(...dateParams).amount;
  const adjustmentEarningsMicros = store.db.prepare(`SELECT COALESCE(SUM(a.amount_micros),0) AS amount FROM admin_earning_adjustments a${startDate ? ' WHERE DATE(a.created_at) BETWEEN ? AND ?' : ''}`).get(...dateParams).amount;
  const earningsMicros = Number(directEarningsMicros || 0) + Number(referralEarningsMicros || 0) + Number(adjustmentEarningsMicros || 0);
  const pendingWithdrawals = store.db.prepare("SELECT COUNT(*) AS count FROM withdrawal_requests WHERE status='pending'").get().count;
  const dailyActivityRows = store.db.prepare(`
    SELECT DATE(s.qualified_at) AS date, COUNT(s.id) AS qualifiedViews,
      COALESCE(SUM(e.amount_micros),0) AS earningsMicros, COUNT(DISTINCT l.creator_id) AS activeCreators
    FROM view_sessions s
    JOIN creator_links l ON l.id=s.link_id
    LEFT JOIN earnings e ON e.view_id=s.id
    WHERE s.counted=1 AND s.qualified_at IS NOT NULL${dateFilter}
    GROUP BY DATE(s.qualified_at) ORDER BY DATE(s.qualified_at) DESC
  `).all(...dateParams);
  const referralDaily = store.db.prepare(`SELECT DATE(created_at) AS date, COALESCE(SUM(amount_micros),0) AS earningsMicros FROM referral_earnings${startDate ? ' WHERE DATE(created_at) BETWEEN ? AND ?' : ''} GROUP BY DATE(created_at)`).all(...dateParams);
  const adjustmentDaily = store.db.prepare(`SELECT DATE(created_at) AS date, COALESCE(SUM(amount_micros),0) AS earningsMicros FROM admin_earning_adjustments${startDate ? ' WHERE DATE(created_at) BETWEEN ? AND ?' : ''} GROUP BY DATE(created_at)`).all(...dateParams);
  const dailyByDate = new Map(dailyActivityRows.map(row => [row.date, row]));
  for (const row of referralDaily) {
    if (!dailyByDate.has(row.date)) dailyByDate.set(row.date, { date: row.date, qualifiedViews: 0, earningsMicros: 0, activeCreators: 0 });
    dailyByDate.get(row.date).earningsMicros = Number(dailyByDate.get(row.date).earningsMicros || 0) + Number(row.earningsMicros || 0);
  }
  for (const row of adjustmentDaily) {
    if (!dailyByDate.has(row.date)) dailyByDate.set(row.date, { date: row.date, qualifiedViews: 0, earningsMicros: 0, activeCreators: 0 });
    dailyByDate.get(row.date).earningsMicros = Number(dailyByDate.get(row.date).earningsMicros || 0) + Number(row.earningsMicros || 0);
  }
  const dailyActivity = [...dailyByDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  const recentCreators = store.db.prepare(`
    SELECT u.id,u.email,u.created_at AS createdAt,
      (SELECT COUNT(*) FROM videos v WHERE v.owner_id=u.id) AS videos,
      (SELECT COUNT(*) FROM view_sessions s JOIN creator_links l ON l.id=s.link_id WHERE l.creator_id=u.id AND s.counted=1) AS qualifiedViews,
      (SELECT COALESCE(SUM(e.amount_micros),0) FROM earnings e WHERE e.creator_id=u.id AND DATE(e.created_at)=DATE('now'))
        + (SELECT COALESCE(SUM(a.amount_micros),0) FROM admin_earning_adjustments a WHERE a.creator_id=u.id AND DATE(a.created_at)=DATE('now')) AS todayEarningsMicros,
      (SELECT COALESCE(SUM(e.amount_micros),0) FROM earnings e WHERE e.creator_id=u.id)
        + (SELECT COALESCE(SUM(r.amount_micros),0) FROM referral_earnings r WHERE r.source_creator_id=u.id)
        + (SELECT COALESCE(SUM(a.amount_micros),0) FROM admin_earning_adjustments a WHERE a.creator_id=u.id) AS earningsMicros
    FROM users u WHERE u.role='creator' ORDER BY u.created_at DESC LIMIT 20
  `).all();
  res.json({ users, creators, videos, qualifiedViews, earningsMicros, pendingWithdrawals, dailyActivity, recentCreators, updatedAt: store.now() });
});
app.get('/api/admin/views', requireAdmin, (req, res) => {
  const requestedLimit = Number(req.query.limit || 100);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 100;
  const views = store.db.prepare(`
    SELECT s.id, v.title, u.email AS creatorEmail, s.country, s.counted,
      s.started_at AS startedAt, s.qualified_at AS qualifiedAt,
      COALESCE(e.cpm_cents, 0) AS cpmCents,
      COALESCE(e.amount_micros, 0) AS amountMicros
    FROM view_sessions s
    JOIN creator_links l ON l.id = s.link_id
    JOIN videos v ON v.id = l.video_id
    JOIN users u ON u.id = l.creator_id
    LEFT JOIN earnings e ON e.view_id = s.id
    ORDER BY s.started_at DESC
    LIMIT ${limit}
  `).all();
  res.json({ views });
});

// Admin-only count adjustments are represented as auditable view sessions so
// every existing analytics screen sees the same total. They never create
// earnings automatically; normal qualified-view revenue remains tied to real
// playback qualification or the existing per-session moderation endpoint.
app.get('/api/admin/videos/:id/views-adjustments', requireAdmin, (req, res) => {
  const video = store.db.prepare('SELECT id FROM videos WHERE id=? AND status<>\'deleted\'').get(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const adjustments = store.db.prepare(`
    SELECT a.id,a.delta,a.reason,a.admin_user_id AS adminUserId,a.created_at AS createdAt,
      COUNT(CASE WHEN s.counted=1 THEN 1 END) AS activeSessions
    FROM admin_view_adjustments a
    LEFT JOIN view_sessions s ON s.admin_adjustment_id=a.id
    WHERE a.video_id=?
    GROUP BY a.id
    ORDER BY a.created_at DESC
  `).all(req.params.id);
  const totals = store.db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN s.counted=1 AND s.admin_adjustment_id IS NOT NULL THEN 1 ELSE 0 END) AS adjusted
    FROM view_sessions s JOIN creator_links l ON l.id=s.link_id
    WHERE l.video_id=? AND s.counted=1
  `).get(req.params.id);
  res.json({ videoId: req.params.id, totalViews: Number(totals?.total || 0), adjustedViews: Number(totals?.adjusted || 0), adjustments });
});

app.post('/api/admin/videos/:id/views-adjustment', requireAdmin, (req, res) => {
  const video = store.db.prepare('SELECT id,owner_id AS ownerId FROM videos WHERE id=? AND status<>\'deleted\'').get(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const delta = Number(req.body?.delta);
  const target = req.body?.target === undefined || req.body?.target === null || req.body?.target === '' ? null : Number(req.body.target);
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!reason) return res.status(400).json({ error: 'A reason is required for every admin view adjustment' });
  if (target !== null && (!Number.isSafeInteger(target) || target < 0)) return res.status(400).json({ error: 'target must be a non-negative whole number' });
  if (target === null && (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 100000)) return res.status(400).json({ error: 'delta must be a non-zero whole number between -100000 and 100000' });

  const link = store.db.prepare('SELECT id FROM creator_links WHERE video_id=? ORDER BY canonical DESC,created_at ASC LIMIT 1').get(video.id);
  if (!link) return res.status(409).json({ error: 'This video has no creator link to attach views to' });
  const current = Number(store.db.prepare('SELECT COUNT(*) AS total FROM view_sessions WHERE link_id=? AND counted=1').get(link.id).total || 0);
  const natural = Number(store.db.prepare('SELECT COUNT(*) AS total FROM view_sessions WHERE link_id=? AND counted=1 AND admin_adjustment_id IS NULL').get(link.id).total || 0);
  const appliedDelta = target === null ? delta : target - current;
  if (appliedDelta === 0) return res.json({ videoId: video.id, totalViews: current, adjusted: 0, message: 'View count is already at the requested value' });
  if (!Number.isSafeInteger(appliedDelta) || Math.abs(appliedDelta) > 100000) return res.status(400).json({ error: 'The requested adjustment must be between -100000 and 100000 views' });
  if (target !== null && target < natural) return res.status(409).json({ error: `Target cannot be below the ${natural} real qualified views already recorded`, realViews: natural, totalViews: current });

  const adjustmentId = store.id();
  const timestamp = store.now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.prepare('INSERT INTO admin_view_adjustments (id,video_id,admin_user_id,delta,reason,created_at) VALUES (?,?,?,?,?,?)').run(adjustmentId, video.id, req.user?.id || null, appliedDelta, reason, timestamp);
    if (appliedDelta > 0) {
      const insert = store.db.prepare(`INSERT INTO view_sessions (id,link_id,viewer_user_id,viewer_hash,ip_hash,view_token_hash,country,started_at,qualified_at,counted,admin_adjustment_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (let index = 0; index < appliedDelta; index += 1) {
        const marker = `admin:${adjustmentId}:${index}`;
        insert.run(store.id(), link.id, null, marker, marker, null, 'ZZ', timestamp, timestamp, 1, adjustmentId);
      }
    } else {
      const sessions = store.db.prepare(`SELECT s.id FROM view_sessions s
        WHERE s.link_id=? AND s.counted=1 AND s.admin_adjustment_id IS NOT NULL
        ORDER BY s.qualified_at DESC LIMIT ?`).all(link.id, Math.abs(appliedDelta));
      if (sessions.length < Math.abs(appliedDelta)) throw new Error('The requested reduction exceeds adjustable admin views');
      const disable = store.db.prepare('UPDATE view_sessions SET counted=0 WHERE id=?');
      for (const session of sessions) disable.run(session.id);
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    if (String(error.message).includes('exceeds adjustable')) return res.status(409).json({ error: error.message, totalViews: current });
    throw error;
  }
  const totalViews = Number(store.db.prepare('SELECT COUNT(*) AS total FROM view_sessions WHERE link_id=? AND counted=1').get(link.id).total || 0);
  res.json({ videoId: video.id, adjustmentId, adjusted: appliedDelta, totalViews, earningsAffected: false, reason });
});
app.get('/api/admin/traffic', requireAdmin, (req, res) => {
  const startDate = String(req.query.start || '');
  const endDate = String(req.query.end || '');
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(startDate) || !datePattern.test(endDate) || startDate > endDate) {
    return res.status(400).json({ error: 'Provide a valid start and end date in YYYY-MM-DD format' });
  }
  const dateFilter = 'DATE(s.started_at) BETWEEN ? AND ?';
  const total = store.db.prepare(`SELECT COUNT(*) AS sessions, COUNT(DISTINCT ip_hash) AS uniqueIps, SUM(CASE WHEN counted=1 THEN 1 ELSE 0 END) AS qualified FROM view_sessions s WHERE ${dateFilter}`).get(startDate, endDate);
  const dailyActivity = store.db.prepare(`
    SELECT DATE(s.started_at) AS date, COUNT(*) AS sessions,
      SUM(CASE WHEN counted=1 THEN 1 ELSE 0 END) AS qualified,
      COUNT(DISTINCT ip_hash) AS uniqueIps
    FROM view_sessions s WHERE ${dateFilter}
    GROUP BY DATE(s.started_at) ORDER BY DATE(s.started_at) DESC
  `).all(startDate, endDate);
  res.json({
    sessions: Number(total.sessions || 0),
    qualified: Number(total.qualified || 0),
    uniqueIps: Number(total.uniqueIps || 0),
    filtered: Number(total.sessions || 0) - Number(total.qualified || 0),
    dailyActivity: dailyActivity.map(row => ({ ...row, sessions: Number(row.sessions), qualified: Number(row.qualified || 0), uniqueIps: Number(row.uniqueIps) })),
    updatedAt: store.now(),
  });
});
app.put('/api/admin/views/:id', requireAdmin, (req, res) => {
  const counted = req.body?.counted === true || req.body?.counted === 1 || req.body?.counted === '1';
  const session = store.db.prepare('SELECT * FROM view_sessions WHERE id=?').get(req.params.id);
  if (!session) return res.status(404).json({ error: 'View session not found' });
  const rules = store.db.prepare('SELECT minimum_watch_seconds AS minimumWatchSeconds FROM view_rules WHERE id=1').get();
  const elapsed = (Date.now() - Date.parse(session.started_at)) / 1000;
  if (counted && elapsed < rules.minimumWatchSeconds) return res.status(400).json({ error: `View must reach ${rules.minimumWatchSeconds} seconds before approval` });
  if (counted) {
    const eligibilityRules = store.db.prepare('SELECT eligible_percent FROM view_rules WHERE id=1').get();
    if (!eligibleViewForRules(session, eligibilityRules)) {
      return res.status(409).json({ error: 'This view falls outside the configured eligible-view percentage' });
    }
    const cap = store.db.prepare('SELECT max_views_per_ip_24h AS maxViews FROM view_rules WHERE id=1').get().maxViews;
    const recent = store.db.prepare("SELECT COUNT(*) AS count FROM view_sessions WHERE link_id=? AND ip_hash=? AND id<>? AND started_at>=datetime('now','-24 hours') AND counted=1").get(session.link_id, session.ip_hash, session.id);
    if (recent.count >= cap) return res.status(409).json({ error: 'This IP has reached the eligible-view limit for this link in the last 24 hours' });
  }
  const timestamp = store.now();
  store.db.exec('BEGIN');
  try {
    if (!counted) {
      store.db.prepare('DELETE FROM earnings WHERE view_id=?').run(session.id);
      store.db.prepare('DELETE FROM referral_earnings WHERE view_id=?').run(session.id);
      store.db.prepare('UPDATE view_sessions SET counted=0,qualified_at=COALESCE(qualified_at,?) WHERE id=?').run(timestamp, session.id);
    } else {
      const link = store.db.prepare('SELECT creator_id,video_id FROM creator_links WHERE id=?').get(session.link_id);
      const owner = store.db.prepare('SELECT owner_id AS ownerId FROM videos WHERE id=?').get(link.video_id);
      const cpmCents = globalCpmCents();
      const grossAmountMicros = cpmCents * 10;
      const referralPercent = Math.max(0, Math.min(100, Number(process.env.REFERRAL_PERCENT || 5)));
      const referralAmountMicros = owner?.ownerId && owner.ownerId !== link.creator_id ? Math.floor(grossAmountMicros * referralPercent / 100) : 0;
      const amountMicros = grossAmountMicros - referralAmountMicros;
      store.db.prepare('UPDATE view_sessions SET counted=1,qualified_at=COALESCE(qualified_at,?) WHERE id=?').run(timestamp, session.id);
      if (amountMicros > 0) {
        store.db.prepare('INSERT OR REPLACE INTO earnings (id,creator_id,link_id,view_id,country,cpm_cents,amount_micros,created_at) VALUES (?,?,?,?,?,?,?,COALESCE((SELECT created_at FROM earnings WHERE view_id=?),?))').run(store.id(), link.creator_id, session.link_id, session.id, session.country, cpmCents, amountMicros, session.id, timestamp);
      } else store.db.prepare('DELETE FROM earnings WHERE view_id=?').run(session.id);
      store.db.prepare('DELETE FROM referral_earnings WHERE view_id=?').run(session.id);
      if (referralAmountMicros > 0) store.db.prepare('INSERT INTO referral_earnings (id,source_creator_id,importing_creator_id,video_id,link_id,view_id,percentage,amount_micros,country,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(store.id(), owner.ownerId, link.creator_id, link.video_id, session.link_id, session.id, referralPercent, referralAmountMicros, session.country, timestamp);
    }
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  res.json({ counted });
});
app.delete('/api/admin/videos/:id', requireAdmin, async (req, res) => {
  if (!/^[a-f0-9-]+$/i.test(req.params.id)) return res.status(400).json({ error: 'Invalid video ID' });
  try {
    await bunny.deleteVideo(req.params.id);
    store.db.prepare('DELETE FROM videos WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (error) { res.status(502).json({ error: 'Unable to delete video from storage' }); }
});
app.get('/api/admin/subscriptions', requireAdmin, (req, res) => res.json({ subscriptions: store.db.prepare('SELECT * FROM subscriptions ORDER BY created_at DESC').all() }));
app.get('/api/admin/payments', requireAdmin, (req, res) => res.json({ payments: store.db.prepare('SELECT * FROM payments ORDER BY created_at DESC').all() }));
app.post('/api/admin/subscriptions/:id/cancel', requireAdmin, async (req, res) => {
  const subscription = store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(req.params.id);
  if (!subscription) return res.status(404).json({ error: 'Subscription not found' });
  if (!['pending', 'active'].includes(subscription.status)) return res.status(409).json({ error: `Subscription is already ${subscription.status}` });
  try {
    if (subscription.provider_subscription_id) {
      if (!razorpayConfigured()) return res.status(503).json({ error: 'Razorpay is not configured on the server' });
      await axios.post(`https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscription.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: 1 }, { auth: razorpayAuth() });
    }
    const cancelledAt = store.now();
    store.db.prepare("UPDATE subscriptions SET status='cancelled',cancelled_at=?,renews_at=NULL WHERE id=?").run(cancelledAt, subscription.id);
    res.json({ cancelled: true, subscriptionId: subscription.id });
  } catch (error) {
    console.error('Admin subscription cancellation failed:', error.response?.data || error.message);
    res.status(502).json({ error: 'Unable to cancel subscription with payment provider' });
  }
});
app.post('/api/admin/payments/:id/refund', requireAdmin, async (req, res) => {
  const payment = store.db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });
  if (payment.status !== 'paid') return res.status(409).json({ error: `Payment is ${payment.status}, not refundable` });
  if (payment.provider !== 'razorpay' || !payment.provider_payment_id || !razorpayConfigured()) return res.status(503).json({ error: 'Razorpay refund is not configured for this payment' });
  try {
    await axios.post(`https://api.razorpay.com/v1/payments/${encodeURIComponent(payment.provider_payment_id)}/refund`, {}, { auth: razorpayAuth() });
    const timestamp = store.now();
    store.db.prepare("UPDATE payments SET status='refunded',updated_at=? WHERE id=?").run(timestamp, payment.id);
    if (payment.subscription_id) store.db.prepare("UPDATE subscriptions SET status='refunded',renews_at=NULL WHERE id=? AND status IN ('pending','active','cancelled')").run(payment.subscription_id);
    res.json({ refunded: true, paymentId: payment.id });
  } catch (error) {
    console.error('Admin payment refund failed:', error.response?.data || error.message);
    res.status(502).json({ error: 'Unable to refund payment with provider' });
  }
});
app.get('/api/admin/plans', requireAdmin, (req, res) => res.json({ plans: store.db.prepare('SELECT id,name,price_minor AS priceMinor,currency,duration_days AS durationDays,video_ads_removed AS videoAdsRemoved,all_ads_removed AS allAdsRemoved,recurring,active FROM subscription_plans ORDER BY price_minor').all() }));
app.put('/api/admin/plans/:id', requireAdmin, (req, res) => {
  const priceMinor = Number(req.body?.priceMinor);
  const active = Number(req.body?.active);
  if (!Number.isSafeInteger(priceMinor) || priceMinor < 0 || ![0, 1].includes(active)) return res.status(400).json({ error: 'Invalid plan price or active state' });
  const result = store.db.prepare('UPDATE subscription_plans SET price_minor=?,active=? WHERE id=?').run(priceMinor, active, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Plan not found' });
  res.json({ plan: store.db.prepare('SELECT id,name,price_minor AS priceMinor,currency,duration_days AS durationDays,video_ads_removed AS videoAdsRemoved,all_ads_removed AS allAdsRemoved,recurring,active FROM subscription_plans WHERE id=?').get(req.params.id) });
});
app.get('/api/admin/withdrawals', requireAdmin, (req, res) => res.json({ withdrawals: store.db.prepare('SELECT w.id,w.creator_id AS creatorId,u.email,w.amount_micros AS amountMicros,w.currency,w.method,w.payout_account AS payoutAccount,w.status,w.note,w.requested_at AS requestedAt,w.reviewed_at AS reviewedAt,w.paid_at AS paidAt FROM withdrawal_requests w JOIN users u ON u.id=w.creator_id ORDER BY w.requested_at DESC').all() }));
app.get('/api/admin/tickets', requireAdmin, (req, res) => {
  const tickets = store.db.prepare('SELECT t.id,t.user_id AS userId,u.email,t.subject,t.message,t.status,t.admin_note AS adminNote,t.created_at AS createdAt,t.updated_at AS updatedAt FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC').all().map(withSupportMessages);
  res.json({ tickets });
});
app.put('/api/admin/tickets/:id', requireAdmin, (req, res) => {
  const status = String(req.body?.status || '');
  if (!['open', 'in_progress', 'resolved', 'closed'].includes(status)) return res.status(400).json({ error: 'Invalid ticket status' });
  const adminNote = sanitizeInput(req.body?.adminNote);
  const current = store.db.prepare('SELECT id,admin_note AS adminNote FROM support_tickets WHERE id=?').get(req.params.id);
  if (!current) return res.status(404).json({ error: 'Ticket not found' });
  const updatedAt = store.now();
  store.db.prepare('UPDATE support_tickets SET status=?,admin_note=?,updated_at=? WHERE id=?').run(status, adminNote || null, updatedAt, req.params.id);
  const latest = store.db.prepare("SELECT message FROM support_messages WHERE ticket_id=? AND author_type='admin' ORDER BY created_at DESC,id DESC LIMIT 1").get(req.params.id);
  if (adminNote && (!latest || latest.message !== adminNote)) {
    store.db.prepare('INSERT INTO support_messages (id,ticket_id,author_type,message,created_at) VALUES (?,?,?,?,?)').run(store.id(), req.params.id, 'admin', adminNote, updatedAt);
  }
  res.json({ updated: true });
});
app.get('/api/admin/reports', requireAdmin, (req, res) => res.json({ reports: store.db.prepare('SELECT id,reporter_name AS reporterName,reporter_email AS reporterEmail,video_id AS videoId,video_url AS videoUrl,reason,status,admin_note AS adminNote,created_at AS createdAt,updated_at AS updatedAt FROM dmca_reports ORDER BY created_at DESC').all() }));
app.put('/api/admin/reports/:id', requireAdmin, (req, res) => {
  const status = String(req.body?.status || '');
  if (!['open', 'in_review', 'resolved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid report status' });
  const result = store.db.prepare('UPDATE dmca_reports SET status=?,admin_note=?,updated_at=? WHERE id=?').run(status, sanitizeInput(req.body?.adminNote), store.now(), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Report not found' });
  res.json({ updated: true });
});
app.get('/api/admin/contact', requireAdmin, (req, res) => res.json({ messages: store.db.prepare('SELECT id,name,email,subject,message,status,created_at AS createdAt,updated_at AS updatedAt FROM contact_messages ORDER BY created_at DESC').all() }));
app.put('/api/admin/contact/:id', requireAdmin, (req, res) => {
  const status = String(req.body?.status || '');
  if (!['open', 'in_progress', 'resolved', 'closed'].includes(status)) return res.status(400).json({ error: 'Invalid contact status' });
  const result = store.db.prepare('UPDATE contact_messages SET status=?,updated_at=? WHERE id=?').run(status, store.now(), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Contact message not found' });
  res.json({ updated: true });
});
app.get('/api/admin/events', requireAdmin, (req, res) => res.json({ events: store.db.prepare('SELECT id,title,description,starts_at AS startsAt,ends_at AS endsAt,reward_note AS rewardNote,active,created_at AS createdAt,updated_at AS updatedAt FROM platform_events ORDER BY created_at DESC').all() }));
app.post('/api/admin/events', requireAdmin, (req, res) => {
  const title = sanitizeInput(req.body?.title);
  const description = sanitizeInput(req.body?.description);
  if (!title || !description) return res.status(400).json({ error: 'Event title and description are required' });
  const timestamp = store.now();
  const id = store.id();
  store.db.prepare('INSERT INTO platform_events (id,title,description,starts_at,ends_at,reward_note,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, title, description, req.body?.startsAt || null, req.body?.endsAt || null, sanitizeInput(req.body?.rewardNote), Number(req.body?.active) === 0 ? 0 : 1, timestamp, timestamp);
  res.status(201).json({ event: store.db.prepare('SELECT id,title,description,starts_at AS startsAt,ends_at AS endsAt,reward_note AS rewardNote,active FROM platform_events WHERE id=?').get(id) });
});
app.put('/api/admin/events/:id', requireAdmin, (req, res) => {
  const active = Number(req.body?.active);
  if (![0, 1].includes(active)) return res.status(400).json({ error: 'Invalid event active state' });
  const result = store.db.prepare('UPDATE platform_events SET active=?,updated_at=? WHERE id=?').run(active, store.now(), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Event not found' });
  res.json({ updated: true });
});
app.delete('/api/admin/tickets/:id', requireAdmin, (req, res) => {
  const result = store.db.prepare('DELETE FROM support_tickets WHERE id=?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Ticket not found' });
  res.json({ deleted: true });
});
app.get('/api/admin/milestones', requireAdmin, (req, res) => {
  const milestones = store.db.prepare('SELECT id,title,description,threshold_views AS thresholdViews,reward_note AS rewardNote,active,created_at AS createdAt,updated_at AS updatedAt FROM reward_milestones ORDER BY threshold_views').all();
  res.json({ milestones });
});
app.post('/api/admin/milestones', requireAdmin, (req, res) => {
  const title = sanitizeInput(req.body?.title);
  const description = String(req.body?.description || '').trim().slice(0, 2000);
  const rewardNote = String(req.body?.rewardNote || '').trim().slice(0, 1000);
  const thresholdViews = Number(req.body?.thresholdViews);
  if (!title || !description || !rewardNote || !Number.isSafeInteger(thresholdViews) || thresholdViews < 1) return res.status(400).json({ error: 'Title, description, reward details, and a positive whole-number view threshold are required' });
  const now = store.now();
  const milestone = { id: store.id(), title, description, rewardNote, thresholdViews, active: req.body?.active === 0 ? 0 : 1, createdAt: now, updatedAt: now };
  store.db.prepare('INSERT INTO reward_milestones (id,title,description,threshold_views,reward_note,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(milestone.id, milestone.title, milestone.description, milestone.thresholdViews, milestone.rewardNote, milestone.active, now, now);
  res.status(201).json({ milestone });
});
app.put('/api/admin/milestones/:id', requireAdmin, (req, res) => {
  const current = store.db.prepare('SELECT id FROM reward_milestones WHERE id=?').get(req.params.id);
  if (!current) return res.status(404).json({ error: 'Milestone not found' });
  const title = sanitizeInput(req.body?.title);
  const description = String(req.body?.description || '').trim().slice(0, 2000);
  const rewardNote = String(req.body?.rewardNote || '').trim().slice(0, 1000);
  const thresholdViews = Number(req.body?.thresholdViews);
  const active = Number(req.body?.active);
  if (!title || !description || !rewardNote || !Number.isSafeInteger(thresholdViews) || thresholdViews < 1 || ![0,1].includes(active)) return res.status(400).json({ error: 'Provide valid milestone details and active status' });
  store.db.prepare('UPDATE reward_milestones SET title=?,description=?,threshold_views=?,reward_note=?,active=?,updated_at=? WHERE id=?').run(title, description, thresholdViews, rewardNote, active, store.now(), current.id);
  res.json({ updated: true });
});
app.get('/api/admin/reward-claims', requireAdmin, (req, res) => {
  const claims = store.db.prepare('SELECT c.id,c.milestone_id AS milestoneId,c.creator_id AS creatorId,u.email AS creatorEmail,m.title AS milestoneTitle,m.threshold_views AS thresholdViews,m.reward_note AS rewardNote,c.status,c.creator_note AS creatorNote,c.admin_note AS adminNote,c.created_at AS createdAt,c.updated_at AS updatedAt FROM reward_claims c JOIN users u ON u.id=c.creator_id JOIN reward_milestones m ON m.id=c.milestone_id ORDER BY c.created_at DESC').all();
  res.json({ claims });
});
app.put('/api/admin/reward-claims/:id', requireAdmin, (req, res) => {
  const current = store.db.prepare('SELECT status FROM reward_claims WHERE id=?').get(req.params.id);
  if (!current) return res.status(404).json({ error: 'Reward claim not found' });
  const nextStatus = String(req.body?.status || '');
  const allowed = { claimed: ['approved', 'rejected'], approved: ['fulfilled', 'rejected'], rejected: [], fulfilled: [] };
  if (!allowed[current.status]?.includes(nextStatus)) return res.status(409).json({ error: `Cannot move a ${current.status} claim to ${nextStatus}` });
  const adminNote = String(req.body?.adminNote || '').trim().slice(0, 1000) || null;
  store.db.prepare('UPDATE reward_claims SET status=?,admin_note=?,updated_at=? WHERE id=?').run(nextStatus, adminNote, store.now(), req.params.id);
  res.json({ status: nextStatus });
});
app.get('/api/admin/settings', requireAdmin, (req, res) => res.json({ settings: { environment: process.env.NODE_ENV || 'development', domain: DOMAIN_URL, paymentProvider: process.env.PAYMENT_PROVIDER || 'not configured', bunnyConfigured: Boolean(process.env.BUNNY_CDN_HOST && (BUNNY_LOCAL_STORAGE || bunny.isDirectAdminStorage() || (process.env.BUNNY_STORAGE_PASSWORD && process.env.BUNNY_STORAGE_ZONE))), reputationChecksConfigured: Boolean(process.env.IPQUALITYSCORE_API_KEY), recurringPlansConfigured: Boolean(process.env.RAZORPAY_PLAN_MONTHLY && process.env.RAZORPAY_PLAN_PRIORITY) } }));
app.get('/api/admin/ads-txt', requireAdmin, (_req, res) => {
  res.json(store.db.prepare('SELECT content,updated_at AS updatedAt FROM ads_txt_content WHERE id=1').get());
});
app.put('/api/admin/ads-txt', requireAdmin, (req, res) => {
  if (typeof req.body?.content !== 'string') return res.status(400).json({ error: 'Content must be plain text' });
  if (Buffer.byteLength(req.body.content, 'utf8') > 65536) return res.status(413).json({ error: 'ads.txt content must be 64 KiB or smaller' });
  if (req.body.content.includes('\0')) return res.status(400).json({ error: 'Content cannot contain null characters' });
  const content = req.body.content.replace(/\r\n?/g, '\n');
  const updatedAt = store.now();
  store.db.prepare('UPDATE ads_txt_content SET content=?,updated_at=? WHERE id=1').run(content, updatedAt);
  res.json({ content, updatedAt });
});
app.put('/api/admin/withdrawals/:id', requireAdmin, (req, res) => {
  const requestedStatus = req.body?.status === undefined ? null : String(req.body.status || '');
  if (requestedStatus !== null && !['pending', 'approved', 'paid', 'rejected'].includes(requestedStatus)) return res.status(400).json({ error: 'Invalid withdrawal status' });
  const current = store.db.prepare('SELECT id,creator_id AS creatorId,amount_micros AS amountMicros,method,payout_account AS payoutAccount,status,note FROM withdrawal_requests WHERE id=?').get(req.params.id);
  if (!current) return res.status(404).json({ error: 'Withdrawal not found' });
  const editable = ['pending', 'approved'].includes(current.status);
  const hasAmount = req.body?.amountMicros !== undefined;
  const hasMethod = req.body?.method !== undefined;
  const hasPayoutAccount = req.body?.payoutAccount !== undefined;
  const hasNote = req.body?.note !== undefined;
  if (!editable && (hasAmount || hasMethod || hasPayoutAccount || hasNote)) return res.status(409).json({ error: `Cannot edit a ${current.status} withdrawal` });
  const status = requestedStatus || current.status;
  const allowed = { pending: ['pending', 'approved', 'rejected'], approved: ['approved', 'paid', 'rejected'], paid: ['paid'], rejected: ['rejected'] };
  if (!allowed[current.status].includes(status)) return res.status(409).json({ error: `Cannot move withdrawal from ${current.status} to ${status}` });
  const amountMicros = hasAmount ? Number(req.body.amountMicros) : Number(current.amountMicros);
  const method = hasMethod ? sanitizeInput(req.body.method) : current.method;
  const payoutAccount = hasPayoutAccount && typeof req.body.payoutAccount === 'string' ? req.body.payoutAccount.trim() : current.payoutAccount;
  const note = hasNote ? sanitizeInput(req.body.note) : current.note;
  const minimumMicros = Number(process.env.MIN_WITHDRAWAL_USD_MICROS || 10000000);
  if (editable && (!Number.isSafeInteger(amountMicros) || amountMicros < minimumMicros || !method)) return res.status(400).json({ error: 'Provide a valid payout amount above the configured minimum and payout method' });
  if (editable && (hasPayoutAccount || hasMethod || status === 'approved' || status === 'paid') && !validPayoutAccount(method, payoutAccount || '')) return res.status(400).json({ error: 'Provide a valid payout account before approving or paying this request' });
  if (editable && ['pending', 'approved'].includes(status)) {
    const earned = creatorEarningsTotal(current.creatorId);
    const reservedOther = Number(store.db.prepare("SELECT COALESCE(SUM(amount_micros),0) AS amount FROM withdrawal_requests WHERE creator_id=? AND status IN ('pending','approved','paid') AND id<>?").get(current.creatorId, current.id).amount);
    if (amountMicros > Math.max(0, earned - reservedOther)) return res.status(409).json({ error: 'Withdrawal exceeds the available creator balance', balanceMicros: Math.max(0, earned - reservedOther) });
  }
  const timestamp = store.now();
  store.db.prepare('UPDATE withdrawal_requests SET amount_micros=?,method=?,payout_account=?,status=?,note=?,reviewed_at=CASE WHEN ? IN (\'approved\',\'paid\',\'rejected\') THEN COALESCE(reviewed_at,?) ELSE reviewed_at END,paid_at=CASE WHEN ?=\'paid\' THEN COALESCE(paid_at,?) ELSE NULL END WHERE id=?').run(amountMicros, method, payoutAccount, status, note, status, timestamp, status, timestamp, req.params.id);
  res.json({ withdrawal: store.db.prepare('SELECT id,amount_micros AS amountMicros,currency,method,payout_account AS payoutAccount,status,note,requested_at AS requestedAt,reviewed_at AS reviewedAt,paid_at AS paidAt FROM withdrawal_requests WHERE id=?').get(req.params.id) });
});
app.post('/api/subscriptions/checkout', requireUser, async (req, res) => {
  const plan = store.db.prepare('SELECT * FROM subscription_plans WHERE id = ? AND active = 1').get(String(req.body?.planId || ''));
  if (!plan) return res.status(404).json({ error: 'Subscription plan not found' });
  if (!razorpayConfigured()) return res.status(503).json({ error: 'Razorpay is not configured on the server' });
  const providerPlanId = plan.recurring ? process.env[`RAZORPAY_PLAN_${plan.id.toUpperCase().replace('-', '_')}`] : null;
  if (plan.recurring && !providerPlanId) return res.status(503).json({ error: `Razorpay recurring plan is not configured for ${plan.id}` });
  try {
    const subscriptionId = store.id();
    store.db.prepare('INSERT INTO subscriptions (id,user_id,plan_id,status,created_at) VALUES (?,?,?,?,?)').run(subscriptionId, req.user.id, plan.id, 'pending', store.now());
    if (plan.recurring) {
      const response = await axios.post('https://api.razorpay.com/v1/subscriptions', { plan_id: providerPlanId, total_count: 120, customer_notify: 1, notes: { nightboxSubscriptionId: subscriptionId, userId: req.user.id } }, { auth: razorpayAuth() });
      store.db.prepare('UPDATE subscriptions SET provider_subscription_id=? WHERE id=?').run(response.data.id, subscriptionId);
      return res.status(201).json({ mode: 'subscription', subscriptionId, provider: response.data, keyId: process.env.RAZORPAY_KEY_ID });
    }
    const response = await axios.post('https://api.razorpay.com/v1/orders', { amount: plan.price_minor, currency: plan.currency, receipt: subscriptionId, notes: { nightboxSubscriptionId: subscriptionId, userId: req.user.id } }, { auth: razorpayAuth() });
    store.db.prepare('INSERT INTO payments (id,user_id,subscription_id,provider,provider_payment_id,amount_minor,currency,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(store.id(), req.user.id, subscriptionId, 'razorpay', response.data.id, plan.price_minor, plan.currency, 'created', store.now(), store.now());
    res.status(201).json({ mode: 'order', subscriptionId, order: response.data, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (error) {
    console.error('Razorpay checkout failed:', error.response?.data || error.message);
    res.status(502).json({ error: 'Unable to create payment with Razorpay' });
  }
});

app.post('/api/subscriptions/verify', requireUser, (req, res) => {
  const { subscriptionId, razorpayOrderId, razorpaySubscriptionId, razorpayPaymentId, razorpaySignature } = req.body || {};
  const subscription = store.db.prepare('SELECT * FROM subscriptions WHERE id=? AND user_id=?').get(subscriptionId, req.user.id);
  if (!subscription) return res.status(400).json({ error: 'Subscription not found' });
  if (razorpaySubscriptionId) {
    const valid = subscription.provider_subscription_id === razorpaySubscriptionId && signatureMatches(`${razorpayPaymentId}|${razorpaySubscriptionId}`, razorpaySignature, process.env.RAZORPAY_KEY_SECRET);
    if (!valid) return res.status(400).json({ error: 'Subscription payment verification failed' });
    res.json({ subscription: activateSubscription(subscriptionId, razorpayPaymentId, JSON.stringify(req.body)) });
    return;
  }
  const payment = store.db.prepare('SELECT * FROM payments WHERE provider_payment_id = ? AND user_id = ?').get(razorpayOrderId, req.user.id);
  if (!payment || payment.subscription_id !== subscriptionId || !signatureMatches(`${razorpayOrderId}|${razorpayPaymentId}`, razorpaySignature, process.env.RAZORPAY_KEY_SECRET)) return res.status(400).json({ error: 'Payment verification failed' });
  store.db.prepare('UPDATE payments SET provider_payment_id=?, updated_at=? WHERE id=?').run(razorpayPaymentId, store.now(), payment.id);
  res.json({ subscription: activateSubscription(subscriptionId, razorpayPaymentId, JSON.stringify(req.body)) });
});

app.post('/api/webhooks/razorpay', (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
  if (!signatureMatches(raw, req.headers['x-razorpay-signature'], process.env.RAZORPAY_WEBHOOK_SECRET)) return res.status(400).json({ error: 'Invalid webhook signature' });
  let event; try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid webhook payload' }); }
  const eventId = String(req.headers['x-razorpay-event-id'] || event.id || crypto.createHash('sha256').update(raw).digest('hex'));
  if (eventId) {
    const inserted = store.db.prepare('INSERT OR IGNORE INTO provider_events (id,provider,event_type,received_at,payload) VALUES (?,?,?,?,?)').run(eventId, 'razorpay', String(event.event || 'unknown'), store.now(), raw.toString('utf8'));
    if (!inserted.changes) return res.json({ received: true, duplicate: true });
  }
  const entity = event.payload?.payment?.entity || event.payload?.subscription?.entity;
  const paymentEntity = event.payload?.payment?.entity;
  const paymentId = paymentEntity?.id || entity?.payment_id || (event.event === 'payment.captured' ? entity?.id : null);
  const providerSubscriptionId = event.payload?.payment?.entity?.subscription_id || event.payload?.subscription?.entity?.id;
  const notedSubscriptionId = entity?.notes?.nightboxSubscriptionId || entity?.notes?.subscriptionId;
  const linkedSubscription = providerSubscriptionId ? store.db.prepare('SELECT id FROM subscriptions WHERE provider_subscription_id=?').get(String(providerSubscriptionId)) : null;
  const subscriptionId = notedSubscriptionId || linkedSubscription?.id;
  try {
    if (['payment.captured', 'subscription.charged'].includes(event.event) && subscriptionId) {
      activateSubscription(subscriptionId, paymentId, raw.toString('utf8'));
      upsertProviderPayment(subscriptionId, paymentId, entity, 'paid', raw.toString('utf8'));
    }
    if (event.event === 'payment.failed' && paymentId) {
      if (subscriptionId) upsertProviderPayment(subscriptionId, paymentId, entity, 'failed', raw.toString('utf8'));
      store.db.prepare("UPDATE payments SET status='failed', raw_event=?, updated_at=? WHERE provider_payment_id=?").run(raw.toString('utf8'), store.now(), paymentId);
      if (subscriptionId) store.db.prepare("UPDATE subscriptions SET status='failed', renews_at=NULL WHERE id=? AND status='pending'").run(subscriptionId);
    }
    if (event.event === 'refund.created' && paymentId) {
      if (subscriptionId) upsertProviderPayment(subscriptionId, paymentId, entity, 'refunded', raw.toString('utf8'));
      store.db.prepare("UPDATE payments SET status='refunded', raw_event=?, updated_at=? WHERE provider_payment_id=?").run(raw.toString('utf8'), store.now(), paymentId);
      if (subscriptionId) store.db.prepare("UPDATE subscriptions SET status='refunded', renews_at=NULL WHERE id=? AND status IN ('pending','active','cancelled')").run(subscriptionId);
    }
    if (['subscription.cancelled', 'subscription.completed'].includes(event.event) && subscriptionId) {
      const nextStatus = event.event === 'subscription.cancelled' ? 'cancelled' : 'expired';
      store.db.prepare('UPDATE subscriptions SET status=?,cancelled_at=COALESCE(cancelled_at,?),renews_at=NULL WHERE id=?').run(nextStatus, store.now(), subscriptionId);
    }
    res.json({ received: true });
  } catch (error) { console.error('Razorpay webhook handling failed:', error.message); res.status(500).json({ error: 'Webhook processing failed' }); }
});

app.post('/api/webhooks/:provider', (req, res) => res.status(404).json({ error: 'Unsupported payment provider' }));

app.get('/l/:slug', (req, res) => {
  const link = store.db.prepare('SELECT v.id FROM creator_links l JOIN videos v ON v.id = l.video_id WHERE l.slug = ?').get(req.params.slug);
  if (!link) return res.status(404).send('Link not found');
  res.redirect(`/watch/${encodeURIComponent(link.id)}?link=${encodeURIComponent(req.params.slug)}`);
});

// Root Route - Serve landing page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Temp directory
const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
// Keep incoming multipart uploads separate from HLS/transcode workspaces.
// The temp-workspace cleanup must never race with an upload that is still
// being handed to Bunny/DirectAdmin storage.
const UPLOAD_STAGING_DIR = path.join(__dirname, 'upload-staging');
if (!fs.existsSync(UPLOAD_STAGING_DIR)) fs.mkdirSync(UPLOAD_STAGING_DIR, { recursive: true });

// Multer config with file filter
const storage = multer.diskStorage({
  destination: UPLOAD_STAGING_DIR,
  filename: (req, file, cb) => {
    // Sanitize original filename
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${crypto.randomUUID()}_${safeName}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 2 * 1024 * 1024 * 1024, // 2GB max
    files: 1, // Only 1 file at a time
  },
  fileFilter: (req, file, cb) => {
    // Telegram can report application/octet-stream, so retain extension-based
    // compatibility without accepting arbitrary non-video uploads.
    const allowedExtensions = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.avi', '.flv', '.mov', '.wmv', '.3gp', '.mpeg', '.mpg', '.ts', '.ogv']);
    const extension = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (mime.startsWith('video/') || allowedExtensions.has(extension)) return cb(null, true);
    cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'video'));
  },
});

const creatorFileUpload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024, files: 1 },
});

// POST /upload-file
app.post('/upload-file', (req, res, next) => {
  if (process.env.NODE_ENV === 'production' && !uploadOwner(req)) return res.status(401).json({ error: 'Creator authentication or a linked Telegram creator account is required for uploads' });
  next();
}, upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video file provided' });

  const filePath = req.file.path;
  const fileSize = req.file.size;
  const rawTitle = req.body.title || req.file.originalname || `Video_${Date.now()}`;
  const title = sanitizeInput(rawTitle);
  const owner = uploadOwner(req);
  const botName = String(req.headers['x-bot-name'] || 'upload').slice(0, 40);
  const botExternalId = String(req.headers['x-bot-external-id'] || '').slice(0, 120) || null;
  let reservationId;
  let handedToTranscoder = false;

  // CRITICAL: Reject empty/tiny files BEFORE creating Bunny video slot
  if (!fileSize || fileSize === 0) {
    bunny.cleanupTempFile(filePath);
    return res.status(400).json({ error: 'Uploaded file is empty (0 bytes). Download likely failed.' });
  }
  
  // INCREASED: 300KB minimum for the server too
  if (fileSize < 300000) { 
    bunny.cleanupTempFile(filePath);
    return res.status(400).json({ error: `File too small (${fileSize} bytes). Not a valid video.` });
  }

  // SERVER-SIDE MAGIC BYTE CHECK
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(16);
    fs.readSync(fd, buffer, 0, 16, 0);
    fs.closeSync(fd);

    const headerHex = buffer.toString('hex');
    const headerStr = buffer.toString('utf8').toLowerCase();

    // Check for HTML/JSON (Common error page signatures)
    if (headerStr.includes('<html') || headerStr.includes('<!doc') || headerStr.includes('{"err')) {
      bunny.cleanupTempFile(filePath);
      return res.status(400).json({ error: 'Security Block: Uploaded file is HTML/JSON (nonsense), not a video.' });
    }

    // Basic Video Signatures
    const isVideo = (
      headerHex.includes('66747970') || // ftyp (MP4)
      headerHex.startsWith('1a45dfa3') || // MKV/WebM
      headerHex.startsWith('464c56') || // FLV
      headerHex.startsWith('52494646') || // AVI/WebM variants
      headerHex.startsWith('000001ba') || // MPEG program stream
      headerHex.startsWith('000001b3') || // MPEG video
      headerHex.startsWith('3026b2758e66cf11') || // WMV/ASF
      headerStr.startsWith('oggs') // Ogg video
    );

    if (!isVideo) {
      bunny.cleanupTempFile(filePath);
      return res.status(400).json({ error: 'Invalid file format. Please upload a valid video (MP4, MKV, etc.).' });
    }
  } catch (err) {
    console.error('[UploadGuard] Magic byte check failed:', err);
    bunny.cleanupTempFile(filePath);
    return res.status(400).json({ error: 'Unable to validate uploaded video' });
  }


  console.log(`Upload received: ${title} (${Math.round(fileSize / 1024 / 1024)}MB)`);

  activeUploads++;

  try {
    const contentHash = await fileSha256(filePath);
    const existing = store.findVideoByHash(contentHash, owner?.id);
    const existingPlayback = existing ? store.getVideoPlayback(existing.id) : null;
    const existingSourcePath = existing && BUNNY_LOCAL_STORAGE ? bunny.getLocalPath(existing.id) : null;
    const existingMediaAvailable = !existing || !BUNNY_LOCAL_STORAGE || Boolean(
      (existingSourcePath && fs.existsSync(existingSourcePath))
      || (existingSourcePath && fs.existsSync(path.join(path.dirname(existingSourcePath), 'hls', existing.id, 'master.m3u8'))),
    );
    const reusableDuplicate = existing
      && existingPlayback?.playbackStatus !== 'failed'
      && existingMediaAvailable;
    if (reusableDuplicate) {
      const creatorLink = owner ? store.createLink(existing.id, owner.id) : null;
      if (owner && isBotRequest(req)) store.db.prepare('INSERT INTO bot_events (id,user_id,bot_name,event_type,external_id,video_id,status,created_at) VALUES (?,?,?,?,?,?,?,?)').run(store.id(), owner.id, botName, 'upload', botExternalId, existing.id, 'duplicate', store.now());
      const duplicateState = videoLifecycle(existing.id);
      const duplicatePlayable = playbackReady(duplicateState);
      return res.json({ success: true, duplicate: true, videoId: existing.id, status: duplicateState?.processing_status || 'processing', approvalStatus: duplicateState?.approval_status || 'pending', playable: duplicatePlayable, watchUrl: duplicatePlayable ? existing.watchUrl : null, embedUrl: duplicatePlayable ? existing.embedUrl : null, link: duplicatePlayable && creatorLink ? `${DOMAIN_URL}/l/${creatorLink.slug}` : null, message: duplicatePlayable ? 'Exact duplicate detected; existing approved video reused.' : 'Exact duplicate detected; video is processing or awaiting approval.' });
    }
    if (owner) {
      const reservation = reserveCreatorStorage(owner.id, fileSize);
      if (!reservation.allowed) return res.status(413).json({ error: 'Creator storage capacity exceeded', storage: reservation.storage });
      reservationId = reservation.reservationId;
    }
    const videoData = await bunny.createVideo(title);
    const videoId = videoData.guid;
    await bunny.uploadVideo(videoId, filePath);
    store.createVideo({ id: videoId, ownerId: owner?.id, title, contentHash, fileSize, status: 'active', playbackStatus: HLS_TRANSCODE_ENABLED ? 'processing' : 'ready', watchUrl: bunny.getWatchUrl(videoId), embedUrl: bunny.getEmbedUrl(videoId) });
    releaseCreatorStorageReservation(reservationId);
    reservationId = null;

    if (HLS_TRANSCODE_ENABLED && bunny.getHlsUrl(videoId)) {
      // Keep the uploaded temporary source until the background transcode has
      // finished. This makes upload responses fast while preserving the raw
      // CDN MP4 as a fallback during processing.
      handedToTranscoder = true;
      enqueueTrackedTranscode({
        videoId,
        creatorKey: owner?.id || 'unassigned',
        sourcePath: filePath,
        uploadHlsDirectory: bunny.uploadHlsDirectory,
        getHlsUrl: bunny.getHlsUrl,
        verifyHls: bunny.verifyHls,
        onStage: (stage, progress = 0) => { updateProcessing(videoId, stage, progress); if (stage === 'transcoding') store.db.prepare('UPDATE videos SET processing_attempts=processing_attempts+1 WHERE id=?').run(videoId); },
        onProgress: (progress) => updateProcessing(videoId, 'transcoding', progress),
        onReady: async (hlsUrl) => {
          store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
          store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',processing_progress=100,cdn_verified_at=?,hls_ready_at=? WHERE id=?").run(store.now(), store.now(), videoId);
          notifyVideo(videoId, 'hls_ready', { videoId });
          finalizeVideoVisibility(videoId);
        },
        onError: async (error) => {
          const message = String(error.message || error).slice(0, 2000);
          store.updateVideoPlayback(videoId, 'failed', null, message);
          store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed' WHERE id=?").run(videoId);
          notifyVideo(videoId, 'processing_failed', { videoId, error: message });
        },
      });
    }
    const creatorLink = owner ? store.createLink(videoId, owner.id) : null;
    if (owner && isBotRequest(req)) store.db.prepare('INSERT INTO bot_events (id,user_id,bot_name,event_type,external_id,video_id,status,created_at) VALUES (?,?,?,?,?,?,?,?)').run(store.id(), owner.id, botName, 'upload', botExternalId, videoId, 'created', store.now());

    // Log metadata for recovery purposes
    console.log(JSON.stringify({
      event: 'video_uploaded',
      videoId,
      title,
      size: req.file.size,
      timestamp: new Date().toISOString(),
    }));

    res.json({
      success: true,
      videoId,
      watchUrl: null,
      embedUrl: null,
      link: null,
      approvalStatus: REQUIRE_ADMIN_APPROVAL ? 'pending' : 'automatic',
      playable: false,
      status: HLS_TRANSCODE_ENABLED ? 'processing' : 'active',
      playbackStatus: HLS_TRANSCODE_ENABLED ? 'processing' : 'ready',
      message: REQUIRE_ADMIN_APPROVAL
        ? 'Upload received. Video is processing and awaiting approval.'
        : 'Upload received. Video is processing. The playable link will be available automatically when processing completes.',
    });
  } catch (error) {
    console.error('Upload error:', error.message);
    res.status(500).json({ error: error.message });
  } finally {
    releaseCreatorStorageReservation(reservationId);
    activeUploads--;
    if (!handedToTranscoder) bunny.cleanupTempFile(filePath);
  }
});

// POST /upload-from-url
app.post('/upload-from-url', async (req, res) => {
  if (process.env.NODE_ENV === 'production' && !uploadOwner(req)) return res.status(401).json({ error: 'Creator authentication or a linked Telegram creator account is required for uploads' });
  const { url, title: rawTitle } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });
  if (!/^https?:\/\/.+/i.test(url)) return res.status(400).json({ error: 'Invalid URL' });

  const title = sanitizeInput(rawTitle) || `Video_${Date.now()}`;
  const botName = String(req.headers['x-bot-name'] || 'url-upload').slice(0, 40);
  const botExternalId = String(req.headers['x-bot-external-id'] || '').slice(0, 120) || null;

  activeUploads++;

  try {
    const safeUrl = await validateRemoteUrl(url);
    const videoData = await bunny.createVideo(title);
    const videoId = videoData.guid;
    await bunny.uploadVideoFromUrl(videoId, safeUrl, TEMP_DIR);
    const owner = uploadOwner(req);
    store.createVideo({ id: videoId, ownerId: owner?.id, title, status: 'active', playbackStatus: HLS_TRANSCODE_ENABLED ? 'processing' : 'ready', watchUrl: bunny.getWatchUrl(videoId), embedUrl: bunny.getEmbedUrl(videoId) });
    if (HLS_TRANSCODE_ENABLED && bunny.getHlsUrl(videoId)) {
      const sourcePath = path.join(TEMP_DIR, `transcode-${videoId}.mp4`);
      enqueueTrackedTranscode({
        videoId,
        creatorKey: owner?.id || 'unassigned',
        prepareSource: () => bunny.downloadVideoToFile(videoId, sourcePath).then(() => sourcePath),
        uploadHlsDirectory: bunny.uploadHlsDirectory,
        getHlsUrl: bunny.getHlsUrl,
        verifyHls: bunny.verifyHls,
        onStage: (stage) => store.db.prepare('UPDATE videos SET processing_status=?,processing_stage=?,processing_started_at=COALESCE(processing_started_at,?),processing_attempts=processing_attempts+CASE WHEN ?=\'transcoding\' THEN 1 ELSE 0 END WHERE id=?').run(stage === 'cdn_verifying' ? 'cdn_verifying' : 'transcoding', stage, store.now(), stage, videoId),
        onReady: async (hlsUrl) => {
          store.updateVideoPlayback(videoId, 'ready', hlsUrl, null);
          store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',cdn_verified_at=?,hls_ready_at=? WHERE id=?").run(store.now(), store.now(), videoId);
          notifyVideo(videoId, 'hls_ready', { videoId });
          finalizeVideoVisibility(videoId);
        },
        onError: async (error) => {
          const message = String(error.message || error).slice(0, 2000);
          store.updateVideoPlayback(videoId, 'failed', null, message);
          store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed' WHERE id=?").run(videoId);
          notifyVideo(videoId, 'processing_failed', { videoId, error: message });
        },
      });
    }
    const creatorLink = owner ? store.createLink(videoId, owner.id) : null;
    if (owner && isBotRequest(req)) store.db.prepare('INSERT INTO bot_events (id,user_id,bot_name,event_type,external_id,video_id,status,created_at) VALUES (?,?,?,?,?,?,?,?)').run(store.id(), owner.id, botName, 'url_upload', botExternalId, videoId, 'created', store.now());
    res.json({
      success: true,
      videoId,
      watchUrl: null,
      embedUrl: null,
      link: null,
      approvalStatus: REQUIRE_ADMIN_APPROVAL ? 'pending' : 'automatic',
      playable: false,
      status: HLS_TRANSCODE_ENABLED ? 'processing' : 'active',
      playbackStatus: HLS_TRANSCODE_ENABLED ? 'processing' : 'ready',
      message: REQUIRE_ADMIN_APPROVAL
        ? 'Upload received. Video is processing and awaiting approval.'
        : 'Upload received. Video is processing. The playable link will be available automatically when processing completes.',
    });
  } catch (error) {
    console.error('URL upload error:', error.message);
    const message = String(error.message || '');
    const clientError = /invalid remote URL|private network|exceeds the 2GB upload limit/i.test(message);
    res.status(clientError ? 400 : 502).json({ error: clientError ? message : 'Failed to upload video from URL' });
  } finally {
    activeUploads--;
  }
});

// GET /video/:id
app.get('/video/:id', async (req, res) => {
  const videoId = req.params.id;
  if (!videoId || videoId.length < 10) return res.status(400).json({ error: 'Invalid video ID' });
  // Sanitize video ID — should only contain hex chars and dashes
  if (!/^[a-f0-9-]+$/i.test(videoId)) return res.status(400).json({ error: 'Invalid video ID format' });

  try {
    // A share link can be created as soon as the source reaches storage, but
    // public playback stays hidden until normalization/HLS processing succeeds.
    const playback = ensureHlsForLegacyVideo(videoId, store.getVideoPlayback(videoId));
    if (!playback) return res.status(404).json({ error: 'Video not found' });
    if (playback.playbackStatus === 'failed') {
      return res.status(409).json({ error: 'Video processing failed', code: 'VIDEO_PROCESSING_FAILED', playbackStatus: 'failed' });
    }
    if (playback.playbackStatus !== 'ready') {
      res.setHeader('Retry-After', '5');
      return res.status(202).json({ error: 'Video is still processing', code: 'VIDEO_PROCESSING', playbackStatus: playback.playbackStatus || 'processing' });
    }
    // Do not make playback depend on a Bunny Storage HEAD request. Existing
    // uploads already have a verified HLS URL in the database, and a missing
    // storage-zone credential must not turn a playable CDN video into a 404.
    const storedVideo = store.db.prepare(`
      SELECT title, status, file_size AS fileSize, created_at AS createdAt, embed_url AS embedUrl
      FROM videos WHERE id = ?
    `).get(videoId) || {};
    const v = {
      guid: videoId,
      title: storedVideo.title || 'NightBox Video',
      status: storedVideo.status || 'active',
      storageSize: Number(storedVideo.fileSize || 0),
      dateUploaded: storedVideo.createdAt || null,
    };
    const originStreamUrl = `${PUBLIC_API_URL}/video/${videoId}/stream`;
    const lifecycle = finalizeVideoVisibility(videoId);
    res.json({
      success: true,
      video: {
        id: v.guid, title: v.title, status: v.status,
        duration: v.length, size: v.storageSize, views: v.views,
        dateUploaded: v.dateUploaded,
        thumbnailUrl: lifecycle?.thumbnailUrl || null,
        embedUrl: storedVideo.embedUrl || null,
        playbackStatus: playback?.playbackStatus || 'ready',
        playbackError: playback?.playbackError || null,
        processingStatus: lifecycle?.processing_status || 'processing',
        copyrightStatus: lifecycle?.copyright_status || 'pending',
        approvalStatus: lifecycle?.approval_status || 'pending',
        visibility: lifecycle?.visibility || 'hidden',
        processingStage: lifecycle?.processing_stage || 'queued',
        rejectionReason: lifecycle?.rejection_reason || null,
        playable: playbackReady(lifecycle),
        watchUrl: bunny.getWatchUrl(videoId),
        downloadUrl: `${DOMAIN_URL}/download/${videoId}`,
      },
    });
  } catch (error) {
    res.status(404).json({ error: 'Video not found' });
  }
});

// GET /video/:id/stream — range-capable playback for local VPS storage.
// ExoPlayer and browser video elements both use byte ranges, so sendFile is
// intentionally used here instead of buffering the whole MP4 in memory.
// Bunny Pull Zone origin for local HLS storage. Bunny validates the signed
// CDN URL before requesting this path, then pulls only the manifest/segment
// requested by the player. Keep the path strict so arbitrary files cannot be
// exposed from the media directory.
app.get('/nightbox/hls/:id/:fileName', (req, res) => {
  const videoId = String(req.params.id || '');
  const fileName = String(req.params.fileName || '');
  if ((!BUNNY_LOCAL_STORAGE && !bunny.isDirectAdminStorage()) || !/^[a-f0-9-]{36}$/i.test(videoId) || !/^[a-zA-Z0-9._-]+\.(?:m3u8|ts|m4s)$/i.test(fileName)) {
    return res.status(404).end();
  }
  const sourcePath = bunny.getLegacyLocalPath(videoId);
  if (!sourcePath) return res.status(404).end();
  const hlsRoot = path.resolve(path.dirname(sourcePath), 'hls', videoId);
  const filePath = path.resolve(hlsRoot, fileName);
  if (filePath !== path.join(hlsRoot, fileName) || !filePath.startsWith(`${hlsRoot}${path.sep}`)) {
    return res.status(404).end();
  }
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.setHeader('Cache-Control', fileName.endsWith('.m3u8') ? 'public, max-age=60' : 'public, max-age=31536000, immutable');
  res.setHeader('Content-Type', fileName.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : fileName.endsWith('.m4s') ? 'video/iso.segment' : 'video/mp2t');
  return res.sendFile(filePath, { acceptRanges: true, cacheControl: false }, (error) => {
    if (error && !res.headersSent) res.status(error.statusCode || 500).end();
  });
});

app.get('/video/:id/stream', async (req, res) => {
  const videoId = req.params.id;
  if (!videoId || !/^[a-f0-9-]+$/i.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID' });
  }
  if (!authorizedPlaybackToken(req, videoId)) {
    return res.status(401).json({ error: 'A valid playback token is required' });
  }
  const playback = ensureHlsForLegacyVideo(videoId, store.getVideoPlayback(videoId));
  if (!playback) return res.status(404).json({ error: 'Video not found' });
  if (playback.playbackStatus === 'failed') {
    return res.status(409).json({ error: 'Video processing failed', code: 'VIDEO_PROCESSING_FAILED', playbackStatus: 'failed' });
  }
  if (playback.playbackStatus !== 'ready') {
    res.setHeader('Retry-After', '5');
    return res.status(202).json({ error: 'Video is still processing', code: 'VIDEO_PROCESSING', playbackStatus: playback.playbackStatus || 'processing' });
  }

  if (BUNNY_LOCAL_STORAGE) {
    const localPath = bunny.getLocalPath(videoId);
    if (!localPath || !fs.existsSync(localPath)) return res.status(404).json({ error: 'Video not found' });
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(localPath, { acceptRanges: true, cacheControl: false }, (error) => {
      if (error && !res.headersSent) res.status(error.statusCode || 500).json({ error: 'Video stream unavailable' });
    });
  }

  try {
    const upstream = await axios.get(bunny.getDirectPlayUrl(videoId), {
      responseType: 'stream',
      timeout: 30000,
      headers: req.headers.range ? { Range: req.headers.range } : {},
      validateStatus: (status) => status >= 200 && status < 500,
    });
    if (upstream.status !== 200 && upstream.status !== 206) {
      upstream.data.destroy();
      const legacyPath = bunny.getLegacyLocalPath?.(videoId);
      if (bunny.isDirectAdminStorage() && legacyPath && fs.existsSync(legacyPath)) {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'bytes');
        return res.sendFile(legacyPath, { acceptRanges: true, cacheControl: false });
      }
      return res.status(upstream.status === 404 ? 404 : 502).json({ error: 'Video stream unavailable' });
    }
    if (upstream.status === 206) res.status(206);
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    upstream.data.on('error', (error) => {
      console.error('[Video stream] Upstream failed:', error.message);
      if (!res.headersSent) res.status(502).end(); else res.destroy(error);
    });
    return upstream.data.pipe(res);
  } catch (error) {
    const legacyPath = bunny.getLegacyLocalPath?.(videoId);
    if (bunny.isDirectAdminStorage() && legacyPath && fs.existsSync(legacyPath)) {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      return res.sendFile(legacyPath, { acceptRanges: true, cacheControl: false });
    }
    console.error('[Video stream] Failed:', error.message);
    return res.status(502).json({ error: 'Video stream unavailable' });
  }
});

// DELETE /video/:id — requires API key
app.delete('/video/:id', requireApiKey, async (req, res) => {
  const videoId = req.params.id;
  if (!videoId || !/^[a-f0-9-]+$/i.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID' });
  }

  try {
    await bunny.deleteVideo(videoId);
    res.json({ success: true, message: 'Deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /download/:id — proxy download from Bunny CDN
app.get('/download/:id', async (req, res) => {
  const videoId = req.params.id;
  if (!videoId || !/^[a-f0-9-]+$/i.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID' });
  }
  if (!authorizedPlaybackToken(req, videoId)) {
    return res.status(401).json({ error: 'A valid playback token is required' });
  }

  const cdnHost = process.env.BUNNY_CDN_HOST;
  if (!cdnHost || (!BUNNY_LOCAL_STORAGE && !bunny.isDirectAdminStorage() && (!BUNNY_STORAGE_PASSWORD || !BUNNY_STORAGE_ZONE))) return res.status(503).json({ error: 'Video downloads are not configured on the server' });
  const lifecycle = videoLifecycle(videoId);
  if (!playbackReady(lifecycle)) return res.status(403).json({ error: 'Download is available only after processing and approval', code: 'DOWNLOAD_NOT_READY', state: publicVideoState(lifecycle) });

  if (BUNNY_LOCAL_STORAGE) {
    const localPath = bunny.getLocalPath(videoId);
    if (!localPath || !fs.existsSync(localPath)) return res.status(404).json({ error: 'Video download not found' });
    const fileName = `${videoId}.mp4`;
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.download(localPath, fileName);
  }

  if (bunny.isDirectAdminStorage()) {
    try {
      const response = await axios({ method: 'GET', url: bunny.getDirectPlayUrl(videoId), responseType: 'stream', timeout: 300000, validateStatus: (status) => status >= 200 && status < 500 });
      if (response.status < 200 || response.status >= 300) return res.status(response.status === 404 ? 404 : 502).json({ error: 'Video download not found' });
      const fileName = `${videoId}.mp4`;
      res.setHeader('Content-Type', response.headers['content-type'] || 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      if (response.headers['content-length']) res.setHeader('Content-Length', response.headers['content-length']);
      response.data.pipe(res);
      return;
    } catch (error) {
      return res.status(502).json({ error: 'Video download unavailable' });
    }
  }

  // Try multiple Bunny CDN URL formats in order of preference
  const urlsToTry = [`https://${cdnHost}/${videoId}.mp4`];

  for (const url of urlsToTry) {
    try {
      console.log(`[Download] Trying: ${url}`);
      const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        timeout: 300000, // 5 min timeout
        headers: {
          'AccessKey': BUNNY_STORAGE_PASSWORD,
          'Referer': DOMAIN_URL,
        },
      });

      // Get video title for filename
      let fileName = `${videoId}.mp4`;
      try {
        const videoData = await bunny.getVideo(videoId);
        if (videoData.title) {
          fileName = videoData.title.replace(/[^a-zA-Z0-9._-]/g, '_') + '.mp4';
        }
      } catch (_) {}

      // Set download headers
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      if (response.headers['content-length']) {
        res.setHeader('Content-Length', response.headers['content-length']);
      }

      // Pipe the video stream to the client
      response.data.pipe(res);
      response.data.on('error', (err) => {
        console.error('[Download] Stream error:', err.message);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Download stream error' });
        }
      });
      return; // Success — stop trying other URLs
    } catch (err) {
      console.log(`[Download] ${url} failed: ${err.response?.status || err.message}`);
      continue; // Try next URL format
    }
  }

  // All formats failed
  res.status(404).json({ error: 'Video download not available. MP4 fallback may not be enabled.' });
});

// GET /watch/:id — serve fallback HTML
app.get('/watch/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'watch.html'));
});

// Android App Links verification
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'simple.shayaribygenz',
      sha256_cert_fingerprints: [
        // The local/debug APK certificate used for QA and sideloaded builds.
        // Release/Play signing fingerprints remain listed below.
        '38:2E:7D:19:F1:36:26:D3:00:98:1A:86:E5:6D:38:DE:15:BA:E7:E3:3F:14:5E:53:23:36:9B:C6:1B:1C:02:9D',
        '03:2D:A4:3E:C7:99:BE:64:69:01:D5:30:6A:4D:67:8B:5A:25:3F:78:73:69:41:88:A2:C0:20:DC:7D:C1:F5:1A',
        '14:30:0C:9C:17:B1:0F:AF:A5:A0:50:4A:95:0C:04:F6:ED:C8:D7:3F:32:21:EE:5E:50:36:F6:7B:FD:8C:FF:34',
        'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C'
      ],
    },
  }]);
});

// Static files with caching
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  etag: true,
  lastModified: true,
}));

app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'logo.png'));
});

// Enhanced health check
app.get('/health', (req, res) => {
  const uptime = Math.floor((Date.now() - startTime) / 1000);
  const memUsage = process.memoryUsage();
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
    activeUploads,
    memory: {
      rss: `${Math.round(memUsage.rss / 1024 / 1024)}MB`,
      heap: `${Math.round(memUsage.heapUsed / 1024 / 1024)}MB`,
    },
  });
});

// Readiness is stricter than liveness: production traffic should not be
// promoted until the storage, authentication, and monetization providers are configured.
app.get('/ready', (req, res) => {
  const production = process.env.NODE_ENV === 'production';
  let database = false;
  try {
    database = Number(store.db.prepare('SELECT 1 AS ok').get().ok) === 1;
  } catch (_) {}
  const checks = {
    database,
    publicDomain: Boolean(process.env.DOMAIN_URL && /^https:\/\//i.test(process.env.DOMAIN_URL)),
    webOrigins: allowedOrigins.length > 0 && allowedOrigins.every((origin) => /^https:\/\//i.test(origin) && !/localhost|127\.0\.0\.1/i.test(origin)),
    authSecrets: Boolean(process.env.AUTH_SECRET && process.env.IP_HASH_SECRET && process.env.VIEW_HASH_SECRET),
    adminApiKey: Boolean(process.env.ADMIN_API_KEY && process.env.ADMIN_API_KEY.length >= 32),
    trustedProxy: process.env.TRUST_PROXY === 'true',
    bunny: Boolean(process.env.BUNNY_CDN_HOST && (BUNNY_LOCAL_STORAGE || bunny.isDirectAdminStorage() || (process.env.BUNNY_STORAGE_PASSWORD && process.env.BUNNY_STORAGE_ZONE))),
    hlsTranscode: HLS_TRANSCODE_ENABLED,
    // Reputation lookup is optional; when no provider is configured the
    // traffic filter fails closed in production, which is still safe/ready.
    reputationChecks: Boolean(process.env.IPQUALITYSCORE_API_KEY) || process.env.BLOCK_ON_REPUTATION_FAILURE === 'true',
    reputationFailClosed: process.env.BLOCK_ON_REPUTATION_FAILURE === 'true',
    // Checkout is intentionally disabled when no payment provider is set.
    // A disabled optional feature must not make the core API unready.
    payment: !process.env.PAYMENT_PROVIDER || Boolean(razorpayConfigured() && process.env.RAZORPAY_WEBHOOK_SECRET),
    recurringPlans: !process.env.PAYMENT_PROVIDER || Boolean(razorpayConfigured() && process.env.RAZORPAY_PLAN_MONTHLY && process.env.RAZORPAY_PLAN_PRIORITY),
  };
  const coreReady = [
    checks.database,
    checks.publicDomain,
    checks.webOrigins,
    checks.authSecrets,
    checks.adminApiKey,
    checks.trustedProxy,
    checks.bunny,
  ].every(Boolean);
  // Reputation and payments are optional deployments. Their individual
  // statuses remain visible to operators without taking down core playback,
  // uploads, links, analytics or creator earnings when intentionally unused.
  const required = production ? coreReady : checks.database;
  res.status(required ? 200 : 503).json({ status: required ? 'ready' : 'not_ready', environment: process.env.NODE_ENV || 'development', checks });
});

// Error handler
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Upload exceeds the 2 GiB per-file maximum or available server capacity.' });
    return res.status(400).json({ error: err.message });
  }

  console.error('Unhandled error:', err.message);

  if (req.accepts('html')) {
    return res.status(500).sendFile(path.join(__dirname, 'public', 'error.html'));
  }

  res.status(500).json({ error: 'Internal server error' });
});

// 404 fallback
app.use((req, res) => {
  if (req.accepts('html')) {
    return res.status(404).sendFile(path.join(__dirname, 'public', 'error.html'));
  }
  res.status(404).json({ error: 'Route not found' });
});

// ─────────────────────────────────────────────
// Server Start + Graceful Shutdown
// ─────────────────────────────────────────────

async function migrateLegacyVideos() {
  const legacy = store.db.prepare("SELECT id FROM videos WHERE status <> 'deleted' AND playback_status='ready' AND (processing_status='queued' OR approval_status='pending' OR visibility='hidden') LIMIT 500").all();
  let verified = 0;
  for (const row of legacy) {
    try {
      await bunny.verifyHls(row.id);
      const now = store.now();
      store.db.prepare("UPDATE videos SET processing_status='completed',processing_stage='completed',processing_progress=100,copyright_status='approved',approval_status='approved',visibility='visible',cdn_verified_at=COALESCE(cdn_verified_at,?),hls_ready_at=COALESCE(hls_ready_at,?),approved_at=COALESCE(approved_at,?) WHERE id=?").run(now, now, now, row.id);
      store.db.prepare("INSERT OR REPLACE INTO video_jobs (video_id,job_type,status,attempts,last_error,next_attempt_at,locked_at,updated_at) VALUES (?, 'hls', 'completed', 0, NULL, ?, NULL, ?)").run(row.id, now, now);
      verified += 1;
    } catch (error) {
      console.warn(`[HLS] Legacy video ${row.id} was not verified: ${error.message}`);
      // If the original MP4 is still present locally, schedule a fresh HLS
      // conversion instead of leaving a broken legacy-ready record forever.
      const localSource = BUNNY_LOCAL_STORAGE ? bunny.getLocalPath(row.id) : null;
      if (localSource && fs.existsSync(localSource)) {
        const now = store.now();
        store.db.prepare("UPDATE videos SET processing_status='queued',processing_stage='queued',processing_progress=0,processing_error=NULL,cdn_verified_at=NULL,hls_ready_at=NULL WHERE id=?").run(row.id);
        store.db.prepare("INSERT OR REPLACE INTO video_jobs (video_id,job_type,status,attempts,last_error,next_attempt_at,locked_at,updated_at) VALUES (?, 'hls', 'queued', 0, NULL, ?, NULL, ?)").run(row.id, now, now);
      }
    }
  }
  if (legacy.length) console.log(`[HLS] Legacy migration verified ${verified}/${legacy.length} video(s).`);
}

function resumeInterruptedTranscodes() {
  if (!HLS_TRANSCODE_ENABLED || !bunny.getHlsUrl('probe')) return;
  const pending = store.db.prepare("SELECT id FROM videos WHERE status <> 'deleted' AND processing_status IN ('queued','uploading','transcoding','cdn_verifying') ORDER BY created_at ASC LIMIT 100").all();
  for (const row of pending) {
    const localSource = BUNNY_LOCAL_STORAGE ? bunny.getLocalPath(row.id) : null;
    if (BUNNY_LOCAL_STORAGE && (!localSource || !fs.existsSync(localSource))) {
      store.db.prepare("UPDATE videos SET processing_status='failed',processing_stage='failed',processing_error=? WHERE id=?").run('Media file is missing from local storage.', row.id);
      continue;
    }
    queueVideoProcessing(row.id, 'background');
  }
  if (pending.length) console.log(`[HLS] Requeued ${pending.length} unfinished video processing job(s).`);
}

// Temporary uploads and HLS workspaces must not accumulate indefinitely. Keep
// recent files available for active processing/fallback playback, then remove
// only stale staging artifacts. Permanent media and the database live outside
// this directory and are never touched by this cleanup.
const TEMP_RETENTION_MS = Math.max(60 * 60 * 1000, Number(process.env.TEMP_RETENTION_HOURS || 24) * 60 * 60 * 1000);
const TEMP_CLEANUP_INTERVAL_MS = Math.max(5 * 60 * 1000, Number(process.env.TEMP_CLEANUP_INTERVAL_MINUTES || 15) * 60 * 1000);

function cleanupExpiredTempArtifacts() {
  const cutoff = Date.now() - TEMP_RETENTION_MS;
  let removed = 0;
  let reclaimed = 0;

  function walk(directory) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      let stat;
      try { stat = fs.statSync(target); } catch (_) { continue; }
      if (entry.isDirectory()) {
        walk(target);
        try { if (fs.readdirSync(target).length === 0) fs.rmdirSync(target); } catch (_) { /* active/raced directory */ }
        continue;
      }
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      try {
        fs.unlinkSync(target);
        removed += 1;
        reclaimed += stat.size;
      } catch (_) { /* active/raced file */ }
    }
  }

  walk(TEMP_DIR);
  if (removed) console.log(`[Temp cleanup] Removed ${removed} stale file(s), reclaimed ${(reclaimed / 1024 / 1024).toFixed(1)} MB.`);
}

// Permanently failed jobs should not consume VPS or storage indefinitely.
// Keep recent failures available for retry/support investigation, and only
// retire non-ready failures after the grace period is over. This also covers
// legacy rows whose historical retry counter was not recorded reliably.
const FAILED_VIDEO_CLEANUP_AGE_MS = Math.max(60 * 60 * 1000, Number(process.env.FAILED_VIDEO_CLEANUP_HOURS || 24) * 60 * 60 * 1000);
const FAILED_VIDEO_CLEANUP_INTERVAL_MS = Math.max(15 * 60 * 1000, Number(process.env.FAILED_VIDEO_CLEANUP_INTERVAL_MINUTES || 60) * 60 * 1000);

async function cleanupRepeatedlyFailedVideos() {
  const cutoff = new Date(Date.now() - FAILED_VIDEO_CLEANUP_AGE_MS).toISOString();
  const rows = store.db.prepare(`
    SELECT v.id, v.title, v.processing_attempts AS processingAttempts,
      COALESCE(j.attempts, 0) AS jobAttempts
    FROM videos v
    LEFT JOIN video_jobs j ON j.video_id = v.id
    WHERE v.status <> 'deleted'
      AND v.processing_status = 'failed'
      AND v.playback_status <> 'ready'
      AND v.created_at < ?
    ORDER BY v.created_at ASC
    LIMIT 50
  `).all(cutoff);
  let removed = 0;
  for (const row of rows) {
    try {
      const localSource = bunny.getLegacyLocalPath(row.id);
      if (localSource) {
        try { fs.rmSync(localSource, { force: true }); } catch (_) { /* already absent */ }
        try { fs.rmSync(path.join(path.dirname(localSource), 'hls', row.id), { recursive: true, force: true }); } catch (_) { /* already absent */ }
      }
      try { await bunny.deleteHlsDirectory(row.id); } catch (error) {
        // A missing remote HLS directory is safe; other errors should defer
        // retirement so the next cleanup pass can retry it.
        if (!/550|not found|no such|does not exist/i.test(String(error.message || ''))) throw error;
      }
      try { await bunny.deleteVideo(row.id); } catch (error) {
        if (!/550|not found|no such|does not exist/i.test(String(error.message || ''))) throw error;
      }
      const now = store.now();
      store.db.prepare("UPDATE videos SET status='deleted',visibility='hidden',processing_stage='failed',processing_error=COALESCE(processing_error,'Automatically retired after repeated processing failures') WHERE id=?").run(row.id);
      store.db.prepare("UPDATE video_jobs SET status='failed',locked_at=NULL,claimed_by=NULL,updated_at=? WHERE video_id=?").run(now, row.id);
      store.db.prepare('DELETE FROM video_notifications WHERE video_id=? AND delivered_at IS NULL').run(row.id);
      removed += 1;
      console.log(`[Failed video cleanup] Retired ${row.id} after repeated failures.`);
    } catch (error) {
      console.warn(`[Failed video cleanup] Deferred ${row.id}: ${error.message}`);
    }
  }
  if (rows.length) console.log(`[Failed video cleanup] Scanned ${rows.length}; retired ${removed}.`);
}

// Bots use durable status polling for current jobs. Keep the optional push
// queue bounded so historical HLS/failed notices cannot grow forever.
const NOTIFICATION_RETENTION_MS = Math.max(60 * 60 * 1000, Number(process.env.VIDEO_NOTIFICATION_RETENTION_HOURS || 48) * 60 * 60 * 1000);
const NOTIFICATION_CLEANUP_INTERVAL_MS = Math.max(15 * 60 * 1000, Number(process.env.VIDEO_NOTIFICATION_CLEANUP_INTERVAL_MINUTES || 60) * 60 * 1000);
const STALE_JOB_RECOVERY_INTERVAL_MS = Math.max(60 * 1000, Number(process.env.STALE_JOB_RECOVERY_INTERVAL_MINUTES || 5) * 60 * 1000);

function cleanupStaleVideoNotifications() {
  const cutoff = new Date(Date.now() - NOTIFICATION_RETENTION_MS).toISOString();
  const result = store.db.prepare(`
    DELETE FROM video_notifications
    WHERE delivered_at IS NULL
      AND (created_at < ? OR video_id IN (SELECT id FROM videos WHERE status='deleted'))
  `).run(cutoff);
  if (result.changes) console.log(`[Notification cleanup] Removed ${result.changes} stale notification(s).`);
}

const tempCleanupTimer = setInterval(cleanupExpiredTempArtifacts, TEMP_CLEANUP_INTERVAL_MS);
tempCleanupTimer.unref();
setTimeout(cleanupExpiredTempArtifacts, 5000).unref();
const failedVideoCleanupTimer = setInterval(() => { void cleanupRepeatedlyFailedVideos(); }, FAILED_VIDEO_CLEANUP_INTERVAL_MS);
failedVideoCleanupTimer.unref();
setTimeout(() => { void cleanupRepeatedlyFailedVideos(); }, 10000).unref();
const notificationCleanupTimer = setInterval(cleanupStaleVideoNotifications, NOTIFICATION_CLEANUP_INTERVAL_MS);
notificationCleanupTimer.unref();
const staleJobRecoveryTimer = setInterval(recoverStaleProcessingJobs, STALE_JOB_RECOVERY_INTERVAL_MS);
staleJobRecoveryTimer.unref();
setTimeout(recoverStaleProcessingJobs, 15000).unref();
setTimeout(cleanupStaleVideoNotifications, 12000).unref();

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Backend running on port ${PORT}`);
  console.log(`📡 Domain: ${DOMAIN_URL}`);
  console.log(`🎬 Bunny Storage Zone: ${process.env.BUNNY_STORAGE_ZONE}`);
  console.log(`🔑 Admin API Key: ${ADMIN_API_KEY.substring(0, 8)}...`);
  console.log(`🛡️  Security: helmet + compression + rate limiting\n`);
  void migrateLegacyVideos().finally(() => resumeInterruptedTranscodes());
});

// Graceful shutdown for PM2
function gracefulShutdown(signal) {
  console.log(`\n${signal} received. Shutting down gracefully...`);
  server.close(() => {
    console.log('HTTP server closed.');
    // Clean up temp files
    try {
      const tempFiles = fs.readdirSync(TEMP_DIR);
      tempFiles.forEach(file => {
        try { fs.unlinkSync(path.join(TEMP_DIR, file)); } catch (e) { /* ignore */ }
      });
      console.log(`Cleaned up ${tempFiles.length} temp files.`);
    } catch (e) { /* ignore */ }
    process.exit(0);
  });

  // Force close after 30 seconds
  setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 30000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});
