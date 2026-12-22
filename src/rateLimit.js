import { AppError } from './errors.js';

/**
 * Small fixed-window, in-memory rate limiter keyed by client IP.
 * For multi-instance deployments, put a shared limiter at the edge as well.
 */
export function createRateLimiter({ windowMs, max, bucket }) {
  const hits = new Map();

  function sweep(now) {
    if (hits.size < 1000) return;
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }

  return function rateLimit(req, res, next) {
    const now = Date.now();
    sweep(now);
    const key = `${bucket}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return next(new AppError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.'));
    }
    return next();
  };
}
