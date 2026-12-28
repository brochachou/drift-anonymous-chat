import crypto from 'node:crypto';
import { config, firebaseConfig } from '../config.js';
import { store } from '../repositories/firestoreStore.js';

const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts = null;
let certsExpiresAt = 0;

async function getGooglePublicCerts({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedCerts && Date.now() < certsExpiresAt) {
    return cachedCerts;
  }
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error('Unable to fetch signing certificates');
  }
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = await res.json();
  certsExpiresAt = Date.now() + Math.max(60, maxAgeSec - 60) * 1000;
  return cachedCerts;
}

function base64UrlToBuffer(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64');
}

async function checkTokenRevocationWithFirebase(uid, authTimeSec) {
  if (!config.checkTokenRevocation) return true;
  // Use Cloud Run metadata access token when available; skip gracefully in local tests without GCP creds
  let accessToken = process.env.GCP_ACCESS_TOKEN || '';
  if (!accessToken) {
    try {
      const metaRes = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(2000),
        }
      );
      if (metaRes.ok) {
        const meta = await metaRes.json();
        accessToken = meta.access_token || '';
      }
    } catch {
      // No metadata server (e.g. local non-GCP run)
      return true;
    }
  }
  if (!accessToken || !firebaseConfig.projectId) return true;

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/accounts:lookup`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ localId: [uid] }),
      signal: AbortSignal.timeout(4000),
    }
  );
  if (!res.ok) {
    throw new Error('Token revocation lookup failed');
  }
  const data = await res.json();
  const user = data?.users?.[0];
  if (!user || user.disabled === true) {
    return false;
  }
  if (user.validSince && Number(user.validSince) > authTimeSec) {
    return false;
  }
  return true;
}

/**
 * Cryptographically verifies a Firebase Auth RS256 ID token using Google's
 * public x509 signing certificates. Zero external dependencies.
 * Accepts optional `certsOverride` and `nowSecOverride` for deterministic unit tests.
 */
export async function verifyFirebaseIdToken(
  token,
  { certsOverride = null, nowSecOverride = null, skipRevocationCheck = false } = {}
) {
  if (typeof token !== 'string' || token.length < 30 || token.length > 8192) {
    throw new Error('Malformed token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(base64UrlToBuffer(headerB64).toString('utf8'));
  const payload = JSON.parse(base64UrlToBuffer(payloadB64).toString('utf8'));

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported token algorithm or missing key ID');
  }

  let certPem;
  if (certsOverride) {
    certPem = certsOverride[header.kid];
  } else {
    let certs = await getGooglePublicCerts();
    certPem = certs[header.kid];
    if (!certPem) {
      // Handle Google key rotation once smoothly
      certs = await getGooglePublicCerts({ forceRefresh: true });
      certPem = certs[header.kid];
    }
  }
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

  const nowSec = typeof nowSecOverride === 'number' ? nowSecOverride : Math.floor(Date.now() / 1000);
  const expectedIss = `https://securetoken.google.com/${firebaseConfig.projectId}`;

  if (!firebaseConfig.projectId || payload.aud !== firebaseConfig.projectId) {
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
  if (payload.exp - payload.iat > config.maxAdminTokenAgeSec + 60) {
    throw new Error('Token lifetime exceeds maximum allowed duration');
  }
  if (payload.auth_time !== undefined) {
    if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 60) {
      throw new Error('Token auth_time invalid');
    }
  }

  if (!skipRevocationCheck) {
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : payload.iat;
    const stillValid = await checkTokenRevocationWithFirebase(payload.sub, authTime);
    if (!stillValid) {
      throw new Error('Token has been revoked or user disabled');
    }
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '',
    email_verified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name.slice(0, 120) : '',
    firebase: payload.firebase || {},
  };
}

export async function authenticateAdminRequest(req, allowedRoles = ['admin', 'moderator', 'reviewer']) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!match) {
    const err = new Error('Authentication required.');
    err.status = 401;
    err.expose = true;
    throw err;
  }

  let decoded;
  try {
    decoded = await verifyFirebaseIdToken(match[1].trim());
  } catch {
    // Do not leak internal certificate, revocation, or JWT validation details to client
    const err = new Error('Invalid or expired authentication token.');
    err.status = 401;
    err.expose = true;
    throw err;
  }

  if (decoded.email_verified !== true || decoded.firebase?.sign_in_provider !== 'google.com') {
    const err = new Error('A verified Google Sign-In account is required.');
    err.status = 403;
    err.expose = true;
    throw err;
  }

  const profile = await store.ensureOrBootstrapAdmin(
    {
      uid: decoded.uid,
      email: decoded.email,
      displayName: decoded.name,
    },
    config.adminAllowedEmails,
    { allowOpenDevBootstrap: config.adminAllowOpenDevBootstrap }
  );

  if (!profile || !profile.active || !['admin', 'moderator', 'reviewer'].includes(profile.role)) {
    const err = new Error('Forbidden: account does not hold an authorized moderation role.');
    err.status = 403;
    err.expose = true;
    throw err;
  }

  if (!allowedRoles.includes(profile.role)) {
    const err = new Error('Forbidden: insufficient role privileges for this action.');
    err.status = 403;
    err.expose = true;
    throw err;
  }

  return {
    uid: decoded.uid,
    email: decoded.email,
    displayName: profile.displayName || decoded.name || decoded.email,
    role: profile.role,
  };
}
