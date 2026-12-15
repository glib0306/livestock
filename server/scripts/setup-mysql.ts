// Prepares MySQL / MariaDB for Livestock IIMS and writes server/iims.config.json.
//   * creates the database (default `livestock`, utf8mb4) if it does not exist
//   * creates or updates a dedicated account (default `iims`) with a generated password
//     and privileges on that database only, for localhost and 127.0.0.1
//   * writes the connection to the configuration file (other keys are kept)
// The administrator account is used once and never stored. Tables are created by the
// server from server/livestock.sql on its next start.
//
//   npm run setup:mysql -- --admin-user root [--admin-password secret]
//       [--host 127.0.0.1] [--port 3306] [--database livestock] [--user iims] [--force]
import fs from 'fs';
import crypto from 'crypto';
import { CONFIG_FILE, ConfigFile } from '../src/config';

const arg = (k: string, d: string): string => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d; };
const host = arg('--host', '127.0.0.1');
const port = Number(arg('--port', '3306'));
const database = arg('--database', 'livestock');
const user = arg('--user', 'iims');
const adminUser = arg('--admin-user', 'root');
const adminPassword = arg('--admin-password', process.env.IIMS_MYSQL_ADMIN_PASSWORD || '');
const force = process.argv.includes('--force');

if (!/^[A-Za-z0-9_]{1,64}$/.test(database)) { console.error('--database: letters, digits and _ only'); process.exit(1); }
if (!/^[A-Za-z0-9_]{1,32}$/.test(user)) { console.error('--user: letters, digits and _ only'); process.exit(1); }

/** 24 characters from an unambiguous alphabet (no quoting issues in SQL or JSON). */
function generatePassword(): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(24);
  return Array.from(bytes).map((b) => abc[b % abc.length]).join('');
}

(async () => {
  let existing: ConfigFile = {};
  if (fs.existsSync(CONFIG_FILE)) {
    existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, ''));
    const m = existing.db && existing.db.mysql;
    if (existing.db && existing.db.driver === 'mysql' && m && m.password && !force) {
      console.error(`${CONFIG_FILE} already configures MySQL (${m.user}@${m.host}/${m.database}). Use --force to create a new password.`);
      process.exit(1);
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mysql = require('mysql2/promise');
  const c = await mysql.createConnection({ host, port, user: adminUser, password: adminPassword });
  const password = generatePassword();
  try {
    const [[v]] = await c.query('SELECT VERSION() AS v');
    console.log(`Connected to ${host}:${port} as ${adminUser} (server ${v.v}).`);
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    for (const h of ['localhost', '127.0.0.1']) {
      const [rows] = await c.query('SELECT 1 FROM mysql.user WHERE user = ? AND host = ?', [user, h]);
      if ((rows as unknown[]).length) {
        // MySQL 5.7+/MariaDB 10.2+: ALTER USER; MySQL 5.6: SET PASSWORD.
        try { await c.query('ALTER USER ?@? IDENTIFIED BY ?', [user, h, password]); } catch (_) { await c.query('SET PASSWORD FOR ?@? = PASSWORD(?)', [user, h, password]); }
      } else await c.query('CREATE USER ?@? IDENTIFIED BY ?', [user, h, password]);
      await c.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO ?@?`, [user, h]);
    }
    await c.query('FLUSH PRIVILEGES');
  } finally { await c.end(); }

  // Prove the new account works before writing it down.
  const t = await mysql.createConnection({ host, port, user, password, database });
  await t.query('SELECT 1'); await t.end();

  const out: ConfigFile = Object.assign({}, existing, { db: { driver: 'mysql' as const, mysql: { host, port, user, password, database } } });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  console.log(`Database \`${database}\` and account ${user}@localhost / ${user}@127.0.0.1 are ready.`);
  console.log(`Connection written to ${CONFIG_FILE} (keep this file private; it is excluded from git).`);
  console.log('Start the server with: npm start');
})().catch((e) => {
  const err = e as Error & { code?: string };
  console.error(`MySQL setup failed: ${err.code ? err.code + ': ' : ''}${err.message}`);
  if (err.code === 'ER_ACCESS_DENIED_ERROR') console.error('Give an administrator account with --admin-user / --admin-password (or IIMS_MYSQL_ADMIN_PASSWORD).');
  process.exit(1);
});
