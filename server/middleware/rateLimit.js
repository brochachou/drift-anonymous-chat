import net from 'node:net';
import tls from 'node:tls';
import { config, getClientIp } from '../config.js';

/**
 * Progressive cooldown escalation ladder (seconds) for repeated rate-limit violations.
 */
const COOLDOWN_STEPS_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000];

/**
 * Single-instance in-memory rate-limit store with TTL sweeping and progressive cooldown tracking.
 */
export class MemoryRateLimitStore {
  constructor() {
    this.counters = new Map(); // key -> { count, resetAt }
    this.strikes = new Map(); // key -> { strikes, cooldownUntil, expiresAt }

    this._timer = setInterval(() => this.sweep(), 60_000);
    if (this._timer.unref) this._timer.unref();
  }

  async consume(key, max, windowMs, { enableCooldown = true } = {}) {
    const now = Date.now();

    if (enableCooldown) {
      const strike = this.strikes.get(key);
      if (strike && strike.cooldownUntil > now) {
        return {
          allowed: false,
          limit: max,
          remaining: 0,
          resetAt: strike.cooldownUntil,
          retryAfterSec: Math.max(1, Math.ceil((strike.cooldownUntil - now) / 1000)),
          cooldownActive: true,
        };
      }
    }

    let entry = this.counters.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      this.counters.set(key, entry);
    }

    entry.count += 1;
    if (entry.count <= max) {
      return {
        allowed: true,
        limit: max,
        remaining: max - entry.count,
        resetAt: entry.resetAt,
        retryAfterSec: 0,
        cooldownActive: false,
      };
    }

    let retryAfterMs = Math.max(1_000, entry.resetAt - now);
    if (enableCooldown) {
      const prev = this.strikes.get(key);
      const nextStrikes = prev && now < prev.expiresAt ? prev.strikes + 1 : 1;
      const stepIdx = Math.min(COOLDOWN_STEPS_MS.length - 1, nextStrikes - 1);
      const cooldownMs = COOLDOWN_STEPS_MS[stepIdx];
      this.strikes.set(key, {
        strikes: nextStrikes,
        cooldownUntil: now + cooldownMs,
        expiresAt: now + 30 * 60_000,
      });
      retryAfterMs = cooldownMs;
    }

    return {
      allowed: false,
      limit: max,
      remaining: 0,
      resetAt: now + retryAfterMs,
      retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      cooldownActive: enableCooldown,
    };
  }

  async peekCooldown(key) {
    const now = Date.now();
    const strike = this.strikes.get(key);
    if (strike && strike.cooldownUntil > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((strike.cooldownUntil - now) / 1000)),
        resetAt: strike.cooldownUntil,
      };
    }
    return { allowed: true, retryAfterSec: 0, resetAt: now };
  }

  async reset(key) {
    this.counters.delete(key);
    this.strikes.delete(key);
  }

  sweep() {
    const now = Date.now();
    for (const [k, entry] of this.counters.entries()) {
      if (now >= entry.resetAt) this.counters.delete(k);
    }
    for (const [k, s] of this.strikes.entries()) {
      if (now >= s.expiresAt) this.strikes.delete(k);
    }
  }
}

/**
 * Minimal zero-dependency Redis RESP2 client adapter for shared multi-instance rate limiting.
 * Activates automatically when REDIS_URL is configured (redis:// or rediss://).
 */
export class RedisRateLimitStore {
  constructor(redisUrl, fallbackStore) {
    this.url = new URL(redisUrl);
    this.fallback = fallbackStore || new MemoryRateLimitStore();
    this.prefix = 'drift:rl:';
  }

  _encodeResp(args) {
    let out = `*${args.length}\r\n`;
    for (const arg of args) {
      const s = String(arg);
      out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
    }
    return out;
  }

  _sendPipeline(commands) {
    return new Promise((resolve, reject) => {
      const isTls = this.url.protocol === 'rediss:';
      const port = Number(this.url.port || 6379);
      const host = this.url.hostname;
      const socket = isTls
        ? tls.connect({ host, port, servername: host, timeout: 2500 })
        : net.connect({ host, port });

      const allCmds = [];
      if (this.url.password) {
        const authArgs = this.url.username
          ? ['AUTH', decodeURIComponent(this.url.username), decodeURIComponent(this.url.password)]
          : ['AUTH', decodeURIComponent(this.url.password)];
        allCmds.push(authArgs);
      }
      const skipCount = allCmds.length;
      allCmds.push(...commands);

      let buf = '';
      const responses = [];
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Redis command timeout'));
      }, 2500);

      socket.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      socket.on('connect', () => {
        socket.write(allCmds.map((c) => this._encodeResp(c)).join(''));
      });

      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (buf.includes('\r\n')) {
          const end = buf.indexOf('\r\n');
          const line = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (line.startsWith(':')) {
            responses.push(Number(line.slice(1)));
          } else if (line.startsWith('+')) {
            responses.push(line.slice(1));
          } else if (line.startsWith('-')) {
            clearTimeout(timer);
            socket.destroy();
            return reject(new Error(line.slice(1)));
          } else if (line.startsWith('$')) {
            const len = Number(line.slice(1));
            if (len === -1) responses.push(null);
            else if (buf.length < len + 2) {
              buf = `${line}\r\n${buf}`;
              return;
            } else {
              responses.push(buf.slice(0, len));
              buf = buf.slice(len + 2);
            }
          }
          if (responses.length >= allCmds.length) {
            clearTimeout(timer);
            socket.end();
            return resolve(responses.slice(skipCount));
          }
        }
      });
    });
  }

  async consume(key, max, windowMs, { enableCooldown = true } = {}) {
    const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
    const countKey = `${this.prefix}c:${key}`;
    const cdKey = `${this.prefix}cd:${key}`;
    const strikeKey = `${this.prefix}s:${key}`;

    try {
      const [cooldownPttl, count, pttl] = await this._sendPipeline([
        ['PTTL', cdKey],
        ['INCR', countKey],
        ['PTTL', countKey],
      ]);

      if (pttl < 0) {
        await this._sendPipeline([['EXPIRE', countKey, windowSec]]);
      }

      if (enableCooldown && cooldownPttl > 0) {
        return {
          allowed: false,
          limit: max,
          remaining: 0,
          resetAt: Date.now() + cooldownPttl,
          retryAfterSec: Math.max(1, Math.ceil(cooldownPttl / 1000)),
          cooldownActive: true,
        };
      }

      if (count <= max) {
        return {
          allowed: true,
          limit: max,
          remaining: max - count,
          resetAt: Date.now() + (pttl > 0 ? pttl : windowMs),
          retryAfterSec: 0,
          cooldownActive: false,
        };
      }

      let retryAfterMs = pttl > 0 ? pttl : windowMs;
      if (enableCooldown) {
        const [strikes] = await this._sendPipeline([
          ['INCR', strikeKey],
          ['EXPIRE', strikeKey, 1800],
        ]);
        const stepIdx = Math.min(COOLDOWN_STEPS_MS.length - 1, Math.max(0, strikes - 1));
        retryAfterMs = COOLDOWN_STEPS_MS[stepIdx];
        await this._sendPipeline([['PSETEX', cdKey, retryAfterMs, '1']]);
      }

      return {
        allowed: false,
        limit: max,
        remaining: 0,
        resetAt: Date.now() + retryAfterMs,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        cooldownActive: enableCooldown,
      };
    } catch {
      // Fail safely to local memory limiter rather than disabling rate limiting altogether
      return this.fallback.consume(key, max, windowMs, { enableCooldown });
    }
  }

  async peekCooldown(key) {
    const cdKey = `${this.prefix}cd:${key}`;
    try {
      const [cooldownPttl] = await this._sendPipeline([['PTTL', cdKey]]);
      if (cooldownPttl > 0) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil(cooldownPttl / 1000)),
          resetAt: Date.now() + cooldownPttl,
        };
      }
      return { allowed: true, retryAfterSec: 0, resetAt: Date.now() };
    } catch {
      return this.fallback.peekCooldown(key);
    }
  }

  async reset(key) {
    try {
      await this._sendPipeline([
        ['DEL', `${this.prefix}c:${key}`],
        ['DEL', `${this.prefix}cd:${key}`],
        ['DEL', `${this.prefix}s:${key}`],
      ]);
    } catch {}
    await this.fallback.reset(key);
  }
}

const memoryFallback = new MemoryRateLimitStore();
export const rateLimitStore = config.redisUrl
  ? new RedisRateLimitStore(config.redisUrl, memoryFallback)
  : memoryFallback;

export async function peekCooldown({ prefix, identifier, storeOverride = null }) {
  const backend = storeOverride || rateLimitStore;
  const safeId = String(identifier || 'unknown').slice(0, 128);
  const key = `${prefix}:${safeId}`;
  if (typeof backend.peekCooldown === 'function') {
    return backend.peekCooldown(key);
  }
  const strike = backend.strikes?.get?.(key);
  const now = Date.now();
  if (strike && strike.cooldownUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((strike.cooldownUntil - now) / 1000)),
      resetAt: strike.cooldownUntil,
    };
  }
  return { allowed: true, retryAfterSec: 0, resetAt: now };
}

export function applyRateLimitHeaders(res, result) {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, result.remaining)));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
  if (!result.allowed && result.retryAfterSec > 0) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
  }
}

export async function consumeRateLimit({
  prefix,
  identifier,
  max,
  windowMs,
  enableCooldown = true,
  storeOverride = null,
}) {
  const backend = storeOverride || rateLimitStore;
  const safeId = String(identifier || 'unknown').slice(0, 128);
  return backend.consume(`${prefix}:${safeId}`, max, windowMs, { enableCooldown });
}

export async function checkHttpRateLimit(
  req,
  res,
  { prefix, max, windowMs = 60_000, sessionKey = '', enableCooldown = true, storeOverride = null }
) {
  const ip = getClientIp(req);
  const ipResult = await consumeRateLimit({
    prefix: `${prefix}:ip`,
    identifier: ip,
    max,
    windowMs,
    enableCooldown,
    storeOverride,
  });
  applyRateLimitHeaders(res, ipResult);
  if (!ipResult.allowed) return ipResult;

  if (sessionKey) {
    const sessResult = await consumeRateLimit({
      prefix: `${prefix}:sess`,
      identifier: sessionKey,
      max,
      windowMs,
      enableCooldown,
      storeOverride,
    });
    applyRateLimitHeaders(res, sessResult);
    if (!sessResult.allowed) return sessResult;
  }

  return ipResult;
}

export function getRateLimitBackendName() {
  return config.redisUrl ? 'redis_resp_with_memory_fallback' : 'memory_single_instance';
}
