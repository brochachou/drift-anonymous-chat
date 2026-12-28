import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { MemoryRateLimitStore, RedisRateLimitStore } from '../server/middleware/rateLimit.js';

/**
 * Real stateful local mock RESP2 server implementing AUTH, GET, SET (+PX),
 * INCR, PTTL, EXPIRE, PSETEX, and DEL over TCP.
 */
function createMockResp2Server({
  requirePassword = null,
  requireUsername = null,
  malformedOnce = null,
  delayMs = 0,
  chunkedBytes = 0,
  dropConnection = false,
} = {}) {
  const data = new Map(); // key -> { value: string, expiresAt: number|null }
  const commandLog = [];
  let malformedUsed = false;

  const isExpired = (key) => {
    const entry = data.get(key);
    if (!entry) return true;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      data.delete(key);
      return true;
    }
    return false;
  };

  const parseRespCommands = (buf) => {
    const cmds = [];
    let off = 0;
    while (off < buf.length) {
      if (buf[off] !== 0x2a) return { cmds, rest: buf.subarray(off) }; // '*'
      const lineEnd = buf.indexOf('\r\n', off);
      if (lineEnd === -1) return { cmds, rest: buf.subarray(off) };
      const count = Number(buf.subarray(off + 1, lineEnd).toString('utf8'));
      let cur = lineEnd + 2;
      const args = [];
      let incomplete = false;
      for (let i = 0; i < count; i += 1) {
        if (cur >= buf.length || buf[cur] !== 0x24) { incomplete = true; break; }
        const lenEnd = buf.indexOf('\r\n', cur);
        if (lenEnd === -1) { incomplete = true; break; }
        const len = Number(buf.subarray(cur + 1, lenEnd).toString('utf8'));
        const start = lenEnd + 2;
        if (buf.length < start + len + 2) { incomplete = true; break; }
        args.push(buf.subarray(start, start + len).toString('utf8'));
        cur = start + len + 2;
      }
      if (incomplete) return { cmds, rest: buf.subarray(off) };
      cmds.push(args);
      off = cur;
    }
    return { cmds, rest: Buffer.alloc(0) };
  };

  const bulk = (val) => {
    if (val === null || val === undefined) return Buffer.from('$-1\r\n', 'utf8');
    const b = Buffer.from(String(val), 'utf8');
    return Buffer.concat([Buffer.from(`$${b.length}\r\n`, 'utf8'), b, Buffer.from('\r\n', 'utf8')]);
  };

  const server = net.createServer((socket) => {
    let authed = !requirePassword;
    let buf = Buffer.alloc(0);

    const writeResp = (payloadBuf) => {
      const send = () => {
        if (socket.destroyed) return;
        if (chunkedBytes > 0) {
          let i = 0;
          const pump = () => {
            if (socket.destroyed || i >= payloadBuf.length) return;
            socket.write(payloadBuf.subarray(i, i + chunkedBytes));
            i += chunkedBytes;
            setImmediate(pump);
          };
          pump();
        } else {
          socket.write(payloadBuf);
        }
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    };

    socket.on('data', (chunk) => {
      if (dropConnection) {
        socket.destroy();
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      const { cmds, rest } = parseRespCommands(buf);
      buf = rest;

      const out = [];
      for (const args of cmds) {
        const op = (args[0] || '').toUpperCase();
        commandLog.push(args);

        if (malformedOnce && !malformedUsed) {
          malformedUsed = true;
          out.push(Buffer.from(malformedOnce, 'utf8'));
          continue;
        }

        if (op === 'AUTH') {
          const user = args.length >= 3 ? args[1] : null;
          const pass = args.length >= 3 ? args[2] : args[1];
          const userOk = requireUsername ? user === requireUsername : true;
          const passOk = requirePassword ? pass === requirePassword : true;
          if (userOk && passOk) {
            authed = true;
            out.push(Buffer.from('+OK\r\n'));
          } else {
            authed = false;
            out.push(Buffer.from('-WRONGPASS invalid username-password pair\r\n'));
          }
          continue;
        }

        if (!authed) {
          out.push(Buffer.from('-NOAUTH Authentication required.\r\n'));
          continue;
        }

        if (op === 'GET') {
          const key = args[1];
          if (isExpired(key)) out.push(bulk(null));
          else out.push(bulk(data.get(key).value));
        } else if (op === 'SET') {
          const key = args[1];
          const val = args[2];
          let expiresAt = null;
          if (args[3]?.toUpperCase() === 'PX' && args[4]) {
            expiresAt = Date.now() + Number(args[4]);
          } else if (args[3]?.toUpperCase() === 'EX' && args[4]) {
            expiresAt = Date.now() + Number(args[4]) * 1000;
          }
          data.set(key, { value: String(val), expiresAt });
          out.push(Buffer.from('+OK\r\n'));
        } else if (op === 'PSETEX') {
          data.set(args[1], { value: String(args[3]), expiresAt: Date.now() + Number(args[2]) });
          out.push(Buffer.from('+OK\r\n'));
        } else if (op === 'INCR') {
          const key = args[1];
          if (isExpired(key)) {
            data.set(key, { value: '1', expiresAt: null });
            out.push(Buffer.from(':1\r\n'));
          } else {
            const entry = data.get(key);
            const next = Number(entry.value) + 1;
            entry.value = String(next);
            out.push(Buffer.from(`:${next}\r\n`));
          }
        } else if (op === 'EXPIRE') {
          const key = args[1];
          if (isExpired(key)) {
            out.push(Buffer.from(':0\r\n'));
          } else {
            data.get(key).expiresAt = Date.now() + Number(args[2]) * 1000;
            out.push(Buffer.from(':1\r\n'));
          }
        } else if (op === 'PTTL') {
          const key = args[1];
          if (isExpired(key)) out.push(Buffer.from(':-2\r\n'));
          else {
            const entry = data.get(key);
            if (entry.expiresAt === null) out.push(Buffer.from(':-1\r\n'));
            else out.push(Buffer.from(`:${Math.max(1, entry.expiresAt - Date.now())}\r\n`));
          }
        } else if (op === 'DEL') {
          let deleted = 0;
          for (const k of args.slice(1)) {
            if (data.delete(k)) deleted += 1;
          }
          out.push(Buffer.from(`:${deleted}\r\n`));
        } else {
          out.push(Buffer.from(`-ERR unknown command '${op}'\r\n`));
        }
      }

      if (out.length > 0) writeResp(Buffer.concat(out));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        data,
        commandLog,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('Redis RESP2: SET, GET, missing keys, expiration/TTL, and chunked framing', async (t) => {
  const srv = await createMockResp2Server({ chunkedBytes: 2 });
  t.after(() => srv.close());

  const client = new RedisRateLimitStore(`redis://127.0.0.1:${srv.port}`, new MemoryRateLimitStore(), {
    failOpenToFallback: false,
  });

  assert.equal(await client.get('missing:key'), null);
  assert.equal(await client.set('hello', 'world-UTF8-🔥'), 'OK');
  assert.equal(await client.get('hello'), 'world-UTF8-🔥');

  assert.equal(await client.set('temp', 'ephemeral', 120), 'OK');
  const ttl = await client.pttl('temp');
  assert.ok(ttl > 0 && ttl <= 150, `Expected positive TTL <= 150, got ${ttl}`);
  assert.equal(await client.get('temp'), 'ephemeral');

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(await client.get('temp'), null);
  assert.equal(await client.pttl('temp'), -2);
});

test('Redis RESP2: AUTH succeeds with valid credentials and rejects invalid password', async (t) => {
  const srv = await createMockResp2Server({ requireUsername: 'drift', requirePassword: 'secret-pass' });
  t.after(() => srv.close());

  const good = new RedisRateLimitStore(`redis://drift:secret-pass@127.0.0.1:${srv.port}`, null, {
    failOpenToFallback: false,
  });
  assert.equal(await good.set('authkey', 'ok'), 'OK');
  assert.equal(await good.get('authkey'), 'ok');

  const bad = new RedisRateLimitStore(`redis://drift:wrong-pass@127.0.0.1:${srv.port}`, null, {
    failOpenToFallback: false,
  });
  await assert.rejects(() => bad.get('authkey'), /WRONGPASS/);
});

test('Redis RESP2: rate-limit consume, cooldown, peekCooldown, reset, and concurrent requests', async (t) => {
  const srv = await createMockResp2Server();
  t.after(() => srv.close());

  const client = new RedisRateLimitStore(`redis://127.0.0.1:${srv.port}`, new MemoryRateLimitStore(), {
    failOpenToFallback: false,
  });

  // 10 concurrent consume calls with max=4 -> exactly 4 allowed, 6 denied
  const results = await Promise.all(
    Array.from({ length: 10 }, () => client.consume('concurrent:k', 4, 10_000, { enableCooldown: true }))
  );
  const allowedCount = results.filter((r) => r.allowed).length;
  const deniedCount = results.filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 4);
  assert.equal(deniedCount, 6);

  // Cooldown must now be active
  const peek = await client.peekCooldown('concurrent:k');
  assert.equal(peek.allowed, false);
  assert.ok(peek.retryAfterSec >= 1);

  // Reset clears keys and cooldown
  await client.reset('concurrent:k');
  const peekAfter = await client.peekCooldown('concurrent:k');
  assert.equal(peekAfter.allowed, true);
  const afterReset = await client.consume('concurrent:k', 4, 10_000);
  assert.equal(afterReset.allowed, true);
});

test('Redis RESP2: malformed responses, connection drop/reconnect, timeout, and error propagation', async (t) => {
  // Malformed response prefix
  const badSrv = await createMockResp2Server({ malformedOnce: '!INVALID\r\n' });
  t.after(() => badSrv.close());

  const client = new RedisRateLimitStore(`redis://127.0.0.1:${badSrv.port}`, new MemoryRateLimitStore(), {
    failOpenToFallback: false,
  });
  await assert.rejects(() => client.get('foo'), /Malformed RESP2/);

  // Reconnection after malformed response succeeds cleanly
  assert.equal(await client.set('foo', 'recovered'), 'OK');
  assert.equal(await client.get('foo'), 'recovered');

  // Connection closed unexpectedly mid-request
  const dropSrv = await createMockResp2Server({ dropConnection: true });
  t.after(() => dropSrv.close());
  const dropClient = new RedisRateLimitStore(`redis://127.0.0.1:${dropSrv.port}`, null, {
    failOpenToFallback: false,
  });
  await assert.rejects(() => dropClient.get('foo'), /connection closed/i);

  // Timeout handling
  const slowSrv = await createMockResp2Server({ delayMs: 250 });
  t.after(() => slowSrv.close());
  const slowClient = new RedisRateLimitStore(`redis://127.0.0.1:${slowSrv.port}`, null, {
    timeoutMs: 80,
    failOpenToFallback: false,
  });
  await assert.rejects(() => slowClient.get('foo'), /timeout/i);

  // Connection refused propagates when failOpenToFallback=false
  const closedClient = new RedisRateLimitStore('redis://127.0.0.1:1', null, {
    timeoutMs: 120,
    failOpenToFallback: false,
  });
  await assert.rejects(() => closedClient.consume('x', 1, 1000));

  // Connection refused falls back cleanly when failOpenToFallback=true
  const fallbackClient = new RedisRateLimitStore('redis://127.0.0.1:1', new MemoryRateLimitStore(), {
    timeoutMs: 120,
    failOpenToFallback: true,
  });
  const ok = await fallbackClient.consume('fb', 1, 1000);
  assert.equal(ok.allowed, true);
  const blocked = await fallbackClient.consume('fb', 1, 1000);
  assert.equal(blocked.allowed, false);
});
