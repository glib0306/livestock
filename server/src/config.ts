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

const root = findRoot();
const env = process.env;
const dataDir = path.resolve(env.IIMS_DATA_DIR || path.join(root, 'server', 'data'));

export interface Config {
  root: string;
  host: string;
  port: number;
  dataDir: string;
  backupDir: string;
  db: { driver: 'sqlite' | 'mysql'; mysql: { host: string; port: number; user: string; password: string; database: string } };
  security: { sessionMinutes: number; maxFailedLogins: number; lockMinutes: number; pbkdf2Iterations: number };
  forwarderIntervalMs: number;
}

const config: Config = {
  root,
  host: env.IIMS_HOST || '0.0.0.0', // LAN; set 127.0.0.1 for a standalone computer
  port: Number(env.IIMS_PORT || 8080),
  dataDir,
  backupDir: path.resolve(env.IIMS_BACKUP_DIR || path.join(dataDir, 'backups')),
  db: {
    driver: env.IIMS_DB === 'mysql' ? 'mysql' : 'sqlite',
    mysql: {
      host: env.IIMS_MYSQL_HOST || '127.0.0.1',
      port: Number(env.IIMS_MYSQL_PORT || 3306),
      user: env.IIMS_MYSQL_USER || 'iims',
      password: env.IIMS_MYSQL_PASSWORD || '',
      database: env.IIMS_MYSQL_DATABASE || 'livestock'
    }
  },
  security: {
    sessionMinutes: Number(env.IIMS_SESSION_MINUTES || 60),
    maxFailedLogins: 5,
    lockMinutes: 15,
    pbkdf2Iterations: 120000
  },
  forwarderIntervalMs: 5000
};

export default config;
