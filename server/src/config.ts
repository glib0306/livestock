import path from 'path';
import fs from 'fs';

// Project root: the folder holding erp/, mes/, cps/ and server/. Found by walking up,
// so it is the same whether code runs from source or from server/dist.
function findRoot(): string {
  let d = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(d, 'server', 'livestock.sql')) && fs.existsSync(path.join(d, 'package.json'))) return d;
    d = path.dirname(d);
  }
  throw new Error('Cannot locate the project root (server/livestock.sql)');
}

export interface Config {
  root: string;
  /** The configuration file that was read, if any. */
  file: string | null;
  host: string;
  port: number;
  dataDir: string;
  backupDir: string;
  db: { driver: 'sqlite' | 'mysql'; mysql: { host: string; port: number; user: string; password: string; database: string } };
  security: { sessionMinutes: number; maxFailedLogins: number; lockMinutes: number; pbkdf2Iterations: number };
  forwarderIntervalMs: number;
}

/** Shape of server/iims.config.json (every key optional). Written by `npm run setup:mysql`. */
export interface ConfigFile {
  host?: string; port?: number; dataDir?: string; backupDir?: string; sessionMinutes?: number;
  db?: { driver?: 'sqlite' | 'mysql'; mysql?: Partial<Config['db']['mysql']> };
}

const root = findRoot();
const env = process.env;
/** Settings come from, in rising priority: defaults, server/iims.config.json (or IIMS_CONFIG), environment variables. */
export const CONFIG_FILE = path.resolve(env.IIMS_CONFIG || path.join(root, 'server', 'iims.config.json'));

function readFile(): ConfigFile | null {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')) as ConfigFile; } catch (e) {
    throw new Error(`Cannot read ${CONFIG_FILE}: ${(e as Error).message}`);
  }
}
const f = readFile() || {};
const fm = (f.db && f.db.mysql) || {};
const rel = (p: string) => path.resolve(root, p);
const dataDir = env.IIMS_DATA_DIR ? path.resolve(env.IIMS_DATA_DIR) : f.dataDir ? rel(f.dataDir) : path.join(root, 'server', 'data');
const driver = (env.IIMS_DB || (f.db && f.db.driver) || 'sqlite') === 'mysql' ? 'mysql' : 'sqlite';

const config: Config = {
  root,
  file: fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : null,
  host: env.IIMS_HOST || f.host || '0.0.0.0', // LAN; set 127.0.0.1 for a standalone computer
  port: Number(env.IIMS_PORT || f.port || 8080),
  dataDir,
  backupDir: env.IIMS_BACKUP_DIR ? path.resolve(env.IIMS_BACKUP_DIR) : f.backupDir ? rel(f.backupDir) : path.join(dataDir, 'backups'),
  db: {
    driver,
    mysql: {
      host: env.IIMS_MYSQL_HOST || fm.host || '127.0.0.1',
      port: Number(env.IIMS_MYSQL_PORT || fm.port || 3306),
      user: env.IIMS_MYSQL_USER || fm.user || 'iims',
      password: env.IIMS_MYSQL_PASSWORD !== undefined ? env.IIMS_MYSQL_PASSWORD : fm.password || '',
      database: env.IIMS_MYSQL_DATABASE || fm.database || 'livestock'
    }
  },
  security: {
    sessionMinutes: Number(env.IIMS_SESSION_MINUTES || f.sessionMinutes || 60),
    maxFailedLogins: 5,
    lockMinutes: 15,
    pbkdf2Iterations: 120000
  },
  forwarderIntervalMs: 5000
};

export default config;
