import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';
import { MemoryRateLimitStore, RedisRateLimitStore } from '../server/middleware/rateLimit.js';

const TEST_PORT = 8096;
const BASE = `http://localhost:${TEST_PORT}`;

function startServer(envOverrides = {}) {
  const proc = spawn('node', ['server.js'], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      ALLOW_EPHEMERAL_SECRETS: 'true',
      TRUST_PROXY_HOPS: '0',
      ALLOWED_ORIGINS: `http://localhost:${TEST_PORT}`,
      RL_SESSION_CREATE_PER_MIN: '20',
      RL_CHAT_MSG_PER_10SEC: '3',
      RL_WS_TICKET_PER_MIN: '20',
      RL_WS_UPGRADE_PER_MIN: '5',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server boot timeout')), 5000);
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Drift server')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${stderr}`));
      }
    });
  });
}

async function reqJson(pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const header = Buffer.alloc(2);
  header[0] = 0x81;
  header[1] = 0x80 | payload.length;
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function rawUpgradeStatus(pathWithQuery) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(TEST_PORT, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let resp = '';
    const t = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 3000);
    socket.on('connect', () => {
      socket.write([
        `GET ${pathWithQuery} HTTP/1.1`,
        `Host: localhost:${TEST_PORT}`,
        `Origin: http://localhost:${TEST_PORT}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => {
      resp += chunk.toString('utf8');
      if (resp.includes('\r\n\r\n')) {
        clearTimeout(t);
        socket.destroy();
        resolve(resp.split('\r\n')[0]);
      }
    });
    socket.on('error', (err) => { clearTimeout(t); reject(err); });
  });
}

function connectWsClient(pathWithQuery) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(TEST_PORT, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    const messages = [];
    const waiters = [];
    let upgraded = false;
    let closed = false;
    let buf = Buffer.alloc(0);

    const pushMsg = (msg) => {
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx !== -1) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
      messages.push(msg);
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x1) {
          try { pushMsg(JSON.parse(payload.toString('utf8'))); } catch {}
        }
        if (opcode === 0x8) {
          closed = true;
          socket.destroy();
        }
      }
    };

    const timer = setTimeout(() => { socket.destroy(); reject(new Error('WS connect timeout')); }, 3000);
    socket.on('connect', () => {
      socket.write([
        `GET ${pathWithQuery} HTTP/1.1`,
        `Host: localhost:${TEST_PORT}`,
        `Origin: http://localhost:${TEST_PORT}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = buf.subarray(0, sep).toString('utf8');
        buf = buf.subarray(sep + 4);
        if (!head.startsWith('HTTP/1.1 101')) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`WS rejected: ${head.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        clearTimeout(timer);
        parseFrames();
        resolve({
          send(obj) { socket.write(encodeClientTextFrame(JSON.stringify(obj))); },
          waitFor(pred, timeoutMs = 3000) {
            const idx = messages.findIndex(pred);
            if (idx !== -1) return Promise.resolve(messages.splice(idx, 1)[0]);
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('waitFor WS message timeout')), timeoutMs);
              waiters.push({ pred, resolve: res, timer: t });
            });
          },
          isClosed() { return closed || socket.destroyed; },
          close() { socket.destroy(); },
        });
        return;
      }
      parseFrames();
    });
    socket.on('close', () => { closed = true; });
    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!upgraded) reject(err);
    });
  });
}

test('WebSocket message rate limit persists across reconnects and simultaneous sockets', async (t) => {
  const proc = await startServer();
  t.after(() => proc.kill('SIGTERM'));

  const createVerified = async () => {
    const s = await reqJson('/api/v1/sessions/create', {
      method: 'POST',
      body: { consentAccepted: true, preferences: { mode: 'text', seeking: 'any', language: 'en' } },
    });
    const id = s.data.sessionId;
    await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': id } });
    const v = await reqJson('/api/v1/age-assurance/callback', {
      method: 'POST',
      headers: { 'X-Session-Id': id },
      body: { sandboxOutcome: 'verify' },
    });
    return { id, v };
  };

  const getTicket = async (id) => {
    const r = await reqJson('/api/v1/sessions/ws-ticket', {
      method: 'POST',
      headers: { 'X-Session-Id': id },
      body: { channel: 'chat' },
    });
    assert.equal(r.status, 200);
    return r.data.ticket;
  };

  const A = await createVerified();
  const B = await createVerified();
  assert.equal(B.v.data.matched, true);

  const wsB = await connectWsClient(`/ws/chat?ticket=${await getTicket(B.id)}`);
  let wsA1 = await connectWsClient(`/ws/chat?ticket=${await getTicket(A.id)}`);
  t.after(() => { wsB.close(); wsA1.close(); });

  await wsB.waitFor((m) => m.type === 'connected');
  await wsA1.waitFor((m) => m.type === 'connected');

  // 1. Send 2 normal messages (limit is 3 per 10s)
  for (let i = 1; i <= 2; i += 1) {
    wsA1.send({ type: 'message', text: `msg ${i}` });
    const echo = await wsA1.waitFor((m) => m.type === 'message' && m.from === 'self' && m.message.text === `msg ${i}`);
    assert.equal(echo.message.text, `msg ${i}`);
  }

  // 2. Disconnect & reconnect A -> allowance MUST NOT reset (only 1 message left)
  wsA1.close();
  await new Promise((r) => setTimeout(r, 80));

  const wsA2 = await connectWsClient(`/ws/chat?ticket=${await getTicket(A.id)}`);
  t.after(() => wsA2.close());
  await wsA2.waitFor((m) => m.type === 'connected');

  // 3rd message succeeds
  wsA2.send({ type: 'message', text: 'msg 3' });
  const echo3 = await wsA2.waitFor((m) => m.type === 'message' && m.from === 'self' && m.message.text === 'msg 3');
  assert.equal(echo3.message.text, 'msg 3');

  // 4th repeated message MUST be rate-limited (allowance persisted across reconnect!)
  wsA2.send({ type: 'message', text: 'msg 3' });
  const limited = await wsA2.waitFor((m) => m.type === 'error' && m.code === 'RATE_LIMITED');
  assert.ok(limited.retryAfterSec >= 1);

  // 3. Simultaneous second socket for A replaces wsA2 and STILL shares the same rate-limit state
  const wsA3 = await connectWsClient(`/ws/chat?ticket=${await getTicket(A.id)}`);
  t.after(() => wsA3.close());
  await wsA3.waitFor((m) => m.type === 'connected');

  wsA3.send({ type: 'message', text: 'bypass attempt' });
  const stillLimited = await wsA3.waitFor((m) => m.type === 'error' && m.code === 'RATE_LIMITED');
  assert.ok(stillLimited.retryAfterSec >= 1);

  // 4. Rapid reconnect attempts hit WS upgrade 429 limit (limit=6/min; already used 5 upgrades -> 6th OK, 7th 429)
  const t6 = await getTicket(A.id);
  const ws6 = await connectWsClient(`/ws/chat?ticket=${t6}`);
  ws6.close();
  const t7 = await getTicket(A.id);
  const status7 = await rawUpgradeStatus(`/ws/chat?ticket=${t7}`);
  assert.match(status7, /429 Too Many Requests/);
});

test('Rate-limit store failure behavior: unavailable Redis falls back safely to MemoryRateLimitStore', async () => {
  const fallback = new MemoryRateLimitStore();
  // Port 1 on localhost refuses connections immediately
  const store = new RedisRateLimitStore('redis://127.0.0.1:1', fallback, {
    timeoutMs: 150,
    failOpenToFallback: true,
  });

  const r1 = await store.consume('ws_msg:sess:SES-FALLBACK1', 2, 10_000, { enableCooldown: true });
  const r2 = await store.consume('ws_msg:sess:SES-FALLBACK1', 2, 10_000, { enableCooldown: true });
  const r3 = await store.consume('ws_msg:sess:SES-FALLBACK1', 2, 10_000, { enableCooldown: true });

  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.equal(r3.cooldownActive, true);
  assert.ok(r3.retryAfterSec >= 1);
});
