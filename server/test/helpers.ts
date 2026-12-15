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

export interface TestServer { s: IimsServer; port: number; dir: string; api: Api; token: string; ctx: Ctx; close(): Promise<void> }

export async function startServer(tag?: string, dir?: string): Promise<TestServer> {
  dir = dir || tmpDir(tag || 'srv');
  const config: Config = Object.assign({}, baseConfig, {
    host: '127.0.0.1', port: 0, dataDir: dir, backupDir: path.join(dir, 'backups'),
    db: Object.assign({}, baseConfig.db, { driver: 'sqlite' as const }), forwarderIntervalMs: 3600000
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
