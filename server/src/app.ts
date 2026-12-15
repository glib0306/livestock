import http from 'http';
import path from 'path';
import fs from 'fs';
import { EventEmitter } from 'events';
import express, { Request, Response, NextFunction } from 'express';

import type { Config } from './config';
import { openDatabase, Databases } from './db';
import { createAudit, AuditFn } from './core/audit';
import { createSettings, Settings } from './core/settings';
import { createAuth, Auth } from './core/auth';
import { createBackup, Backup } from './core/backup';
import { createHub, Hub } from './core/ws';
import type { HttpError } from './core/util';
import { systemRoutes, authRoutes } from './system/routes';
import { createMesService, MesService } from '../../mes/api/service';
import { createTransfer, Transfer } from '../../mes/api/transfer';
import { mesRoutes } from '../../mes/api/routes';
import { createCpsService, CpsService } from '../../cps/api/service';
import { cpsRoutes } from '../../cps/api/routes';
import { createErpService, ErpService } from '../../erp/api/service';
import { erpRoutes } from '../../erp/api/routes';
import { createNutritionService, NutritionService } from '../../mes/api/nutrition';
import { nutritionRoutes } from '../../mes/api/nutrition-routes';
import { createGeneticsService, GeneticsService } from '../../mes/api/genetics';
import { createMatingService, MatingService } from '../../mes/api/mating';
import { geneticsRoutes } from '../../mes/api/genetics-routes';
import { createHealthService, HealthService } from '../../mes/api/health';
import { healthRoutes } from '../../mes/api/health-routes';
import { createReproductionService, ReproductionService } from '../../mes/api/reproduction';
import { reproductionRoutes } from '../../mes/api/reproduction-routes';


export interface ServiceStatus { name: string; type: string; port?: number; status: string; detail: string }
export interface Ctx {
  config: Config; db: Databases; bus: EventEmitter; audit: AuditFn; settings: Settings; auth: Auth;
  mes: MesService; nutrition: NutritionService; genetics: GeneticsService; mating: MatingService; health: HealthService; repro: ReproductionService; transfer: Transfer; cps: CpsService; erp: ErpService; backup: Backup; hub: Hub;
  services(): ServiceStatus[]; startedAt: number; version: string;
}
export interface IimsServer {
  app: express.Express; server: http.Server; ctx: Ctx;
  initialAdmin: { username: string; password: string; file: string } | null;
  listen(): Promise<{ port: number }>;
  close(): Promise<void>;
}

export async function createApp(config: Config, opts: { quiet?: boolean } = {}): Promise<IimsServer> {
  const startedAt = Date.now();
  const VERSION: string = JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8')).version;
  const bus = new EventEmitter();
  bus.setMaxListeners(50);
  const db = await openDatabase(config);
  const audit = createAudit(db.sys, bus);
  const settings = createSettings(db.sys);
  await settings.load();
  if (db.migrated.length) await audit({ module: 'System', action: 'schema.migrate', detail: { added_columns: db.migrated } });
  const auth = createAuth({ sys: db.sys, config, settings, audit });
  const initialAdmin = await auth.ensureAdmin();

  // Each application receives only its own database handle (ARCH-01).
  const mes = createMesService({ db: db.mes, audit, bus, settings });
  await mes.ensureDefaultGroups();
  const nutrition = createNutritionService({ db: db.mes, audit, bus, settings });
  const genetics = createGeneticsService({ db: db.mes, audit });
  const mating = createMatingService({ db: db.mes, audit, genetics });
  const health = createHealthService({ db: db.mes, audit, mes });
  const repro = createReproductionService({ db: db.mes, audit, mes, genetics });
  const transfer = createTransfer({ db: db.mes, settings, audit });
  await transfer.ensureKeys();
  const cps = createCpsService({ db: db.cps, mes, audit, bus });
  const erp = createErpService({ db: db.erp, mes, audit });
  const backup = createBackup({ db, config, settings, audit });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'"
    });
    next();
  });
  app.use(express.json({ limit: '25mb' }));

  const server = http.createServer(app);
  const hub = createHub({ server, auth, bus });

  // Background workers.
  let forwarderTimer: NodeJS.Timeout | null = null; let forwarderLast: { at: string } | null = null;
  const workers = {
    start() {
      forwarderTimer = setInterval(() => {
        cps.forwardPending(200).then((r) => { if (!r.skipped) forwarderLast = { at: new Date().toISOString() }; }).catch(() => undefined);
      }, config.forwarderIntervalMs);
      backup.startScheduler();
    },
    stop() { if (forwarderTimer) clearInterval(forwarderTimer); forwarderTimer = null; backup.stop(); }
  };
  const services = (): ServiceStatus[] => [
    { name: 'REST API', type: 'Node.js (Express)', port: config.port, status: 'running', detail: '/api/erp, /api/mes, /api/cps, /api/system' },
    { name: 'WebSocket Service', type: 'Node.js (ws)', port: config.port, status: 'running', detail: `${hub.list().length} client(s) on /ws` },
    { name: 'CPS → MES Forwarder', type: 'Background worker', status: forwarderTimer ? 'running' : 'stopped', detail: forwarderLast ? `last cycle ${new Date(forwarderLast.at).toLocaleTimeString('en-GB')} (server time)` : 'idle' },
    { name: 'Backup Scheduler', type: 'Background worker', status: backup.schedulerState().running ? 'running' : 'stopped', detail: settings.get('backup_auto') === '1' ? `daily at ${settings.get('backup_time')}` : 'automatic backup disabled' },
    { name: 'Database', type: config.db.driver === 'mysql' ? 'MySQL' : 'Embedded SQLite (sql.js)', status: 'running', detail: `${db.schema.database}: ${db.schema.tables.length} tables (schema: livestock.sql)` },
    { name: 'AI Engine', type: 'Python worker', status: 'not installed', detail: 'Optional component, not installed (SRS §11-12)' }
  ];

  const ctx: Ctx = { config, db, bus, audit, settings, auth, mes, nutrition, genetics, mating, health, repro, transfer, cps, erp, backup, hub, services, startedAt, version: VERSION };

  app.use('/api/auth', authRoutes({ auth, audit }));
  app.use('/api', auth.authenticate);
  app.use('/api/system', systemRoutes(ctx));
  app.use('/api/mes/nutrition', nutritionRoutes({ nutrition, auth }));
  app.use('/api/mes/genetics', geneticsRoutes({ genetics, mating, auth }));
  app.use('/api/mes/health', healthRoutes({ health, auth }));
  app.use('/api/mes/reproduction', reproductionRoutes({ repro, auth }));
  app.use('/api/mes', mesRoutes({ mes, transfer, auth }));
  app.use('/api/cps', cpsRoutes({ cps, auth }));
  app.use('/api/erp', erpRoutes({ erp, mes, auth }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // Static UI: compiled scripts (server/dist/web/...) first, then the source folder for
  // HTML, CSS and images. Both are mounted at the same URL.
  const root = config.root;
  const web = path.join(root, 'server', 'dist', 'web');
  const stat = (dir: string) => [express.static(path.join(web, dir), { index: false, maxAge: 0 }), express.static(path.join(root, dir), { index: 'index.html', maxAge: 0 })];
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/shared/favicon.svg'));
  app.use('/shared', stat('server/shared'));
  app.use('/erp', stat('erp/web'));
  app.use('/mes', stat('mes/web'));
  app.use('/cps', stat('cps/web'));
  app.use('/server', stat('server/web'));
  app.get('/', (req, res) => res.sendFile(path.join(root, 'server', 'shared', 'index.html')));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: HttpError, req: Request, res: Response, next: NextFunction) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : err.type === 'entity.too.large' ? 413 : 500);
    if (status >= 500 && !opts.quiet) console.error(err);
    if (status >= 500) audit({ module: 'System', level: 'ERROR', action: 'api.error', username: req.user && req.user.username, detail: `${req.method} ${req.path}: ${err.message}` }).catch(() => undefined);
    res.status(status).json(Object.assign({ error: status >= 500 ? 'Internal server error' : err.message }, err.extra || {}));
  });

  return {
    app, server, ctx, initialAdmin,
    listen() {
      return new Promise((resolve) => server.listen(config.port, config.host, () => {
        workers.start();
        resolve(server.address() as { port: number });
      }));
    },
    async close() { workers.stop(); hub.close(); await new Promise<void>((r) => server.close(() => r())); await db.engine.close(); }
  };
}
