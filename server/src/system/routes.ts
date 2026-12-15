import express, { Router, RequestHandler } from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { ah, httpErr, paging, now, qs } from '../core/util';
import { publicUser, Auth, MODULES, parseSpecialties } from '../core/auth';
import { DOMAINS, DOMAIN_LABEL } from '../db/schema';
import type { Param } from '../db';
import type { AuditFn } from '../core/audit';
import type { Ctx } from '../app';

// CPU usage sampled over a fixed 5 s window in the background (os.loadavg is always 0
// on Windows; sampling between API calls gave noisy values when calls were close together).
function cpuTimes() {
  return os.cpus().reduce((a, c) => {
    const t = c.times;
    a.total += t.user + t.nice + t.sys + t.idle + t.irq; a.idle += t.idle; return a;
  }, { total: 0, idle: 0 });
}
let lastCpu = cpuTimes(); let cpuValue: number | null = null;
setInterval(() => {
  const t = cpuTimes();
  // Some Windows builds never advance the idle counter: report "unknown" rather than 100 %.
  if (t.idle === lastCpu.idle) cpuValue = null;
  else if (t.total > lastCpu.total) cpuValue = Math.round((1 - (t.idle - lastCpu.idle) / (t.total - lastCpu.total)) * 1000) / 10;
  lastCpu = t;
}, 5000).unref();

function dirSize(dir: string): number {
  let s = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    s += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return s;
}

function lanAddresses() {
  const out: { iface: string; address: string; netmask: string }[] = [];
  const ifs = os.networkInterfaces();
  for (const n of Object.keys(ifs)) for (const a of ifs[n] || []) if (a.family === 'IPv4' && !a.internal) out.push({ iface: n, address: a.address, netmask: a.netmask });
  return out;
}

export function authRoutes({ auth, audit }: { auth: Auth; audit: AuditFn }): Router {
  const r = express.Router();
  r.post('/login', ah(async (req, res) => res.json(await auth.login(req.body.username, req.body.password, req.ip))));
  r.use(auth.authenticate);
  r.get('/me', (req, res) => {
    const perms: Record<string, string> = {};
    MODULES.forEach((m) => { perms[m] = auth.can(req.user.role, m, 'write') ? 'write' : auth.can(req.user.role, m, 'read') ? 'read' : 'none'; });
    res.json({ user: req.user, permissions: perms });
  });
  r.post('/logout', ah(async (req, res) => { await auth.logout(auth.tokenFrom(req)); res.json({ ok: true }); }));
  r.post('/change-password', ah(async (req, res) => {
    // Re-check the current password before changing it.
    await auth.login(req.user.username, req.body.current_password, req.ip).catch(() => { throw httpErr(400, 'Current password is incorrect'); });
    if (req.body.current_password === req.body.new_password) throw httpErr(400, 'New password must differ from the current one');
    await auth.setPassword(req.user.id, req.body.new_password, false);
    await audit({ module: 'Security', action: 'password.change', username: req.user.username, ip: req.ip });
    res.json({ ok: true, relogin: true });
  }));
  return r;
}

export function systemRoutes(ctx: Ctx): Router {
  const { db, auth, audit, backup, settings, hub, services, config, startedAt } = ctx;
  const sys = db.sys;
  const r = express.Router();
  r.use(auth.guardModule('system'));
  const supervisor: RequestHandler = (req, res, next) => (['Administrator', 'Manager'].includes(req.user.role) ? next() : next(httpErr(403, 'Requires Manager or Administrator')));
  const u = (req: express.Request) => req.user.username;

  /** Tables grouped by owning application, with row counts. */
  async function databaseInfo() {
    const counts = new Map((await db.engine.tableRows()).map((t) => [t.table, t.rows]));
    return {
      database: db.schema.database,
      dialect: db.engine.dialect,
      location: db.engine.location(),
      size_bytes: db.engine.sizeBytes(),
      schema_file: 'server/livestock.sql',
      domains: DOMAINS.map((d) => {
        const tables = db.schema.tables.filter((t) => t.domain === d).map((t) => ({ table: t.name, rows: counts.get(t.name) || 0, columns: t.columns.length }));
        return { name: d, label: DOMAIN_LABEL[d], tables, rows: tables.reduce((s, t) => s + t.rows, 0) };
      })
    };
  }

  r.get('/status', ah(async (req, res) => {
    const mem = { total: os.totalmem(), free: os.freemem() };
    const info = await databaseInfo();
    const recent = await sys.all('SELECT * FROM sys_audit_log ORDER BY id DESC LIMIT 8');
    const lastBackup = await sys.get('SELECT name, status, created_at, size_bytes FROM sys_backups ORDER BY created_at DESC LIMIT 1');
    res.json({
      system_name: settings.get('system_name'), version: ctx.version, node: process.version, platform: `${os.type()} ${os.release()}`, hostname: os.hostname(),
      deployment: 'Local / offline', uptime_s: Math.round((Date.now() - startedAt) / 1000), os_uptime_s: Math.round(os.uptime()),
      cpu_percent: cpuValue, cpu_count: os.cpus().length, memory: mem, memory_percent: Math.round((1 - mem.free / mem.total) * 1000) / 10,
      process_rss: process.memoryUsage().rss, data_dir_bytes: dirSize(config.dataDir), db_driver: config.db.driver,
      database: { name: info.database, dialect: info.dialect, size_bytes: info.size_bytes, tables: db.schema.tables.length },
      clients: hub.list().length, lan_addresses: lanAddresses(), port: config.port, services: services(), recent_events: recent, last_backup: lastBackup
    });
  }));
  r.get('/services', (req, res) => res.json(services()));
  r.get('/clients', (req, res) => res.json(hub.list()));
  r.get('/database', ah(async (req, res) => res.json(await databaseInfo())));

  // ------------------------------------------------------------ audit (supervisors only)
  r.get('/audit', supervisor, ah(async (req, res) => {
    const q = req.query; const where: string[] = []; const p: Param[] = [];
    if (qs(q.level)) { where.push('level = ?'); p.push(qs(q.level)); }
    if (qs(q.module)) { where.push('module = ?'); p.push(qs(q.module)); }
    if (qs(q.user)) { where.push('username = ?'); p.push(qs(q.user)); }
    if (qs(q.from)) { where.push('ts >= ?'); p.push(qs(q.from)); }
    if (qs(q.to)) { where.push('ts <= ?'); p.push(qs(q.to) + 'T23:59:59.999Z'); }
    if (qs(q.q)) { const like = `%${qs(q.q)}%`; where.push('(action LIKE ? OR detail LIKE ? OR entity_id LIKE ?)'); p.push(like, like, like); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const pg = paging(q);
    const total = Number((await sys.get(`SELECT COUNT(*) AS c FROM sys_audit_log ${w}`, p))!.c);
    const rows = await sys.all(`SELECT * FROM sys_audit_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, p.concat([pg.size, pg.offset]));
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const trend = await sys.all('SELECT substr(ts, 1, 10) AS day, level, COUNT(*) AS n FROM sys_audit_log WHERE ts >= ? GROUP BY substr(ts, 1, 10), level ORDER BY day', [since]);
    const byModule = await sys.all('SELECT module, COUNT(*) AS n FROM sys_audit_log WHERE ts >= ? GROUP BY module', [since]);
    res.json({ total, page: pg.page, pageSize: pg.size, rows, trend, byModule });
  }));

  // ------------------------------------------------------------ users & roles
  r.get('/roles', (req, res) => res.json({ roles: auth.ROLES, modules: auth.MODULES, matrix: auth.MATRIX, specialties: auth.SPECIALTIES }));
  r.get('/users', supervisor, ah(async (req, res) => {
    const rows = (await sys.all('SELECT * FROM sys_users ORDER BY id')).map(publicUser);
    const active = await sys.all('SELECT user_id, COUNT(*) AS n FROM sys_sessions WHERE expires_at > ? GROUP BY user_id', [now()]);
    const m = new Map(active.map((a) => [Number(a.user_id), Number(a.n)]));
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const logins = await sys.all("SELECT action, COUNT(*) AS n FROM sys_audit_log WHERE module = 'Security' AND ts >= ? AND action IN ('login','login.failed') GROUP BY action", [day.toISOString()]);
    res.json({ users: rows.map((x) => Object.assign(x, { sessions: m.get(x.id) || 0 })), logins_today: logins });
  }));
  r.post('/users', ah(async (req, res) => {
    const id = await auth.createUser({ username: req.body.username, full_name: req.body.full_name, role: req.body.role, password: req.body.password, must_change_password: 1, specialties: req.body.specialties });
    await audit({ module: 'Security', action: 'user.create', username: u(req), entity: 'user', entityId: req.body.username, detail: { role: req.body.role, specialties: req.body.specialties } });
    res.status(201).json(publicUser((await sys.get('SELECT * FROM sys_users WHERE id = ?', [id]))!));
  }));
  r.patch('/users/:id', ah(async (req, res) => {
    const target = await sys.get('SELECT * FROM sys_users WHERE id = ?', [Number(req.params.id)]);
    if (!target) throw httpErr(404, 'User not found');
    const b = req.body;
    if (b.role && !(auth.ROLES as readonly string[]).includes(b.role)) throw httpErr(400, 'Invalid role');
    if (b.status && !['active', 'disabled'].includes(b.status)) throw httpErr(400, 'Invalid status');
    if (target.id === req.user.id && ((b.role && b.role !== target.role) || b.status === 'disabled')) throw httpErr(400, 'You cannot change your own role or disable yourself');
    if (target.role === 'Administrator' && ((b.role && b.role !== 'Administrator') || b.status === 'disabled')) {
      const admins = Number((await sys.get("SELECT COUNT(*) AS c FROM sys_users WHERE role = 'Administrator' AND status = 'active'"))!.c);
      if (admins <= 1) throw httpErr(400, 'At least one active Administrator is required');
    }
    const specialties = b.specialties !== undefined ? parseSpecialties(b.specialties).join(',') || null : target.specialties;
    await sys.run('UPDATE sys_users SET full_name = ?, role = ?, status = ?, specialties = ? WHERE id = ?', [b.full_name || target.full_name, b.role || target.role, b.status || target.status, specialties, target.id]);
    if (b.status === 'disabled') await sys.run('DELETE FROM sys_sessions WHERE user_id = ?', [target.id]);
    await audit({ module: 'Security', level: 'WARN', action: 'user.update', username: u(req), entity: 'user', entityId: target.username, detail: { role: b.role, status: b.status, specialties: b.specialties } });
    res.json(publicUser((await sys.get('SELECT * FROM sys_users WHERE id = ?', [target.id]))!));
  }));
  r.post('/users/:id/reset-password', ah(async (req, res) => {
    const target = await sys.get('SELECT * FROM sys_users WHERE id = ?', [Number(req.params.id)]);
    if (!target) throw httpErr(404, 'User not found');
    await auth.setPassword(target.id, req.body.password, true);
    await audit({ module: 'Security', level: 'WARN', action: 'user.reset_password', username: u(req), entity: 'user', entityId: target.username });
    res.json({ ok: true });
  }));
  r.post('/users/:id/unlock', ah(async (req, res) => {
    await sys.run('UPDATE sys_users SET failed_attempts = 0, locked_until = NULL WHERE id = ?', [Number(req.params.id)]);
    await audit({ module: 'Security', action: 'user.unlock', username: u(req), entity: 'user', entityId: req.params.id });
    res.json({ ok: true });
  }));
  r.post('/sessions/revoke-all', ah(async (req, res) => {
    await sys.run('DELETE FROM sys_sessions WHERE user_id <> ?', [req.user.id]);
    await audit({ module: 'Security', level: 'WARN', action: 'sessions.revoke_all', username: u(req) });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------ backup & restore
  r.get('/backups', ah(async (req, res) => res.json({
    backups: await backup.list(), scheduler: backup.schedulerState(), dir: config.backupDir,
    domains: DOMAINS.map((d) => ({ name: d, label: DOMAIN_LABEL[d] }))
  })));
  r.post('/backups', ah(async (req, res) => res.status(201).json(await backup.create(req.body.scope || 'full', 'manual', u(req)))));
  r.post('/backups/:name/verify', ah(async (req, res) => res.json(await backup.verify(req.params.name, u(req)))));
  r.post('/backups/:name/restore', ah(async (req, res) => {
    if (req.user.role !== 'Administrator') throw httpErr(403, 'Only Administrators can restore');
    if (req.body.confirm !== req.params.name) throw httpErr(400, 'Type the backup name to confirm the restore');
    res.json(await backup.restore(req.params.name, req.body.domains, u(req)));
  }));
  r.delete('/backups/:name', ah(async (req, res) => res.json(await backup.remove(req.params.name, u(req)))));

  // ------------------------------------------------------------ settings
  r.get('/settings', (req, res) => res.json(settings.publicAll()));
  r.put('/settings', ah(async (req, res) => {
    const allowed = ['system_name', 'site_name', 'time_zone', 'backup_auto', 'backup_time', 'backup_keep', 'session_minutes', 'reg_unit_code_pattern', 'mixer_capacity_kg'];
    const b = req.body; const changed: Record<string, unknown> = {};
    if (b.backup_time != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.backup_time)) throw httpErr(400, 'backup_time must be HH:MM');
    if (b.backup_keep != null && !(Number(b.backup_keep) >= 1 && Number(b.backup_keep) <= 365)) throw httpErr(400, 'backup_keep must be 1-365');
    if (b.session_minutes != null && !(Number(b.session_minutes) >= 5 && Number(b.session_minutes) <= 720)) throw httpErr(400, 'session_minutes must be 5-720');
    if (b.mixer_capacity_kg != null && !(Number(b.mixer_capacity_kg) >= 1 && Number(b.mixer_capacity_kg) <= 1000000)) throw httpErr(400, 'mixer_capacity_kg must be 1-1000000');
    if (b.reg_unit_code_pattern != null) { try { new RegExp(b.reg_unit_code_pattern); } catch (_) { throw httpErr(400, 'Invalid unit code pattern'); } }
    for (const k of allowed) if (b[k] !== undefined && String(b[k]) !== settings.get(k)) { await settings.set(k, b[k]); changed[k] = b[k]; }
    await audit({ module: 'System', action: 'settings.update', username: u(req), detail: changed });
    res.json(settings.publicAll());
  }));

  return r;
}
