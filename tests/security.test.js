import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';

const TEST_PORT = 8094;
const BASE = `http://localhost:${TEST_PORT}`;

async function startServer(envOverrides = {}) {
  const proc = spawn('node', ['server.js'], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      ALLOW_EPHEMERAL_SECRETS: 'true',
      TRUST_PROXY_HOPS: '0',
      ALLOWED_ORIGINS: 'https://allowed.drift.example,http://localhost:8094',
      RL_SESSION_CREATE_PER_MIN: '5',
      RL_SESSION_CREATE_PER_HOUR: '20',
      RL_AGE_START_PER_MIN: '6',
      RL_AGE_CALLBACK_PER_MIN: '8',
      RL_MATCH_JOIN_PER_MIN: '8',
      RL_REPORT_PER_MIN: '4',
      RL_WS_UPGRADE_PER_MIN: '12',
      RL_ADMIN_AUTH_FAIL_PER_15MIN: '3',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server boot timeout')), 5000);
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Drift server')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${stderr}`));
      }
    });
  });

  return proc;
}

async function reqJson(pathname, { method = 'GET', body = undefined, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, headers: res.headers, data };
}

function rawWsUpgrade({ path, origin = '', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(TEST_PORT, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    const reqLines = [
      `GET ${path} HTTP/1.1`,
      `Host: localhost:${TEST_PORT}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    if (origin) reqLines.push(`Origin: ${origin}`);
    for (const [k, v] of Object.entries(headers)) {
      reqLines.push(`${k}: ${v}`);
    }
    reqLines.push('', '');

    let response = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WS upgrade timeout'));
    }, 3000);

    socket.on('connect', () => socket.write(reqLines.join('\r\n')));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.includes('\r\n\r\n')) {
        clearTimeout(timer);
        const statusLine = response.split('\r\n')[0];
        socket.destroy();
        resolve({ statusLine, raw: response });
      }
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function signTestJwt(payload, privateKeyPem, kid = 'test-kid-1') {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const headerB64 = b64u({ alg: 'RS256', typ: 'JWT', kid });
  const payloadB64 = b64u(payload);
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sig = signer.sign(privateKeyPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

test('Phase 1: Env validation fails closed in production without AGE_ASSURANCE_SECRET', async () => {
  const child = spawn(
    'node',
    ['--input-type=module', '-e', "import('./server/config.js').then(() => console.log('UNEXPECTED_OK'))"],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        ALLOW_EPHEMERAL_SECRETS: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.notEqual(code, 0, 'Production boot must fail without AGE_ASSURANCE_SECRET');
});

test('Phase 1: Wildcard CORS origin is rejected during config validation', async () => {
  const child = spawn(
    'node',
    [
      '--input-type=module',
      '-e',
      "import { validateConfig } from './server/config.js'; validateConfig();",
    ],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        ALLOWED_ORIGINS: '*',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.notEqual(code, 0, 'Wildcard ALLOWED_ORIGINS must be rejected');
});

test('Production UI gating: /api/v1/health sets sandboxDevToolsEnabled=false in production', async (t) => {
  const prodPort = 8099;
  const prodProc = spawn('node', ['server.js'], {
    env: {
      PATH: process.env.PATH,
      PORT: String(prodPort),
      NODE_ENV: 'production',
      ALLOW_EPHEMERAL_SECRETS: 'true',
      AGE_ASSURANCE_ADAPTER: 'sandbox_test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => prodProc.kill('SIGTERM'));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Prod test server boot timeout')), 5000);
    prodProc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Drift server')) {
        clearTimeout(timer);
        resolve();
      }
    });
    prodProc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Prod server exited early (${code})`));
      }
    });
  });

  const res = await fetch(`http://localhost:${prodPort}/api/v1/health`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.sandboxDevToolsEnabled, false, 'Sandbox dev controls must be hidden in production');
  assert.equal(data.publicVideoEnabled, false, 'Public video must stay disabled in production until safety controls are active');
  assert.equal(data.ageAssuranceMode, 'sandbox');
});

test('Development UI gating: /api/v1/health enables sandbox dev tools in development mode', async (t) => {
  const devPort = 8098;
  const devProc = spawn('node', ['server.js'], {
    env: {
      PATH: process.env.PATH,
      PORT: String(devPort),
      NODE_ENV: 'development',
      ALLOW_EPHEMERAL_SECRETS: 'true',
      AGE_ASSURANCE_ADAPTER: 'sandbox_test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => devProc.kill('SIGTERM'));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Dev test server boot timeout')), 5000);
    devProc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Drift server')) {
        clearTimeout(timer);
        resolve();
      }
    });
    devProc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Dev server exited early (${code})`));
      }
    });
  });

  const res = await fetch(`http://localhost:${devPort}/api/v1/health`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.sandboxDevToolsEnabled, true);
  assert.equal(data.publicVideoEnabled, true);
  assert.equal(data.ageAssuranceMode, 'sandbox');
});

test('Phase 1: RS256 Firebase ID token verification rejects invalid, expired, and oversized lifetime tokens', async () => {
  const { verifyFirebaseIdToken } = await import('../server/middleware/auth.js');
  const { firebaseConfig } = await import('../server/config.js');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const certs = { 'test-kid-1': pubPem };
  const nowSec = Math.floor(Date.now() / 1000);

  const validToken = signTestJwt(
    {
      aud: firebaseConfig.projectId,
      iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
      sub: 'user_abc123',
      email: 'admin@example.com',
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
      auth_time: nowSec - 10,
      firebase: { sign_in_provider: 'google.com' },
    },
    privPem
  );
  const verified = await verifyFirebaseIdToken(validToken, {
    certsOverride: certs,
    nowSecOverride: nowSec,
    skipRevocationCheck: true,
  });
  assert.equal(verified.uid, 'user_abc123');
  assert.equal(verified.email_verified, true);

  // Expired token
  const expiredToken = signTestJwt(
    {
      aud: firebaseConfig.projectId,
      iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
      sub: 'user_abc123',
      iat: nowSec - 600,
      exp: nowSec - 10,
    },
    privPem
  );
  await assert.rejects(() =>
    verifyFirebaseIdToken(expiredToken, {
      certsOverride: certs,
      nowSecOverride: nowSec,
      skipRevocationCheck: true,
    })
  );

  // Tampered payload
  const parts = validToken.split('.');
  const fakePayload = Buffer.from(JSON.stringify({ sub: 'attacker' })).toString('base64url');
  await assert.rejects(() =>
    verifyFirebaseIdToken(`${parts[0]}.${fakePayload}.${parts[2]}`, {
      certsOverride: certs,
      nowSecOverride: nowSec,
      skipRevocationCheck: true,
    })
  );

  // Excessive lifetime (> 1h)
  const longLived = signTestJwt(
    {
      aud: firebaseConfig.projectId,
      iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
      sub: 'user_abc123',
      iat: nowSec - 10,
      exp: nowSec + 86400,
    },
    privPem
  );
  await assert.rejects(() =>
    verifyFirebaseIdToken(longLived, {
      certsOverride: certs,
      nowSecOverride: nowSec,
      skipRevocationCheck: true,
    })
  );
});

test('Phase 1: Trusted proxy IP parsing ignores spoofed X-Forwarded-For locally', async () => {
  const { getClientIp } = await import('../server/config.js');
  const fakeReq = {
    socket: { remoteAddress: '203.0.113.99' },
    headers: { 'x-forwarded-for': '198.51.100.1, 198.51.100.2' },
  };
  assert.equal(getClientIp(fakeReq), '203.0.113.99');
});

test('Phase 1: Live HTTP/WS security, CORS, cross-session, auth, rate limit, and matchmaking suite', async (t) => {
  const proc = await startServer();
  t.after(() => proc.kill('SIGTERM'));

  // 1. Security headers present & public config leaks no secrets
  const healthRes = await reqJson('/api/v1/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.headers.get('x-frame-options'), 'SAMEORIGIN');
  const csp = healthRes.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /style-src 'self'(;|$)/);
  assert.match(csp, /font-src 'self'(;|$)/);
  assert.match(csp, /form-action 'self'(;|$)/);
  assert.equal(csp.includes("'unsafe-inline'"), false, 'CSP must not allow unsafe-inline');
  assert.match(healthRes.headers.get('permissions-policy') || '', /camera=\(self\)/);

  // Verify zero inline style attributes or <style> tags remain in public/
  const fs = await import('node:fs');
  const path = await import('node:path');
  const publicDir = path.join(process.cwd(), 'public');
  for (const name of fs.readdirSync(publicDir)) {
    if (!/\.(html|js|mjs|css)$/.test(name)) continue;
    const content = fs.readFileSync(path.join(publicDir, name), 'utf8');
    assert.equal(/\bstyle\s*=/.test(content), false, `Found inline style= in public/${name}`);
    assert.equal(/<style\b/i.test(content), false, `Found <style> block in public/${name}`);
  }

  const fbCfg = await reqJson('/api/v1/config/firebase');
  assert.equal(fbCfg.status, 200);
  assert.equal(fbCfg.data.AGE_ASSURANCE_SECRET, undefined);
  assert.equal(fbCfg.data.private_key, undefined);

  // 2. CORS restrictions (untrusted origin blocked 403, approved origin allowed)
  const badOrigin = await reqJson('/api/v1/health', {
    headers: { Origin: 'https://evil-attacker.example' },
  });
  assert.equal(badOrigin.status, 403);

  const goodOrigin = await reqJson('/api/v1/health', {
    headers: { Origin: 'https://allowed.drift.example' },
  });
  assert.equal(goodOrigin.status, 200);
  assert.equal(goodOrigin.headers.get('access-control-allow-origin'), 'https://allowed.drift.example');

  // 3. Unauthorized API access & invalid session tokens
  assert.equal((await reqJson('/api/v1/sessions/status')).status, 404);
  assert.equal(
    (await reqJson('/api/v1/sessions/status', { headers: { 'X-Session-Id': 'invalid-id' } })).status,
    404
  );

  // Create two legitimate compatible sessions (A and B)
  const sA = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    body: {
      consentAccepted: true,
      preferences: { mode: 'text', intention: 'general', identity: 'woman', seeking: 'men', language: 'en', interests: ['Music'] },
    },
  });
  assert.equal(sA.status, 201);
  const idA = sA.data.sessionId;
  const refA = sA.data.session.sessionRef;
  assert.equal(sA.data.session.sessionId, undefined);
  assert.equal(sA.data.session.clientFingerprintHash, undefined);

  // Reject HTTP query-string sessionId (prevent log leakage)
  const queryBypass = await reqJson(`/api/v1/sessions/status?sessionId=${idA}`);
  assert.equal(queryBypass.status, 404);

  // Verify A
  await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': idA } });
  const spoof = await reqJson('/api/v1/age-assurance/callback', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { age_verified: true },
  });
  assert.equal(spoof.status, 403);

  const okA = await reqJson('/api/v1/age-assurance/callback', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { sandboxOutcome: 'verify' },
  });
  assert.equal(okA.status, 200);
  assert.equal(okA.data.session.ageAssurance.verified, true);

  // Create & verify B -> must match A and NEVER expose A's sessionId or sessionRef
  const sB = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    body: {
      consentAccepted: true,
      preferences: { mode: 'text', intention: 'general', identity: 'man', seeking: 'women', language: 'en', interests: ['Music'] },
    },
  });
  assert.equal(sB.status, 201);
  const idB = sB.data.sessionId;
  await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': idB } });
  const okB = await reqJson('/api/v1/age-assurance/callback', {
    method: 'POST',
    headers: { 'X-Session-Id': idB },
    body: { sandboxOutcome: 'verify' },
  });
  assert.equal(okB.status, 200);
  assert.equal(okB.data.matched, true);
  assert.equal(JSON.stringify(okB.data).includes(idA), false, 'Partner sessionId must never leak');
  assert.equal(JSON.stringify(okB.data).includes(refA), false, 'Partner sessionRef must never leak');

  // 4. WebSocket authentication: raw query ?sessionId= rejected, CSWSH Origin rejected, single-use ticket accepted ONCE
  const rawQueryWs = await rawWsUpgrade({ path: `/ws/chat?sessionId=${idA}` });
  assert.match(rawQueryWs.statusLine, /401/);

  const ticketRes = await reqJson('/api/v1/sessions/ws-ticket', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { channel: 'chat' },
  });
  assert.equal(ticketRes.status, 200);
  const ticket = ticketRes.data.ticket;

  const cswshWs = await rawWsUpgrade({
    path: `/ws/chat?ticket=${ticket}`,
    origin: 'https://evil-attacker.example',
  });
  assert.match(cswshWs.statusLine, /403/);

  const validWs = await rawWsUpgrade({
    path: `/ws/chat?ticket=${ticket}`,
    origin: `http://localhost:${TEST_PORT}`,
  });
  assert.match(validWs.statusLine, /101/);

  // Reusing the SAME ticket must fail 401
  const replayWs = await rawWsUpgrade({
    path: `/ws/chat?ticket=${ticket}`,
    origin: `http://localhost:${TEST_PORT}`,
  });
  assert.match(replayWs.statusLine, /401/);

  // 5. Cross-session isolation: Session B cannot claim Session A's assertion challenge
  await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': idA } });
  const mismatch = await reqJson('/api/v1/age-assurance/callback', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { sandboxOutcome: 'mismatch_session' },
  });
  assert.equal(mismatch.status, 403);

  // 6. Admin endpoints reject missing/invalid tokens AND trigger 429 progressive lockout after 3 failures
  const adminNoAuth = await reqJson('/api/v1/admin/overview');
  assert.equal(adminNoAuth.status, 401);
  const adminBadJwt1 = await reqJson('/api/v1/admin/overview', {
    headers: { Authorization: 'Bearer not-a-real-jwt' },
  });
  assert.equal(adminBadJwt1.status, 401);
  assert.equal(adminBadJwt1.data.error, 'Invalid or expired authentication token.');
  await reqJson('/api/v1/admin/overview', {
    headers: { Authorization: 'Bearer not-a-real-jwt' },
  });
  const adminLocked = await reqJson('/api/v1/admin/overview', {
    headers: { Authorization: 'Bearer not-a-real-jwt' },
  });
  assert.equal(adminLocked.status, 429);
  assert.ok(Number(adminLocked.headers.get('retry-after')) >= 1);

  // 7. Repeated session creation rate limit (limit=5/min; already created 2 -> 3 more pass, 6th returns 429)
  for (let i = 0; i < 3; i += 1) {
    const r = await reqJson('/api/v1/sessions/create', {
      method: 'POST',
      body: { consentAccepted: true, preferences: { mode: 'text' } },
    });
    assert.equal(r.status, 201);
  }
  const rateLimited = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    body: { consentAccepted: true, preferences: { mode: 'text' } },
  });
  assert.equal(rateLimited.status, 429);
  assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);

  // Attempt to bypass IP rate limit by spoofing X-Forwarded-For must STILL be blocked 429
  const spoofedIp = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    headers: { 'X-Forwarded-For': '198.51.100.250' },
    body: { consentAccepted: true, preferences: { mode: 'text' } },
  });
  assert.equal(spoofedIp.status, 429);
});
