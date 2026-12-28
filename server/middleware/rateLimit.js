const buckets = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets.entries()) {
    if (now > entry.resetAt) buckets.delete(key);
  }
}, 60_000).unref?.();

export function createRateLimiter({ windowMs = 60_000, max = 60, keyPrefix = 'api' } = {}) {
  return (req, res, next) => {
    const ip =
      (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    const sessionKey = req.headers['x-session-id'] ? String(req.headers['x-session-id']).slice(0, 24) : '';
    const key = `${keyPrefix}:${ip}:${sessionKey}`;
    const now = Date.now();

    let entry = buckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      return res.status(429).json({
        error: 'Too many requests. Please slow down and try again shortly.',
      });
    }
    return next();
  };
}
