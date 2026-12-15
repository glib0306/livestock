import config from './config';
import { createApp } from './app';

(async () => {
  const s = await createApp(config);
  const addr = await s.listen();
  const port = addr.port;
  console.log(`Livestock IIMS server running on port ${port} (${config.db.driver}, database livestock, data in ${config.dataDir})`);
  console.log(`  Portal:  http://localhost:${port}/`);
  console.log(`  ERP:     http://localhost:${port}/erp/   MES: http://localhost:${port}/mes/`);
  console.log(`  CPS:     http://localhost:${port}/cps/   Server console: http://localhost:${port}/server/`);
  if (s.initialAdmin) {
    console.log('\n  First start: an administrator account was created.');
    console.log(`    username: ${s.initialAdmin.username}`);
    console.log(`    password: ${s.initialAdmin.password}`);
    console.log(`  (also written to ${s.initialAdmin.file}; you must change it at first login)\n`);
  }
  const shutdown = async () => { console.log('Shutting down...'); await s.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => { console.error('Failed to start:', e); process.exit(1); });
