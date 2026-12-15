import config from './config';
import { createApp } from './app';

(async () => {
  const s = await createApp(config);
  const addr = await s.listen();
  const port = addr.port;
  const m = config.db.mysql;
  const where = config.db.driver === 'mysql' ? `MySQL ${m.user}@${m.host}:${m.port}/${m.database}` : `embedded database ${config.dataDir}`;
  console.log(`Livestock IIMS ${s.ctx.version} running on port ${port} (${where})`);
  if (config.file) console.log(`  Configuration: ${config.file}`);
  console.log(`  Portal:  http://localhost:${port}/`);
  console.log(`  ERP:     http://localhost:${port}/erp/   MES: http://localhost:${port}/mes/`);
  console.log(`  CPS:     http://localhost:${port}/cps/   Server console: http://localhost:${port}/server/`);
  if (s.initialAdmin) {
    console.log('\n  First start: an administrator account was created.');
    console.log(`    username: ${s.initialAdmin.username}`);
    console.log(`    password: ${s.initialAdmin.password}`);
    console.log(`  (also written to ${s.initialAdmin.file}; you must change it at first login)`);
    console.log('  Then open the server console to complete the initial setup.\n');
  }
  const shutdown = async () => { console.log('Shutting down...'); await s.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => {
  const err = e as Error & { code?: string };
  if (config.db.driver === 'mysql' && err.code && /^(ECONNREFUSED|ER_ACCESS_DENIED_ERROR|ER_DBACCESS_DENIED_ERROR|ENOTFOUND|ETIMEDOUT)$/.test(err.code)) {
    const m = config.db.mysql;
    console.error(`Failed to start: cannot use MySQL ${m.user}@${m.host}:${m.port}/${m.database} (${err.code}: ${err.message}).`);
    console.error('Check that MySQL is running and the account in the configuration file is correct (npm run setup:mysql creates both).');
  } else console.error('Failed to start:', e);
  process.exit(1);
});
