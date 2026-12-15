// One database (livestock), two engines:
//   * embedded SQLite (sql.js, WebAssembly): default, offline, nothing to install;
//     stored in <data dir>/livestock.sqlite
//   * MySQL 5.6+ (IIMS_DB=mysql): database `livestock`
// Both are created from server/livestock.sql. Each application receives a DomainDb
// handle that refuses SQL touching another application's tables (ARCH-01, AT-14).
import fs from 'fs';
import path from 'path';
import type { SqlJsStatic, Database as SqlJsDatabase } from 'sql.js';
import { loadSchema, columnSql, createTableSql, createIndexSql, domainOf, Dialect, Domain, DOMAINS, Schema } from './schema';
import { httpErr } from '../core/util';
import type { Config } from '../config';

export type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Param = string | number | boolean | null | undefined;
export interface RunResult { changes: number; lastId: number | null }

/** What service code uses: plain queries. Inside tx() the same shape is passed in. */
export interface Queryable {
  readonly dialect: Dialect;
  all(sql: string, params?: Param[]): Promise<Row[]>;
  get(sql: string, params?: Param[]): Promise<Row | null>;
  run(sql: string, params?: Param[]): Promise<RunResult>;
}
export interface Transactional extends Queryable {
  tx<T>(fn: (h: Queryable) => Promise<T>): Promise<T>;
}

/** Physical engine: unrestricted. Only server core (backup, migrations, stats) holds it. */
export interface Engine extends Transactional {
  init(schema: Schema): Promise<string[]>;
  tableRows(): Promise<{ table: string; rows: number }[]>;
  sizeBytes(): number;
  location(): string;
  close(): Promise<void>;
}

class Mutex {
  private p: Promise<void> = Promise.resolve();
  lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const prev = this.p;
    this.p = prev.then(() => next);
    return prev.then(() => release);
  }
}

function normalize(params?: Param[]): (string | number | null)[] {
  if (!params) return [];
  return params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
}

// ---------------------------------------------------------------------------- SQLite
class SqliteEngine implements Engine {
  readonly dialect: Dialect = 'sqlite';
  private db: SqlJsDatabase;
  private mutex = new Mutex();
  private inTx = false;

  constructor(private SQL: SqlJsStatic, private file: string) {
    this.db = fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database();
    this.db.run('PRAGMA foreign_keys = ON');
  }

  async init(schema: Schema): Promise<string[]> {
    const added: string[] = [];
    for (const t of schema.tables) {
      const existing = this._all(`PRAGMA table_info(${t.name})`).map((c) => String(c.name));
      if (!existing.length) { this.db.run(createTableSql('sqlite', t)); continue; }
      for (const c of t.columns) {
        if (existing.includes(c.name)) continue;
        if (/NOT NULL/i.test(c.def) && !/DEFAULT/i.test(c.def)) throw new Error(`Cannot add NOT NULL column ${t.name}.${c.name} without a DEFAULT`);
        this.db.run(`ALTER TABLE ${t.name} ADD COLUMN ${columnSql('sqlite', c.def)}`);
        added.push(`${t.name}.${c.name}`);
      }
    }
    for (const i of schema.indexes) this.db.run(createIndexSql('sqlite', i));
    this.persist();
    return added;
  }

  private _all(sql: string, params?: Param[]): Row[] {
    const st = this.db.prepare(sql);
    try {
      st.bind(normalize(params));
      const rows: Row[] = [];
      while (st.step()) rows.push(st.getAsObject());
      return rows;
    } finally { st.free(); }
  }

  private _run(sql: string, params?: Param[]): RunResult {
    const st = this.db.prepare(sql);
    try { st.bind(normalize(params)); st.step(); } finally { st.free(); }
    const changes = this.db.getRowsModified();
    const r = this.db.exec('SELECT last_insert_rowid() AS id');
    return { changes, lastId: r.length ? Number(r[0].values[0][0]) : null };
  }

  private async locked<T>(fn: () => T): Promise<T> {
    if (this.inTx) throw new Error('Use the transaction handle inside tx()');
    const release = await this.mutex.lock();
    try { return fn(); } finally { release(); }
  }

  all(sql: string, params?: Param[]): Promise<Row[]> { return this.locked(() => this._all(sql, params)); }
  async get(sql: string, params?: Param[]): Promise<Row | null> { return (await this.all(sql, params))[0] || null; }
  run(sql: string, params?: Param[]): Promise<RunResult> { return this.locked(() => { const r = this._run(sql, params); this.persist(); return r; }); }

  async tx<T>(fn: (h: Queryable) => Promise<T>): Promise<T> {
    const release = await this.mutex.lock();
    this.inTx = true;
    const h: Queryable = {
      dialect: 'sqlite',
      all: async (s, p) => this._all(s, p),
      get: async (s, p) => this._all(s, p)[0] || null,
      run: async (s, p) => this._run(s, p)
    };
    this.db.run('BEGIN');
    try {
      const out = await fn(h);
      this.db.run('COMMIT');
      this.persist();
      return out;
    } catch (e) {
      try { this.db.run('ROLLBACK'); } catch (_) { /* already rolled back */ }
      throw e;
    } finally { this.inTx = false; release(); }
  }

  private persist(): void {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(this.db.export()));
    fs.renameSync(tmp, this.file);
  }

  async tableRows(): Promise<{ table: string; rows: number }[]> {
    const names = (await this.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => String(r.name));
    const out = [];
    for (const n of names) out.push({ table: n, rows: Number((await this.get(`SELECT COUNT(*) AS c FROM ${n}`))!.c) });
    return out;
  }

  sizeBytes(): number { try { return fs.statSync(this.file).size; } catch (_) { return 0; } }
  location(): string { return this.file; }
  async close(): Promise<void> { const release = await this.mutex.lock(); try { this.db.close(); } finally { release(); } }
}

// ---------------------------------------------------------------------------- MySQL
// Not exercised by the automated tests on this machine (no MySQL server installed).
/* eslint-disable @typescript-eslint/no-explicit-any */
class MysqlEngine implements Engine {
  readonly dialect: Dialect = 'mysql';
  constructor(private pool: any, private database: string, private where: string) {}

  async init(schema: Schema): Promise<string[]> {
    const added: string[] = [];
    for (const t of schema.tables) {
      const cols = (await this.all('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ?', [this.database, t.name])).map((r) => String(r.c));
      if (!cols.length) { await this.pool.query(createTableSql('mysql', t)); continue; }
      for (const c of t.columns) {
        if (cols.includes(c.name)) continue;
        await this.pool.query(`ALTER TABLE ${t.name} ADD COLUMN ${columnSql('mysql', c.def)}`);
        added.push(`${t.name}.${c.name}`);
      }
    }
    for (const i of schema.indexes) {
      try { await this.pool.query(createIndexSql('mysql', i)); } catch (e) { if ((e as any).code !== 'ER_DUP_KEYNAME') throw e; }
    }
    return added;
  }

  async all(sql: string, params?: Param[]): Promise<Row[]> { const [rows] = await this.pool.query(sql, normalize(params)); return rows; }
  async get(sql: string, params?: Param[]): Promise<Row | null> { return (await this.all(sql, params))[0] || null; }
  async run(sql: string, params?: Param[]): Promise<RunResult> { const [r] = await this.pool.query(sql, normalize(params)); return { changes: r.affectedRows, lastId: r.insertId }; }

  async tx<T>(fn: (h: Queryable) => Promise<T>): Promise<T> {
    const c = await this.pool.getConnection();
    const h: Queryable = {
      dialect: 'mysql',
      all: async (s, p) => (await c.query(s, normalize(p)))[0],
      get: async (s, p) => (await c.query(s, normalize(p)))[0][0] || null,
      run: async (s, p) => { const [r] = await c.query(s, normalize(p)); return { changes: r.affectedRows, lastId: r.insertId }; }
    };
    try {
      await c.beginTransaction();
      const out = await fn(h);
      await c.commit();
      return out;
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  }

  async tableRows(): Promise<{ table: string; rows: number }[]> {
    const names = (await this.all('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [this.database])).map((r) => String(r.t));
    const out = [];
    for (const n of names) out.push({ table: n, rows: Number((await this.get(`SELECT COUNT(*) AS c FROM ${n}`))!.c) });
    return out;
  }
  sizeBytes(): number { return 0; }
  location(): string { return this.where; }
  async close(): Promise<void> { await this.pool.end(); }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---------------------------------------------------------------------------- ownership
const verdicts = new Map<string, string | null>();
/** Returns the first table of another domain that the statement mentions, or null. */
export function foreignTable(domain: Domain, sql: string): string | null {
  const key = domain + '\u0000' + sql;
  if (verdicts.has(key)) return verdicts.get(key)!;
  const known = loadSchema().byName;
  let bad: string | null = null;
  for (const word of sql.match(/\b[a-z]+_[a-z0-9_]+\b/gi) || []) {
    const t = word.toLowerCase();
    if (known.has(t) && domainOf(t) !== domain) { bad = t; break; }
  }
  if (verdicts.size < 5000) verdicts.set(key, bad);
  return bad;
}

function guard(domain: Domain, sql: string): void {
  const bad = foreignTable(domain, sql);
  if (bad) throw new Error(`ARCH-01: the ${domain.toUpperCase()} handle may not access ${bad} (owned by ${domainOf(bad)!.toUpperCase()})`);
}

/** The handle an application receives. Same API as the engine, restricted to its own tables. */
export class DomainDb implements Transactional {
  readonly dialect: Dialect;
  constructor(private engine: Engine, readonly domain: Domain) { this.dialect = engine.dialect; }
  // async: a refused statement surfaces as a rejected promise, like any other database error.
  async all(sql: string, params?: Param[]): Promise<Row[]> { guard(this.domain, sql); return this.engine.all(sql, params); }
  async get(sql: string, params?: Param[]): Promise<Row | null> { guard(this.domain, sql); return this.engine.get(sql, params); }
  async run(sql: string, params?: Param[]): Promise<RunResult> { guard(this.domain, sql); return this.engine.run(sql, params); }
  tx<T>(fn: (h: Queryable) => Promise<T>): Promise<T> {
    const d = this.domain;
    return this.engine.tx((h) => fn({
      dialect: h.dialect,
      all: async (s, p) => { guard(d, s); return h.all(s, p); },
      get: async (s, p) => { guard(d, s); return h.get(s, p); },
      run: async (s, p) => { guard(d, s); return h.run(s, p); }
    }));
  }
}

export interface Databases { engine: Engine; schema: Schema; migrated: string[]; sys: DomainDb; erp: DomainDb; mes: DomainDb; cps: DomainDb }

export async function openDatabase(config: Config): Promise<Databases> {
  const schema = loadSchema();
  let engine: Engine;
  if (config.db.driver === 'mysql') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mysql = require('mysql2/promise');
    const m = config.db.mysql;
    const boot = await mysql.createConnection({ host: m.host, port: m.port, user: m.user, password: m.password });
    try { await boot.query(`CREATE DATABASE IF NOT EXISTS \`${m.database}\` DEFAULT CHARACTER SET utf8mb4`); } finally { await boot.end(); }
    const pool = mysql.createPool({ host: m.host, port: m.port, user: m.user, password: m.password, database: m.database, connectionLimit: 10 });
    engine = new MysqlEngine(pool, m.database, `mysql://${m.host}:${m.port}/${m.database}`);
  } else {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const initSqlJs = require('sql.js') as (o?: unknown) => Promise<SqlJsStatic>;
    const SQL = await initSqlJs();
    fs.mkdirSync(config.dataDir, { recursive: true });
    engine = new SqliteEngine(SQL, path.join(config.dataDir, 'livestock.sqlite'));
  }
  const migrated = await engine.init(schema);
  const h = (d: Domain) => new DomainDb(engine, d);
  return { engine, schema, migrated, sys: h('sys'), erp: h('erp'), mes: h('mes'), cps: h('cps') };
}

export { DOMAINS, httpErr };
