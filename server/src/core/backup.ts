// Backup & restore (BKP-01). One database, four ownership domains (sys, erp, mes, cps).
// A backup set holds one compressed dump per domain (every table with that prefix) plus
// a SHA-256 manifest. Restore verifies the set, takes a safety backup, and replaces the
// selected domains' tables in one transaction; other domains are never touched.
// The same format works on the embedded engine and on MySQL.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { now, httpErr, sha256 } from './util';
import { DOMAINS, Domain } from '../db/schema';
import type { Databases, Param, Row } from '../db';
import type { Config } from '../config';
import type { Settings } from './settings';
import type { AuditFn } from './audit';

interface DumpTable { columns: string[]; rows: Param[][] }
interface Dump { format: 'IIMS-DOMAIN-DUMP'; version: 1; domain: Domain; created_at: string; tables: Record<string, DumpTable> }
interface ManifestFile { domain: Domain; file: string; sha256: string; size: number; tables: number; rows: number }
export interface Manifest { name: string; scope: string; kind: string; created_at: string; created_by: string; format: 'IIMS-BACKUP'; version: 2; database: string; files: ManifestFile[] }
interface CheckResult { domain: string; ok: boolean; problem: string | null }

export function createBackup({ db, config, settings, audit }: { db: Databases; config: Config; settings: Settings; audit: AuditFn }) {
  const { engine, schema, sys } = db;
  fs.mkdirSync(config.backupDir, { recursive: true });
  const stamp = () => now().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  const dirOf = (name: string) => {
    if (!/^IIMS_[A-Za-z0-9_]+$/.test(name)) throw httpErr(400, 'Invalid backup name');
    return path.join(config.backupDir, name);
  };
  const tablesOf = (d: Domain) => schema.tables.filter((t) => t.domain === d);

  async function dumpDomain(d: Domain): Promise<Dump> {
    const tables: Record<string, DumpTable> = {};
    for (const t of tablesOf(d)) {
      const columns = t.columns.map((c) => c.name);
      const rows = await engine.all(`SELECT ${columns.join(', ')} FROM ${t.name} ORDER BY id`);
      tables[t.name] = { columns, rows: rows.map((r) => columns.map((c) => r[c] as Param)) };
    }
    return { format: 'IIMS-DOMAIN-DUMP', version: 1, domain: d, created_at: now(), tables };
  }

  async function create(scope: string, kind: string, user: string) {
    const domains: Domain[] = scope === 'full' ? DOMAINS.slice() : [scope as Domain];
    if (!domains.every((d) => (DOMAINS as readonly string[]).includes(d))) throw httpErr(400, `scope must be full or one of ${DOMAINS.join(', ')}`);
    const label = scope === 'full' ? 'Full' : scope;
    let name = `IIMS_${label}_${stamp()}`;
    let n = 1;
    while (fs.existsSync(path.join(config.backupDir, name))) name = `IIMS_${label}_${stamp()}_${++n}`;
    const dir = dirOf(name);
    fs.mkdirSync(dir);
    const files: ManifestFile[] = [];
    for (const d of domains) {
      const dump = await dumpDomain(d);
      const bytes = zlib.gzipSync(Buffer.from(JSON.stringify(dump)));
      const file = `${d}.json.gz`;
      fs.writeFileSync(path.join(dir, file), bytes);
      const tbl = Object.values(dump.tables);
      files.push({ domain: d, file, sha256: sha256(bytes), size: bytes.length, tables: tbl.length, rows: tbl.reduce((s, t) => s + t.rows.length, 0) });
    }
    const manifest: Manifest = { name, scope, kind, created_at: now(), created_by: user, format: 'IIMS-BACKUP', version: 2, database: schema.database, files };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const size = files.reduce((s, f) => s + f.size, 0);
    await sys.run('INSERT INTO sys_backups (name, scope, kind, manifest, size_bytes, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [name, scope, kind, JSON.stringify(manifest), size, 'created', user, manifest.created_at]);
    await audit({ module: 'System', action: 'backup.create', username: user, entity: 'backup', entityId: name, detail: { scope, kind, size } });
    if (kind === 'scheduled') await applyRetention();
    return verify(name, user, true);
  }

  function readManifest(name: string): Manifest {
    try { return JSON.parse(fs.readFileSync(path.join(dirOf(name), 'manifest.json'), 'utf8')); } catch (_) { throw httpErr(404, 'Backup manifest missing or unreadable'); }
  }

  /** Reads and fully validates one domain dump against the current schema. */
  function readDump(name: string, f: ManifestFile): Dump {
    const bytes = fs.readFileSync(path.join(dirOf(name), f.file));
    if (sha256(bytes) !== f.sha256) throw new Error('checksum mismatch');
    const dump = JSON.parse(zlib.gunzipSync(bytes).toString('utf8')) as Dump;
    if (dump.format !== 'IIMS-DOMAIN-DUMP' || dump.domain !== f.domain) throw new Error('not a domain dump for ' + f.domain);
    for (const [tn, t] of Object.entries(dump.tables)) {
      const def = schema.byName.get(tn);
      if (!def || def.domain !== f.domain) throw new Error(`unknown table ${tn}`);
      const known = def.columns.map((c) => c.name);
      const extra = t.columns.filter((c) => !known.includes(c));
      if (extra.length) throw new Error(`${tn}: columns not in livestock.sql: ${extra.join(', ')}`);
      if (t.rows.some((r) => !Array.isArray(r) || r.length !== t.columns.length)) throw new Error(`${tn}: malformed rows`);
    }
    return dump;
  }

  async function verify(name: string, user: string, silent?: boolean) {
    const manifest = readManifest(name);
    if (manifest.version !== 2) throw httpErr(400, 'This backup was made by an older release (separate database files) and cannot be restored into the single livestock database');
    const results: CheckResult[] = manifest.files.map((f) => {
      try { readDump(name, f); return { domain: f.domain, ok: true, problem: null }; } catch (e) { return { domain: f.domain, ok: false, problem: (e as Error).message }; }
    });
    const ok = results.every((r) => r.ok);
    await sys.run('UPDATE sys_backups SET status = ?, verified_at = ? WHERE name = ?', [ok ? 'verified' : 'corrupt', now(), name]);
    if (!silent) await audit({ module: 'System', level: ok ? 'INFO' : 'ERROR', action: 'backup.verify', username: user, entity: 'backup', entityId: name, detail: results });
    return { name, ok, results, manifest };
  }

  async function restore(name: string, domains: unknown, user: string) {
    const v = await verify(name, user, true);
    if (!v.ok) throw httpErr(400, 'Backup failed verification; restore refused', { results: v.results });
    const available = v.manifest.files.map((f) => f.domain);
    const chosen: Domain[] = Array.isArray(domains) && domains.length ? domains : available;
    const bad = chosen.filter((d) => !available.includes(d));
    if (bad.length) throw httpErr(400, `Backup does not contain: ${bad.join(', ')}`);
    const safety: string[] = [];
    for (const d of chosen) safety.push((await create(d, 'pre-restore', user)).name);
    const dumps = chosen.map((d) => readDump(name, v.manifest.files.find((f) => f.domain === d)!));
    // Keep the backup catalogue across a sys restore: it describes what is on disk now.
    const catalogue = chosen.includes('sys') ? await sys.all('SELECT * FROM sys_backups') : [];
    await engine.tx(async (h) => {
      for (const dump of dumps) {
        for (const t of tablesOf(dump.domain)) {
          await h.run(`DELETE FROM ${t.name}`);
          const data = dump.tables[t.name];
          if (!data || !data.rows.length) continue; // table added after the backup: restored as empty
          const per = Math.max(1, Math.floor(900 / data.columns.length));
          for (let i = 0; i < data.rows.length; i += per) {
            const chunk = data.rows.slice(i, i + per);
            const ph = chunk.map(() => '(' + data.columns.map(() => '?').join(',') + ')').join(',');
            await h.run(`INSERT INTO ${t.name} (${data.columns.join(', ')}) VALUES ${ph}`, ([] as Param[]).concat(...chunk));
          }
        }
      }
      if (catalogue.length) {
        await h.run('DELETE FROM sys_backups');
        for (const r of catalogue as Row[]) {
          await h.run('INSERT INTO sys_backups (name, scope, kind, manifest, size_bytes, status, verified_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            [r.name, r.scope, r.kind, r.manifest, r.size_bytes, r.status, r.verified_at, r.created_by, r.created_at]);
        }
      }
    });
    if (chosen.includes('sys')) { await settings.load(); await rescan(); }
    await audit({ module: 'System', level: 'WARN', action: 'backup.restore', username: user, entity: 'backup', entityId: name, detail: { domains: chosen, safety_backups: safety } });
    return { restored: chosen, safety_backups: safety };
  }

  /** Re-register backup folders on disk that the catalogue does not know. */
  async function rescan(): Promise<number> {
    if (!fs.existsSync(config.backupDir)) return 0;
    let added = 0;
    for (const name of fs.readdirSync(config.backupDir)) {
      const mf = path.join(config.backupDir, name, 'manifest.json');
      if (!fs.existsSync(mf) || (await sys.get('SELECT id FROM sys_backups WHERE name = ?', [name]))) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
        await sys.run('INSERT INTO sys_backups (name, scope, kind, manifest, size_bytes, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)',
          [name, m.scope, m.kind, JSON.stringify(m), m.files.reduce((s, f) => s + f.size, 0), 'created', m.created_by, m.created_at]);
        added++;
      } catch (_) { /* skip unreadable folder */ }
    }
    return added;
  }

  async function list() {
    const rows = await sys.all('SELECT id, name, scope, kind, size_bytes, status, verified_at, created_by, created_at FROM sys_backups ORDER BY created_at DESC');
    return rows.map((r) => Object.assign(r, { on_disk: fs.existsSync(path.join(config.backupDir, r.name, 'manifest.json')) }));
  }

  async function remove(name: string, user: string) {
    const dir = dirOf(name);
    if (fs.existsSync(dir)) fs.rmdirSync(dir, { recursive: true });
    await sys.run('DELETE FROM sys_backups WHERE name = ?', [name]);
    await audit({ module: 'System', level: 'WARN', action: 'backup.delete', username: user, entity: 'backup', entityId: name });
    return { ok: true };
  }

  async function applyRetention() {
    const keep = Math.max(Number(settings.get('backup_keep')) || 30, 1);
    const rows = await sys.all("SELECT name FROM sys_backups WHERE kind = 'scheduled' ORDER BY created_at DESC");
    for (const r of rows.slice(keep)) await remove(r.name, 'scheduler');
  }

  // Daily automatic full backup at the configured local time.
  let lastRunDay: string | null = null; let timer: NodeJS.Timeout | null = null;
  let lastResult: { at: string; ok: boolean; name?: string; error?: string } | null = null;
  function startScheduler() {
    const tick = async () => {
      if (settings.get('backup_auto') !== '1') return;
      const d = new Date();
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const day = d.toDateString();
      if (hhmm !== settings.get('backup_time') || lastRunDay === day) return;
      lastRunDay = day;
      try { lastResult = { at: now(), ok: true, name: (await create('full', 'scheduled', 'scheduler')).name }; } catch (e) {
        lastResult = { at: now(), ok: false, error: (e as Error).message };
        await audit({ module: 'System', level: 'ERROR', action: 'backup.scheduled_failed', detail: (e as Error).message });
      }
    };
    timer = setInterval(() => { tick().catch(() => undefined); }, 30000);
    return timer;
  }
  const schedulerState = () => ({ running: !!timer, enabled: settings.get('backup_auto') === '1', time: settings.get('backup_time'), keep: Number(settings.get('backup_keep')), last: lastResult });
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  return { create, verify, restore, list, remove, rescan, startScheduler, schedulerState, stop };
}
export type Backup = ReturnType<typeof createBackup>;
