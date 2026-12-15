import crypto from 'crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

export const now = (): string => new Date().toISOString();
export const today = (): string => now().slice(0, 10);

export interface HttpError extends Error {
  status: number;
  extra?: Record<string, unknown>;
  type?: string;
}

export function httpErr(status: number, message: string, extra?: Record<string, unknown>): HttpError {
  const e = new Error(message) as HttpError;
  e.status = status;
  if (extra) e.extra = extra;
  return e;
}

/** Wrap async express handlers so rejections reach the error middleware. */
export const ah = (fn: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler =>
  (req, res, next) => { Promise.resolve(fn(req, res, next)).catch(next); };

export function requireFields(body: Record<string, unknown>, fields: string[]): void {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === null || String(body[f]).trim() === '');
  if (missing.length) throw httpErr(400, `Missing required field(s): ${missing.join(', ')}`);
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): asserts value is T {
  if (!allowed.includes(value as T)) throw httpErr(400, `${field} must be one of: ${allowed.join(', ')}`);
}

export function isDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export interface Paging { size: number; page: number; offset: number }
export function paging(q: Record<string, unknown>): Paging {
  const size = Math.min(Math.max(parseInt(String(q.pageSize), 10) || 10, 1), 200);
  const page = Math.max(parseInt(String(q.page), 10) || 1, 1);
  return { size, page, offset: (page - 1) * size };
}

export const sha256 = (buf: string | Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

export const uuid = (): string => {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** Deterministic JSON (sorted keys) so checksums and signatures are stable. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

/** Query-string value as a string ('' when absent or repeated). */
export const qs = (v: unknown): string => (typeof v === 'string' ? v : '');
