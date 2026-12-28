import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

function loadFirebaseConfig() {
  const cfgPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }
  return {
    projectId: process.env.GOOGLE_CLOUD_PROJECT || 'neon-lotus-q4flp',
    firestoreDatabaseId: process.env.FIRESTORE_DATABASE_ID || 'drift-chat-db',
  };
}

export const firebaseConfig = loadFirebaseConfig();

// Ephemeral HMAC key generated per server boot if AGE_ASSURANCE_SECRET is not provided.
// In production, supply a strong secret via Secret Manager / environment variable.
export const AGE_ASSURANCE_SECRET =
  process.env.AGE_ASSURANCE_SECRET || crypto.randomBytes(32).toString('hex');

export const config = {
  port: Number(process.env.PORT || 8080),
  host: process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1',
  isProduction: process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE),
  adapterMode: process.env.AGE_ASSURANCE_ADAPTER || 'sandbox_test',
  adminBootstrapEmail: (process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase(),
  sessionTtlMs: 2 * 60 * 60 * 1000, // 2 hours
  ageVerificationTtlMs: 60 * 60 * 1000, // 1 hour
  challengeTtlMs: 10 * 60 * 1000, // 10 minutes
  repeatMatchExcludeMs: 15 * 60 * 1000, // 15 minutes
  queueTimeoutMs: 5 * 60 * 1000, // 5 minutes
  maxMessageLength: 1200,
  allowedOrigins: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : [],
  iceServers: process.env.ICE_SERVERS_JSON
    ? JSON.parse(process.env.ICE_SERVERS_JSON)
    : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
  // Video AI moderation is strictly false until an SFU / frame-analysis pipeline is deployed.
  videoAiModerationActive: false,
  // Adult/explicit matching categories stay disabled pending legal & safety review (PRD §2.2).
  adultContentCategoryEnabled: false,
};
