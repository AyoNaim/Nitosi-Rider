import type { Request, Response, NextFunction } from 'express';
import { AppError } from './errorHandler';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function rateLimit(options: { keyPrefix: string; windowMs: number; maxRequests: number }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const actor = req.authUser?.id ? `user:${req.authUser.id}` : ip;
    const key = `${options.keyPrefix}:${actor}`;
    const now = Date.now();
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSec = Math.ceil((existing.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSec));
      next(new AppError(429, 'RATE_LIMITED', 'Too many requests. Please pause briefly and try again.'));
      return;
    }

    existing.count += 1;
    next();
  };
}
