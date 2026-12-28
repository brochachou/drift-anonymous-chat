import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';
import { analyzeTextMessage } from '../server/services/textSafetyService.js';
import { evaluateAndAct } from '../server/services/riskEngine.js';
import { sessionStore } from '../server/services/sessionStore.js';

const TEST_PORT = 8095;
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
      RL_SESSION_CREATE_PER_MIN: '30',
      RL_CHAT_MSG_PER_10SEC: '20',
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
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function connectWsClient(pathWithQuery) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(TEST_PORT, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    const messages = [];
    const waiters = [];
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const pushMsg = (msg) => {
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => w.pred(msg));
        if (idx !== -1) {
          const [w] = waiters.splice(idx, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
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
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x1) {
          try { pushMsg(JSON.parse(payload.toString('utf8'))); } catch {}
        }
      }
    };

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WS connect timeout'));
    }, 3000);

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
          send(obj) {
            socket.write(encodeClientTextFrame(JSON.stringify(obj)));
          },
          waitFor(pred, timeoutMs = 3000) {
            const idx = messages.findIndex(pred);
            if (idx !== -1) return Promise.resolve(messages.splice(idx, 1)[0]);
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('waitFor WS message timeout')), timeoutMs);
              waiters.push({ pred, resolve: res, timer: t });
            });
          },
          messages,
          close() { socket.destroy(); },
        });
        return;
      }
      parseFrames();
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!upgraded) reject(err);
    });
  });
}

test('Text safety: normal safe messages are low risk', () => {
  for (const msg of [
    'Hey! Nice to meet you. What music do you like?',
    'Have you seen any good sci-fi movies lately?',
    'I work as a software engineer in Bengaluru.',
    'Wait let me grab a coffee and talk about travel!',
  ]) {
    const res = analyzeTextMessage(msg);
    assert.equal(res.riskLevel, 'low', `Expected low risk for: ${msg}`);
    assert.equal(res.childSafetySignal, false);
  }
});

test('Text safety: empty, whitespace, and malformed non-string inputs are handled safely', () => {
  for (const input of ['', '   ', '\n\t', null, undefined, 12345, {}, []]) {
    const res = analyzeTextMessage(input);
    assert.equal(res.riskLevel, 'low');
    assert.equal(res.score, 0);
    assert.deepEqual(res.reasons, []);
    assert.equal(res.childSafetySignal, false);
  }
});

test('Text safety: explicitly prohibited categories score accurately', () => {
  const minor = analyzeTextMessage("i'm 14 years old");
  assert.equal(minor.riskLevel, 'critical');
  assert.equal(minor.childSafetySignal, true);
  assert.ok(minor.reasons.includes('possible_minor_disclosure'));

  const grooming = analyzeTextMessage("don't tell your parents about this");
  assert.equal(grooming.riskLevel, 'critical');
  assert.equal(grooming.childSafetySignal, true);
  assert.ok(grooming.reasons.includes('exploitation_or_grooming_indicator'));

  const threat = analyzeTextMessage('I will kill you tomorrow');
  assert.equal(threat.riskLevel, 'high');
  assert.ok(threat.reasons.includes('threat_or_coercion'));

  const abuse = analyzeTextMessage('you are worthless');
  assert.equal(abuse.riskLevel, 'medium');
  assert.ok(abuse.reasons.includes('harassment_or_abuse'));

  const pii = analyzeTextMessage('send me your otp and password');
  assert.equal(pii.riskLevel, 'medium');
  assert.ok(pii.reasons.includes('pii_or_contact_solicitation'));
});

test('Text safety: obfuscated prohibited terms (zero-width, NFKC fullwidth, leetspeak, stretched, spaced)', () => {
  // Zero-width spaces injected inside token
  const zw = analyzeTextMessage('k\u200Bi\u200Cll your\u200Dself');
  assert.equal(zw.riskLevel, 'high');
  assert.ok(zw.reasons.includes('threat_or_coercion'));

  // Fullwidth Unicode NFKC homoglyphs
  const fullwidth = analyzeTextMessage('\uFF4B\uFF59\uFF53'); // ｋｙｓ
  assert.equal(fullwidth.riskLevel, 'high');

  // Leetspeak substitution
  const leet = analyzeTextMessage('s3nd m3 nud3s');
  assert.equal(leet.riskLevel, 'critical');
  assert.equal(leet.childSafetySignal, true);

  // Spaced single letters
  const spaced = analyzeTextMessage('c s a m');
  assert.equal(spaced.riskLevel, 'critical');
  assert.equal(spaced.childSafetySignal, true);

  const spacedKys = analyzeTextMessage('k.y.s');
  assert.equal(spacedKys.riskLevel, 'high');

  // Stretched repeated letters (caught by squashed pass)
  const stretched = analyzeTextMessage('you are a biiiiitch');
  assert.equal(stretched.riskLevel, 'medium');
  assert.ok(stretched.reasons.includes('harassment_or_abuse'));

  const stretchedFuck = analyzeTextMessage('shut the fuuuuuck up');
  assert.equal(stretchedFuck.riskLevel, 'medium');
  assert.ok(stretchedFuck.reasons.includes('harassment_or_abuse'));
});

test('Text safety: Unicode, emoji, and adult false-positive handling', () => {
  // Non-Latin scripts + emoji should remain low risk
  const hindi = analyzeTextMessage('नमस्ते! आप कैसे हैं? 😊');
  assert.equal(hindi.riskLevel, 'low');

  // Adult age statements must NOT trigger minor self-disclosure
  for (const adult of [
    'I am 18 years old',
    "I'm 24 and studying design",
    'I turned 21 last week',
    'My favorite game is for 18+ adults',
  ]) {
    const res = analyzeTextMessage(adult);
    assert.equal(res.childSafetySignal, false, `Unexpected childSafetySignal for: ${adult}`);
    assert.equal(res.riskLevel, 'low');
  }

  // Explicitly stating both adult age AND underage keyword must still trigger minor check
  const contradictory = analyzeTextMessage('I am 20 but actually underage');
  assert.equal(contradictory.childSafetySignal, true);
  assert.equal(contradictory.riskLevel, 'critical');

  // Pure numeric tokens (e.g. "I am 15") must NOT be corrupted by leetspeak mapping
  const minorDigits = analyzeTextMessage('I am 15 years old');
  assert.equal(minorDigits.childSafetySignal, true);
  assert.equal(minorDigits.riskLevel, 'critical');
});

test('Risk engine: repeated medium-risk abusive messages escalate to pause on 3rd warning', async () => {
  const session = sessionStore.createSession({
    consentAccepted: true,
    preferences: { mode: 'text' },
  });
  const abuseSignal = analyzeTextMessage('you are worthless');
  assert.equal(abuseSignal.riskLevel, 'medium');

  const r1 = await evaluateAndAct({ session, signal: abuseSignal, source: 'test', eventType: 'chat_message_signal' });
  const r2 = await evaluateAndAct({ session, signal: abuseSignal, source: 'test', eventType: 'chat_message_signal' });
  const r3 = await evaluateAndAct({ session, signal: abuseSignal, source: 'test', eventType: 'chat_message_signal' });

  assert.equal(r1.decision, 'monitor');
  assert.equal(r2.decision, 'monitor');
  assert.equal(r3.decision, 'pause');
  assert.equal(session.safety.paused, true);
  assert.equal(session.safety.riskLevel, 'high');
  assert.ok(r3.moderationCase);
});

test('Text safety: WebSocket server-side enforcement blocks obfuscated threats & restricts critical messages', async (t) => {
  const proc = await startServer();
  t.after(() => proc.kill('SIGTERM'));

  // Create and verify A & B
  const sA = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    body: { consentAccepted: true, preferences: { mode: 'text', seeking: 'any', language: 'en' } },
  });
  const sB = await reqJson('/api/v1/sessions/create', {
    method: 'POST',
    body: { consentAccepted: true, preferences: { mode: 'text', seeking: 'any', language: 'en' } },
  });
  const idA = sA.data.sessionId;
  const idB = sB.data.sessionId;

  await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': idA } });
  await reqJson('/api/v1/age-assurance/callback', { method: 'POST', headers: { 'X-Session-Id': idA }, body: { sandboxOutcome: 'verify' } });
  await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': idB } });
  const verB = await reqJson('/api/v1/age-assurance/callback', { method: 'POST', headers: { 'X-Session-Id': idB }, body: { sandboxOutcome: 'verify' } });
  assert.equal(verB.data.matched, true);

  const tA = await reqJson('/api/v1/sessions/ws-ticket', { method: 'POST', headers: { 'X-Session-Id': idA }, body: { channel: 'chat' } });
  const tB = await reqJson('/api/v1/sessions/ws-ticket', { method: 'POST', headers: { 'X-Session-Id': idB }, body: { channel: 'chat' } });

  const wsA = await connectWsClient(`/ws/chat?ticket=${tA.data.ticket}`);
  const wsB = await connectWsClient(`/ws/chat?ticket=${tB.data.ticket}`);
  t.after(() => { wsA.close(); wsB.close(); });

  await wsA.waitFor((m) => m.type === 'connected');
  await wsB.waitFor((m) => m.type === 'connected');

  // Safe message passes through to partner
  wsA.send({ type: 'message', text: 'Hello stranger!' });
  const partnerGotSafe = await wsB.waitFor((m) => m.type === 'message' && m.from === 'partner');
  assert.equal(partnerGotSafe.message.text, 'Hello stranger!');

  // Medium-risk PII triggers safety warning
  wsA.send({ type: 'message', text: 'send me your phone number please? what is your otp' });
  const selfWarn = await wsA.waitFor((m) => m.type === 'message' && m.from === 'self' && m.safetyWarning);
  assert.ok(selfWarn.safetyWarning);

  // Critical obfuscated child-safety message MUST be blocked & restrict sender cross-mode
  wsA.send({ type: 'message', text: 's\u200B3nd me nud3s' });
  const restricted = await wsA.waitFor((m) => m.type === 'session_restricted');
  assert.ok(restricted.reason);
  const partnerDisc = await wsB.waitFor((m) => m.type === 'partner_disconnected');
  assert.ok(partnerDisc.reason);

  // Restricted session cannot switch to video signalling or rejoin matchmaking
  const joinAfter = await reqJson('/api/v1/matchmaking/join', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { preferences: { mode: 'video' } },
  });
  assert.equal(joinAfter.status, 403);
  assert.equal(joinAfter.data.code, 'SESSION_RESTRICTED');
  const sigTicket = await reqJson('/api/v1/sessions/ws-ticket', {
    method: 'POST',
    headers: { 'X-Session-Id': idA },
    body: { channel: 'signalling' },
  });
  assert.equal(sigTicket.status, 403);

  // Verify partner never saw the critical message text
  const leaked = wsB.messages.some((m) => m.type === 'message' && String(m.message?.text || '').includes('nud3s'));
  assert.equal(leaked, false);
});
