import crypto from 'node:crypto';
import { config, firebaseConfig } from '../config.js';
import { store } from '../repositories/firestoreStore.js';

const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts = null;
let certsExpiresAt = 0;

async function getGooglePublicCerts() {
  if (cachedCerts && Date.now() < certsExpiresAt) {
    return cachedCerts;
  }
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase signing certs (${res.status})`);
  }
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = await res.json();
  certsExpiresAt = Date.now() + Math.max(60, maxAgeSec - 60) * 1000;
  return cachedCerts;
}

function base64UrlToBuffer(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64');
}

/**
 * Cryptographically verifies a Firebase Auth RS256 ID token using Google's
 * public x509 signing certificates. Zero external dependencies.
 */
export async function verifyFirebaseIdToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(base64UrlToBuffer(headerB64).toString('utf8'));
  const payload = JSON.parse(base64UrlToBuffer(payloadB64).toString('utf8'));

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm or missing key ID');
  }

  const certs = await getGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Unknown signing key ID');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signatureOk = verifier.verify(certPem, base64UrlToBuffer(sigB64));
  if (!signatureOk) {
    throw new Error('Invalid token cryptographic signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIss = `https://securetoken.google.com/${firebaseConfig.projectId}`;

  if (payload.aud !== firebaseConfig.projectId) {
    throw new Error('Token audience mismatch');
  }
  if (payload.iss !== expectedIss) {
    throw new Error('Token issuer mismatch');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw new Error('Invalid token subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 60) {
    throw new Error('Token issued-at invalid');
  }

  return {
    uid: payload.sub,
    email: payload.email || '',
    email_verified: payload.email_verified === true,
    name: payload.name || payload.email || '',
    firebase: payload.firebase || {},
  };
}

export async function authenticateAdminRequest(req) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    const err = new Error('Authentication required. Sign in with Google.');
    err.status = 401;
    throw err;
  }

  let decoded;
  try {
    decoded = await verifyFirebaseIdToken(match[1].trim());
  } catch (verifyErr) {
    const err = new Error(`Invalid or expired authentication token: ${verifyErr.message}`);
    err.status = 401;
    throw err;
  }

  if (decoded.email_verified !== true || decoded.firebase?.sign_in_provider !== 'google.com') {
    const err = new Error('A verified Google Sign-In account is required for moderation access.');
    err.status = 403;
    throw err;
  }

  const profile = await store.ensureOrBootstrapAdmin(
    {
      uid: decoded.uid,
      email: decoded.email,
      displayName: decoded.name,
    },
    config.adminBootstrapEmail
  );

  if (!profile || !profile.active || !['admin', 'moderator', 'reviewer'].includes(profile.role)) {
    const err = new Error(
      'Your account is signed in, but does not hold an authorized moderation role.'
    );
    err.status = 403;
    throw err;
  }

  return {
    uid: decoded.uid,
    email: decoded.email,
    displayName: profile.displayName || decoded.name,
    role: profile.role,
  };
}
