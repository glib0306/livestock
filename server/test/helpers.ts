import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApp, IimsServer, Ctx } from '../src/app';
import baseConfig, { Config } from '../src/config';

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Response bodies are whatever JSON the API returns; tests assert on their shape. */
export interface ApiResult { status: number; body: any; text: string }
export type Api = (method: string, p: string, body?: unknown, token?: string) => Promise<ApiResult>;
/* eslint-enable @typescript-eslint/no-explicit-any */

export function tmpDir(tag: string): string { return fs.mkdtempSync(path.join(os.tmpdir(), `iims-${tag}-`)); }

export function request(port: number, method: string, p: string, body?: unknown, token?: string): Promise<ApiResult> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = { Accept: 'application/json' };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode || 0, body: json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

export const STRONG = 'Str0ng!Passw0rd';

/** IIMS_TEST_DB=mysql runs the whole suite on MySQL/MariaDB (IIMS_TEST_MYSQL_* = an account that may create and drop databases). */
export const ON_MYSQL = process.env.IIMS_TEST_DB === 'mysql';
const TEST_MYSQL = {
  host: process.env.IIMS_TEST_MYSQL_HOST || '127.0.0.1', port: Number(process.env.IIMS_TEST_MYSQL_PORT || 3306),
  user: process.env.IIMS_TEST_MYSQL_USER || 'root', password: process.env.IIMS_TEST_MYSQL_PASSWORD || ''
};
/** Drops every livestock_test_* database (end of a MySQL run). */
export async function dropTestDatabases(): Promise<number> {
  if (!ON_MYSQL) return 0;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const c = await require('mysql2/promise').createConnection(TEST_MYSQL);
  try {
    const [rows] = await c.query("SHOW DATABASES LIKE 'livestock\\_test\\_%'");
    const names = (rows as Record<string, string>[]).map((r) => Object.values(r)[0]);
    for (const n of names) await c.query('DROP DATABASE `' + n + '`');
    return names.length;
  } finally { await c.end(); }
}

export interface TestServer { s: IimsServer; port: number; dir: string; api: Api; token: string; ctx: Ctx; close(): Promise<void> }

export async function startServer(tag?: string, dir?: string): Promise<TestServer> {
  dir = dir || tmpDir(tag || 'srv');
  // On MySQL the test database is named after the data folder, so a restart on the same
  // folder finds the same data (as with the embedded file).
  const mysqlConf = Object.assign({}, TEST_MYSQL, { database: ('livestock_test_' + path.basename(dir).replace(/\W/g, '_')).slice(0, 64) });
  const config: Config = Object.assign({}, baseConfig, {
    host: '127.0.0.1', port: 0, dataDir: dir, backupDir: path.join(dir, 'backups'),
    db: ON_MYSQL ? { driver: 'mysql' as const, mysql: mysqlConf } : Object.assign({}, baseConfig.db, { driver: 'sqlite' as const }), forwarderIntervalMs: 3600000
  });
  const s = await createApp(config, { quiet: true });
  const addr = await s.listen();
  const port = addr.port;
  const api: Api = (method, p, body, token) => request(port, method, p, body, token);
  let token = '';
  if (s.initialAdmin) {
    // First login with the generated password, then complete the forced change.
    let r = await api('POST', '/api/auth/login', { username: 'admin', password: s.initialAdmin.password });
    r = await api('POST', '/api/auth/change-password', { current_password: s.initialAdmin.password, new_password: STRONG }, r.body.token);
    if (r.status !== 200) throw new Error('password change failed: ' + r.text);
  }
  token = (await api('POST', '/api/auth/login', { username: 'admin', password: STRONG })).body.token;
  return { s, port, dir, api, token, ctx: s.ctx, close: () => s.close() };
}
