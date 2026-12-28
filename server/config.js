import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);

function parseIntEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid integer environment variable ${name}`);
  }
  return parsed;
}

function parseBoolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

function loadFirebaseConfig() {
  const envProjectId = (process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '').trim();
  const envDbId = (process.env.FIRESTORE_DATABASE_ID || '').trim();

  const cfgPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }

  const projectId = envProjectId || fileCfg.projectId || '';
  const firestoreDatabaseId = envDbId || fileCfg.firestoreDatabaseId || '';

  return {
    ...fileCfg,
    projectId,
    firestoreDatabaseId,
  };
}

function loadIceServers() {
  const raw = process.env.ICE_SERVERS_JSON;
  if (!raw) {
    return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('ICE_SERVERS_JSON must be a non-empty JSON array');
    }
    return parsed;
  } catch (err) {
    if (isProduction) {
      throw new Error(`Invalid ICE_SERVERS_JSON configuration: ${err.message}`);
    }
    return [{ urls: ['stun:stun.l.google.com:19302'] }];
  }
}

export const firebaseConfig = loadFirebaseConfig();

const allowEphemeralSecrets = parseBoolEnv('ALLOW_EPHEMERAL_SECRETS', !isProduction);

function resolveSecret(envName, minLen = 32) {
  const val = (process.env[envName] || '').trim();
  if (val) {
    if (val.length < minLen) {
      throw new Error(`${envName} must be at least ${minLen} characters long`);
    }
    return { value: val, ephemeral: false };
  }
  if (isProduction && !allowEphemeralSecrets) {
    throw new Error(
      `Missing required secret ${envName} in production (set via Secret Manager, or set ALLOW_EPHEMERAL_SECRETS=true explicitly for single-instance sandbox mode)`
    );
  }
  return { value: crypto.randomBytes(32).toString('hex'), ephemeral: true };
}

const ageSecret = resolveSecret('AGE_ASSURANCE_SECRET', 32);
export const AGE_ASSURANCE_SECRET = ageSecret.value;

// Domain-separated key for HMAC-salting pseudonymous client fingerprints (never raw IP hashes)
const fingerprintEnv = (process.env.FINGERPRINT_SECRET || '').trim();
export const FINGERPRINT_SECRET =
  fingerprintEnv.length >= 32
    ? fingerprintEnv
    : crypto.createHmac('sha256', AGE_ASSURANCE_SECRET).update('drift:fingerprint:v1').digest('hex');

const defaultAllowedOrigins = isProduction
  ? [
      'https://drift-chat-650171136715.asia-southeast1.run.app',
      'https://drift-chat-af2jrkv6oa-as.a.run.app',
    ]
  : ['http://localhost:8080', 'http://localhost:5173', 'http://127.0.0.1:8080'];

const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : defaultAllowedOrigins;

function parseAdminEmails() {
  const list = [];
  const multi = (process.env.ADMIN_ALLOWED_EMAILS || '').split(',');
  const bootstrap = (process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim();
  for (const e of [...multi, bootstrap]) {
    const clean = e.trim().toLowerCase();
    if (clean && !list.includes(clean)) list.push(clean);
  }
  return list;
}

export const config = {
  env: isProduction ? 'production' : process.env.NODE_ENV || 'development',
  port: parseIntEnv('PORT', 8080, { min: 1, max: 65535 }),
  host: process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1',
  isProduction,
  allowEphemeralSecrets,
  ephemeralAgeSecretActive: ageSecret.ephemeral,

  // Trusted proxy hops for X-Forwarded-For extraction:
  // On Cloud Run (1 Google Frontend hop), read 1 hop from the RIGHT (never index 0).
  // Locally (0 hops), ignore X-Forwarded-For completely and use socket.remoteAddress.
  trustProxyHops: parseIntEnv('TRUST_PROXY_HOPS', process.env.K_SERVICE ? 1 : 0, { min: 0, max: 10 }),

  // CORS & WebSocket Origin allowlist
  allowedOrigins: configuredOrigins,
  allowSameOrigin: true,

  // Age assurance & auth
  adapterMode: process.env.AGE_ASSURANCE_ADAPTER || 'sandbox_test',
  adminAllowedEmails: parseAdminEmails(),
  // Disabled by default even in dev — explicit opt-in required to allow first-user bootstrap
  adminAllowOpenDevBootstrap: parseBoolEnv('ADMIN_ALLOW_OPEN_DEV_BOOTSTRAP', false),
  checkTokenRevocation: parseBoolEnv('CHECK_TOKEN_REVOCATION', isProduction),
  maxAdminTokenAgeSec: parseIntEnv('MAX_ADMIN_TOKEN_AGE_SEC', 3600, { min: 300, max: 86400 }),

  // Ephemeral operational TTLs (separate from durable compliance record retention)
  retention: {
    ephemeralSessionTtlMs: parseIntEnv('SESSION_TTL_MS', 2 * 60 * 60 * 1000, { min: 60_000 }),
    wsTicketTtlMs: 30_000, // 30s single-use WebSocket upgrade ticket
    ageVerificationTtlMs: 60 * 60 * 1000, // 1 hour
    challengeTtlMs: 10 * 60 * 1000, // 10 minutes
    repeatMatchExcludeMs: 15 * 60 * 1000, // 15 minutes
    queueTimeoutMs: 5 * 60 * 1000, // 5 minutes
    restrictionBlockMs: 24 * 60 * 60 * 1000, // 24 hours temporary pseudonymous restriction
    // Compliance / audit target windows (configure matching Firestore TTL policies manually)
    complianceAuditRetentionDays: parseIntEnv('AUDIT_RETENTION_DAYS', 180, { min: 30, max: 3650 }),
    safetyReportRetentionDays: parseIntEnv('REPORT_RETENTION_DAYS', 180, { min: 30, max: 3650 }),
  },

  // Backward-compatible aliases used across services
  sessionTtlMs: parseIntEnv('SESSION_TTL_MS', 2 * 60 * 60 * 1000, { min: 60_000 }),
  ageVerificationTtlMs: 60 * 60 * 1000,
  challengeTtlMs: 10 * 60 * 1000,
  repeatMatchExcludeMs: 15 * 60 * 1000,
  queueTimeoutMs: 5 * 60 * 1000,

  maxMessageLength: 1200,
  iceServers: loadIceServers(),

  // Shared rate-limit backend (optional Redis RESP URL; defaults to in-memory store)
  redisUrl: (process.env.REDIS_URL || '').trim(),
  rateLimits: {
    apiPerMin: parseIntEnv('RL_API_PER_MIN', 180, { min: 1 }),
    sessionCreatePerMin: parseIntEnv('RL_SESSION_CREATE_PER_MIN', 10, { min: 1 }),
    sessionCreatePerHour: parseIntEnv('RL_SESSION_CREATE_PER_HOUR', 40, { min: 1 }),
    wsTicketPerMin: parseIntEnv('RL_WS_TICKET_PER_MIN', 30, { min: 1 }),
    wsUpgradePerMin: parseIntEnv('RL_WS_UPGRADE_PER_MIN', 30, { min: 1 }),
    ageStartPerMin: parseIntEnv('RL_AGE_START_PER_MIN', 10, { min: 1 }),
    ageCallbackPerMin: parseIntEnv('RL_AGE_CALLBACK_PER_MIN', 12, { min: 1 }),
    matchJoinPerMin: parseIntEnv('RL_MATCH_JOIN_PER_MIN', 20, { min: 1 }),
    reportPerMin: parseIntEnv('RL_REPORT_PER_MIN', 8, { min: 1 }),
    publicReportPerHour: parseIntEnv('RL_PUBLIC_REPORT_PER_HOUR', 10, { min: 1 }),
    adminPerMin: parseIntEnv('RL_ADMIN_PER_MIN', 60, { min: 1 }),
    adminAuthFailPer15Min: parseIntEnv('RL_ADMIN_AUTH_FAIL_PER_15MIN', 10, { min: 1 }),
    chatMsgPer10Sec: parseIntEnv('RL_CHAT_MSG_PER_10SEC', 20, { min: 1 }),
    chatTypingPer10Sec: parseIntEnv('RL_CHAT_TYPING_PER_10SEC', 25, { min: 1 }),
  },

  // Honest safety capability flags
  videoAiModerationActive: false,
  adultContentCategoryEnabled: false,
};

/**
 * Validates critical runtime configuration without printing any secret values.
 */
export function validateConfig() {
  const warnings = [];
  if (!firebaseConfig.projectId || !firebaseConfig.firestoreDatabaseId) {
    warnings.push('Firebase projectId or firestoreDatabaseId is missing; Firestore calls will fail.');
  }
  if (config.ephemeralAgeSecretActive) {
    warnings.push(
      'AGE_ASSURANCE_SECRET is ephemeral (single-instance only). Configure via Secret Manager for production/multi-instance deployments.'
    );
  }
  if (config.isProduction && config.adapterMode === 'sandbox_test') {
    warnings.push(
      'AGE_ASSURANCE_ADAPTER=sandbox_test is active. Do not open to public users without a reviewed age-assurance provider.'
    );
  }
  if (config.isProduction && !config.redisUrl) {
    warnings.push(
      'REDIS_URL is not configured; rate limiting uses single-instance memory store (acceptable only with Cloud Run --max=1).'
    );
  }
  if (config.isProduction && config.adminAllowedEmails.length === 0) {
    warnings.push(
      'ADMIN_ALLOWED_EMAILS / ADMIN_BOOTSTRAP_EMAIL is empty; all moderation console logins will be denied.'
    );
  }
  if (config.allowedOrigins.includes('*')) {
    throw new Error('Wildcard "*" is not permitted in ALLOWED_ORIGINS');
  }
  return { ok: true, warnings };
}

/**
 * Checks whether an HTTP/WebSocket Origin header is permitted.
 * Requests with no Origin header (e.g. non-browser CLI/health checks) return true for HTTP
 * unless `requireOrigin` is set.
 */
export function isOriginAllowed(origin, requestHost, { requireOrigin = false } = {}) {
  if (!origin) return !requireOrigin;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  // Same-origin match against request Host header
  if (config.allowSameOrigin && requestHost && parsed.host === requestHost) {
    return true;
  }

  return config.allowedOrigins.includes(parsed.origin);
}

/**
 * Safely extracts the client IP without blindly trusting client-supplied X-Forwarded-For.
 * Reads `trustProxyHops` entries from the RIGHT side of X-Forwarded-For.
 */
export function getClientIp(req) {
  const remote = (req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  if (config.trustProxyHops <= 0) {
    return remote;
  }
  const xff = (req.headers?.['x-forwarded-for'] || '').toString().trim();
  if (!xff) return remote;
  const hops = xff
    .split(',')
    .map((h) => h.trim().replace(/^::ffff:/, ''))
    .filter(Boolean);
  if (hops.length === 0) return remote;
  const idx = Math.max(0, hops.length - config.trustProxyHops);
  const candidate = hops[idx];
  // Basic IPv4/IPv6 character sanity check to prevent header-injection key pollution
  if (!/^[a-fA-F0-9:.]{3,45}$/.test(candidate)) {
    return remote;
  }
  return candidate;
}

/**
 * Computes a domain-separated HMAC-SHA256 pseudonymous fingerprint key.
 * Never returns raw IP addresses or unsalted reversible hashes.
 */
export function computeClientFingerprint(req) {
  const ip = getClientIp(req);
  const ua = (req.headers?.['user-agent'] || '').toString().slice(0, 200);
  return crypto
    .createHmac('sha256', FINGERPRINT_SECRET)
    .update(`${ip}|${ua}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Returns only safe public Firebase Web client configuration fields.
 * Never exposes server secrets or internal environment vars.
 */
export function getPublicFirebaseConfig() {
  return {
    apiKey: firebaseConfig.apiKey || '',
    appId: firebaseConfig.appId || '',
    authDomain: firebaseConfig.authDomain || '',
    messagingSenderId: firebaseConfig.messagingSenderId || '',
    projectId: firebaseConfig.projectId || '',
    storageBucket: firebaseConfig.storageBucket || '',
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId || '',
  };
}
