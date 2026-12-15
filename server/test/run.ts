// Minimal test runner (no extra dependencies, works on Node 12 offline).
// Runs the compiled suites next to this file: server/dist/server/test/*.test.js
import fs from 'fs';
import path from 'path';
import { ON_MYSQL, dropTestDatabases } from './helpers';

export interface Test { name: string; fn: () => unknown }
export interface Suite { before?: () => Promise<void>; after?: () => Promise<void>; tests: Test[] }

(async () => {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();
  const filter = process.argv[2];
  let pass = 0; let fail = 0;
  for (const f of files) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const suite: Suite = require(path.join(__dirname, f)).default;
    console.log(`\n${f.replace(/\.js$/, '.ts')}`);
    if (suite.before) await suite.before();
    for (const t of suite.tests) {
      if (filter && !t.name.includes(filter)) continue;
      const t0 = Date.now();
      try { await t.fn(); pass++; console.log(`  ok   ${t.name} (${Date.now() - t0} ms)`); } catch (e) {
        fail++;
        const err = e as Error;
        console.log(`  FAIL ${t.name}\n       ${(err && err.stack ? err.stack : String(e)).split('\n').slice(0, 4).join('\n       ')}`);
      }
    }
    if (suite.after) await suite.after();
  }
  if (ON_MYSQL) console.log(`\n(MySQL: dropped ${await dropTestDatabases()} test databases)`);
  console.log(`\n${pass} passed, ${fail} failed${ON_MYSQL ? ' on MySQL' : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
