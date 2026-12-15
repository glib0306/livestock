// Reads server/livestock.sql, the single schema file, and renders it for the active
// dialect. The file is written for MySQL 5.6+; the embedded engine needs only three
// translations (auto-increment key, table options, IF NOT EXISTS on indexes).
import fs from 'fs';
import path from 'path';

export type Dialect = 'sqlite' | 'mysql';
export const DOMAINS = ['sys', 'erp', 'mes', 'cps'] as const;
export type Domain = typeof DOMAINS[number];
export const DOMAIN_LABEL: Record<Domain, string> = {
  sys: 'System (security, settings, audit, backup catalogue)',
  erp: 'ERP (enterprise resources)',
  mes: 'MES (official production and scientific records)',
  cps: 'CPS (devices and acquisition events)'
};

export interface ColumnDef { name: string; def: string }
export interface TableDef { name: string; domain: Domain; columns: ColumnDef[]; create: string }
export interface IndexDef { name: string; table: string; unique: boolean; create: string }
export interface Schema { database: string; tables: TableDef[]; indexes: IndexDef[]; byName: Map<string, TableDef> }

// The file lives at server/livestock.sql. Compiled code runs from server/dist/server/src/db.
export function locate(): string {
  const candidates = [path.resolve(__dirname, '..', '..', '..', '..', 'livestock.sql'), path.resolve(__dirname, '..', '..', 'livestock.sql')];
  const f = candidates.find((c) => fs.existsSync(c));
  if (!f) throw new Error(`livestock.sql not found (looked in ${candidates.join(', ')})`);
  return f;
}

export function domainOf(table: string): Domain | null {
  const p = table.split('_')[0];
  return (DOMAINS as readonly string[]).includes(p) ? (p as Domain) : null;
}

let cached: Schema | null = null;
export function loadSchema(file?: string): Schema {
  if (cached && !file) return cached;
  const text = fs.readFileSync(file || locate(), 'utf8');
  const stmts = text.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').split(';').map((s) => s.trim()).filter(Boolean);
  const out: Schema = { database: 'livestock', tables: [], indexes: [], byName: new Map() };
  for (const s of stmts) {
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^CREATE DATABASE IF NOT EXISTS\s+(\w+)/i))) { out.database = m[1]; continue; }
    if (/^USE\s+/i.test(s)) continue;
    if ((m = s.match(/^CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*)\)[^)]*$/i))) {
      const name = m[1];
      const domain = domainOf(name);
      if (!domain) throw new Error(`livestock.sql: table ${name} must start with one of ${DOMAINS.map((d) => d + '_').join(', ')}`);
      const columns = m[2].split('\n').map((l) => l.trim().replace(/,$/, '')).filter(Boolean)
        .map((def) => ({ name: def.split(/\s+/)[0], def }));
      const t: TableDef = { name, domain, columns, create: s };
      out.tables.push(t); out.byName.set(name, t);
      continue;
    }
    if ((m = s.match(/^CREATE (UNIQUE )?INDEX\s+(\w+)\s+ON\s+(\w+)/i))) {
      if (m[2].length > 64) throw new Error(`livestock.sql: index name ${m[2]} exceeds 64 characters`);
      out.indexes.push({ name: m[2], table: m[3], unique: !!m[1], create: s });
      continue;
    }
    throw new Error(`livestock.sql: unsupported statement: ${s.slice(0, 80)}`);
  }
  for (const i of out.indexes) if (!out.byName.has(i.table)) throw new Error(`livestock.sql: index ${i.name} on unknown table ${i.table}`);
  if (!file) cached = out;
  return out;
}

const AUTO_PK = /INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY/i;

/** A column definition in the given dialect (used by CREATE and by ADD COLUMN). */
export function columnSql(dialect: Dialect, def: string): string {
  return dialect === 'sqlite' ? def.replace(AUTO_PK, 'INTEGER PRIMARY KEY AUTOINCREMENT') : def;
}

export function createTableSql(dialect: Dialect, t: TableDef): string {
  if (dialect === 'mysql') return t.create;
  return `CREATE TABLE IF NOT EXISTS ${t.name} (${t.columns.map((c) => columnSql('sqlite', c.def)).join(', ')})`;
}

export function createIndexSql(dialect: Dialect, i: IndexDef): string {
  // MySQL 5.6 lacks CREATE INDEX IF NOT EXISTS; the MySQL engine ignores ER_DUP_KEYNAME instead.
  return dialect === 'sqlite' ? i.create.replace(/^CREATE (UNIQUE )?INDEX /i, (x) => x + 'IF NOT EXISTS ') : i.create;
}

export const tablesOf = (domain: Domain): string[] => loadSchema().tables.filter((t) => t.domain === domain).map((t) => t.name);
