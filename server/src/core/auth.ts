// Local authentication and role-based access control (SEC-01).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { now, httpErr } from './util';
import type { Queryable, Row } from '../db';
import type { Config } from '../config';
import type { Settings } from './settings';
import type { AuditFn } from './audit';

export const ROLES = ['Administrator', 'Manager', 'Operator', 'Viewer'] as const;
export type Role = typeof ROLES[number];
export const MODULES = ['erp', 'mes', 'cps', 'reports', 'system'] as const;
export type Module = typeof MODULES[number];
export type Level = 'read' | 'write';
type Perm = Level | 'none';

// 'write' implies 'read'. Mirrors the Role & Permission Matrix screen.
export const MATRIX: Record<Role, Record<Module, Perm>> = {
  Administrator: { erp: 'write', mes: 'write', cps: 'write', reports: 'write', system: 'write' },
  Manager: { erp: 'write', mes: 'write', cps: 'write', reports: 'write', system: 'read' },
  Operator: { erp: 'read', mes: 'write', cps: 'write', reports: 'write', system: 'read' },
  Viewer: { erp: 'read', mes: 'read', cps: 'read', reports: 'read', system: 'none' }
};

/** Specialist sign-off (NUT-04, VET-03, BRD-03): an attribute of a user, independent of role. */
export const SPECIALTIES = ['nutrition', 'veterinary', 'breeding'] as const;
export type Specialty = typeof SPECIALTIES[number];
export function parseSpecialties(v: unknown): Specialty[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : [];
  const out = list.map((x) => String(x).trim()).filter(Boolean);
  const bad = out.filter((x) => !(SPECIALTIES as readonly string[]).includes(x));
  if (bad.length) throw httpErr(400, `Unknown specialty: ${bad.join(', ')} (allowed: ${SPECIALTIES.join(', ')})`);
  return Array.from(new Set(out)) as Specialty[];
}
export const hasSpecialty = (u: { specialties?: string[] } | null | undefined, s: Specialty): boolean => !!u && Array.isArray(u.specialties) && u.specialties.includes(s);

export function can(role: string, module: string, level: Level): boolean {
  const p = (MATRIX[role as Role] || ({} as Record<string, Perm>))[module as Module] || 'none';
  return level === 'read' ? p === 'read' || p === 'write' : p === 'write';
}

export interface PublicUser {
  id: number; username: string; full_name: string; role: Role; status: string;
  must_change_password: boolean; last_login: string | null; created_at: string; locked_until: string | null;
  specialties: Specialty[];
}
export interface SessionUser extends PublicUser { sessionId: number }

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by auth.authenticate on every /api route except /api/auth/login. */
      user: SessionUser;
    }
  }
}

export function publicUser(u: Row): PublicUser {
  return { id: u.id, username: u.username, full_name: u.full_name, role: u.role, status: u.status, must_change_password: !!u.must_change_password, last_login: u.last_login, created_at: u.created_at, locked_until: u.locked_until, specialties: u.specialties ? String(u.specialties).split(',').filter(Boolean) as Specialty[] : [] };
}

export function validatePassword(pw: unknown): string | null {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters.';
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
    return 'Password must contain upper-case, lower-case, a digit and a symbol.';
  }
  return null;
}

const hashToken = (t: string): string => crypto.createHash('sha256').update(t).digest('hex');

export interface NewUser { username: string; full_name?: string; role: string; password: string; must_change_password?: number | boolean; specialties?: unknown }

export function createAuth({ sys, config, settings, audit }: { sys: Queryable; config: Config; settings: Settings; audit: AuditFn }) {
  const iter = config.security.pbkdf2Iterations;
  const hashPw = (pw: string, salt: string): Promise<string> => new Promise((resolve, reject) =>
    crypto.pbkdf2(pw, salt, iter, 64, 'sha512', (e, k) => (e ? reject(e) : resolve(k.toString('hex')))));
  const sessionMs = () => (Number(settings.get('session_minutes')) || config.security.sessionMinutes) * 60000;

  async function ensureAdmin(): Promise<{ username: string; password: string; file: string } | null> {
    const any = await sys.get('SELECT COUNT(*) AS c FROM sys_users');
    if (Number(any!.c) > 0) return null;
    // No shared default password: generate one, show it once, force a change on first login.
    const pw = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, 'x') + 'a1!A';
    await createUser({ username: 'admin', full_name: 'System Administrator', role: 'Administrator', password: pw, must_change_password: 1 }, true);
    const f = path.join(config.dataDir, 'INITIAL_ADMIN_PASSWORD.txt');
    fs.writeFileSync(f, `username: admin\npassword: ${pw}\nYou must change this password at first login. Delete this file afterwards.\n`);
    return { username: 'admin', password: pw, file: f };
  }

  async function createUser(u: NewUser, skipPolicy?: boolean): Promise<number> {
    if (!u.username || !/^[a-z0-9_.-]{3,32}$/i.test(u.username)) throw httpErr(400, 'Username must be 3-32 letters, digits, _ . or -');
    if (!(ROLES as readonly string[]).includes(u.role)) throw httpErr(400, `Role must be one of ${ROLES.join(', ')}`);
    const problem = skipPolicy ? null : validatePassword(u.password);
    if (problem) throw httpErr(400, problem);
    if (await sys.get('SELECT id FROM sys_users WHERE username = ?', [u.username])) throw httpErr(409, 'Username already exists');
    const salt = crypto.randomBytes(16).toString('hex');
    const r = await sys.run(
      'INSERT INTO sys_users (username, full_name, role, password_hash, salt, status, must_change_password, created_at, specialties) VALUES (?,?,?,?,?,?,?,?,?)',
      [u.username, u.full_name || u.username, u.role, await hashPw(u.password, salt), salt, 'active', u.must_change_password ? 1 : 0, now(), parseSpecialties(u.specialties).join(',') || null]);
    return r.lastId!;
  }

  async function setPassword(userId: number, pw: unknown, mustChange: boolean): Promise<void> {
    const problem = validatePassword(pw);
    if (problem) throw httpErr(400, problem);
    const salt = crypto.randomBytes(16).toString('hex');
    await sys.run('UPDATE sys_users SET password_hash = ?, salt = ?, must_change_password = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?',
      [await hashPw(pw as string, salt), salt, mustChange ? 1 : 0, userId]);
    await sys.run('DELETE FROM sys_sessions WHERE user_id = ?', [userId]);
  }

  async function login(username: unknown, password: unknown, ip?: string): Promise<{ token: string; user: PublicUser }> {
    const name = typeof username === 'string' ? username : '';
    const u = await sys.get('SELECT * FROM sys_users WHERE username = ?', [name]);
    const fail = async (msg: string): Promise<never> => {
      await audit({ module: 'Security', level: 'WARN', action: 'login.failed', username: name || '?', ip, detail: msg });
      throw httpErr(401, 'Invalid username or password');
    };
    if (!u) return fail('unknown user');
    if (u.status !== 'active') return fail('account disabled');
    if (u.locked_until && u.locked_until > now()) throw httpErr(423, `Account locked until ${u.locked_until}`);
    const h = await hashPw(typeof password === 'string' ? password : '', u.salt);
    if (!crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(u.password_hash, 'hex'))) {
      const attempts = Number(u.failed_attempts) + 1;
      const lock = attempts >= config.security.maxFailedLogins
        ? new Date(Date.now() + config.security.lockMinutes * 60000).toISOString() : null;
      await sys.run('UPDATE sys_users SET failed_attempts = ?, locked_until = ? WHERE id = ?', [lock ? 0 : attempts, lock, u.id]);
      return fail(lock ? 'locked after repeated failures' : 'bad password');
    }
    const token = crypto.randomBytes(32).toString('hex');
    await sys.run('INSERT INTO sys_sessions (token_hash, user_id, ip, created_at, expires_at) VALUES (?,?,?,?,?)',
      [hashToken(token), u.id, ip, now(), new Date(Date.now() + sessionMs()).toISOString()]);
    await sys.run('UPDATE sys_users SET failed_attempts = 0, locked_until = NULL, last_login = ? WHERE id = ?', [now(), u.id]);
    await audit({ module: 'Security', action: 'login', username: u.username, ip });
    return { token, user: publicUser(u) };
  }

  async function resolve(token: unknown): Promise<SessionUser | null> {
    if (typeof token !== 'string' || !token) return null;
    const s = await sys.get('SELECT * FROM sys_sessions WHERE token_hash = ?', [hashToken(token)]);
    if (!s) return null;
    if (s.expires_at < now()) { await sys.run('DELETE FROM sys_sessions WHERE id = ?', [s.id]); return null; }
    const u = await sys.get('SELECT * FROM sys_users WHERE id = ?', [s.user_id]);
    if (!u || u.status !== 'active') return null;
    // Sliding expiry.
    await sys.run('UPDATE sys_sessions SET expires_at = ? WHERE id = ?', [new Date(Date.now() + sessionMs()).toISOString(), s.id]);
    return Object.assign(publicUser(u), { sessionId: Number(s.id) });
  }

  async function logout(token: string | null): Promise<void> { if (token) await sys.run('DELETE FROM sys_sessions WHERE token_hash = ?', [hashToken(token)]); }

  function tokenFrom(req: Request): string | null {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7) : null;
  }

  /** Middleware: authenticate every /api request except login. */
  const authenticate: RequestHandler = (req, res, next) => {
    resolve(tokenFrom(req)).then((user) => {
      if (!user) return next(httpErr(401, 'Authentication required'));
      req.user = user;
      if (user.must_change_password && !(req.baseUrl + req.path).startsWith('/api/auth/')) return next(httpErr(403, 'Password change required', { code: 'PASSWORD_CHANGE_REQUIRED' }));
      return next();
    }).catch(next);
  };

  const requirePerm = (module: Module, level: Level): RequestHandler => (req: Request, res: Response, next: NextFunction) =>
    (can(req.user.role, module, level) ? next() : next(httpErr(403, `Your role (${req.user.role}) lacks ${level} access to ${module.toUpperCase()}`)));

  /** GET/HEAD need read access; anything else needs write. */
  const guardModule = (module: Module): RequestHandler => (req, res, next) =>
    requirePerm(module, req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write')(req, res, next);

  return { ROLES, MODULES, MATRIX, SPECIALTIES, can, ensureAdmin, createUser, setPassword, login, logout, resolve, tokenFrom, authenticate, requirePerm, guardModule, validatePassword };
}
export type Auth = ReturnType<typeof createAuth>;
