// End-to-end checks against a real server on a temporary data directory.
// Acceptance IDs refer to SRS §17.
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { startServer, STRONG, TestServer, Api, ApiResult, ON_MYSQL } from './helpers';
import { loadSchema, Domain, DOMAINS } from '../src/db/schema';
import { foreignTable } from '../src/db';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string;
const UNIT = '025983460';
const year = String(new Date().getFullYear() % 100).padStart(2, '0');

async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
async function reg(body: Record<string, unknown>): Promise<any> {
  return ok(api('POST', '/api/mes/animals', Object.assign({ unit_code: UNIT, species: 'Cattle', breed: 'Angus', group_code: 'PG-FT-001' }, body), T), 201);
}

const suite: Suite = {
  async before() { S = await startServer('api'); api = S.api; T = S.token; },
  async after() { await S.close(); },
  tests: [
    {
      name: 'security: forced password change, policy, lockout and no anonymous access',
      fn: async () => {
        assert.strictEqual((await api('GET', '/api/mes/animals')).status, 401);
        assert.strictEqual((await api('POST', '/api/system/users', { username: 'weak', role: 'Viewer', password: 'short' }, T)).status, 400);
        await ok(api('POST', '/api/system/users', { username: 'lockme', role: 'Viewer', password: STRONG }, T), 201);
        for (let i = 0; i < 5; i++) assert.strictEqual((await api('POST', '/api/auth/login', { username: 'lockme', password: 'wrong' })).status, 401);
        assert.strictEqual((await api('POST', '/api/auth/login', { username: 'lockme', password: STRONG })).status, 423);
      }
    },
    {
      name: 'AT-01 registration ID ProductionUnitID_Year_Sequence and six groups',
      fn: async () => {
        await ok(api('POST', '/api/mes/units', { unit_code: UNIT, name: 'Farm B' }, T), 201);
        assert.strictEqual((await api('POST', '/api/mes/units', { unit_code: '12AB', name: 'bad' }, T)).status, 400);
        const groups = await ok(api('GET', '/api/mes/groups', undefined, T));
        assert.deepStrictEqual(groups.map((g: any) => g.group_type), ['Seed Female', 'Seed Male', 'Candidate', 'Fattening', 'Nurturing', 'Young']);
        const a = await reg({ individual_no: '1001', sex: 'M', birth_date: '2024-01-10' });
        const b = await reg({ individual_no: '1002', sex: 'M', birth_date: '2024-01-11' });
        assert.strictEqual(a.animal.reg_id, `${UNIT}_${year}_1`);
        assert.strictEqual(b.animal.reg_id, `${UNIT}_${year}_2`);
      }
    },
    {
      name: 'MES-01 duplicates are flagged for review, not merged',
      fn: async () => {
        const r = await reg({ individual_no: '1001', sex: 'M', birth_date: '2024-01-10' });
        assert.strictEqual(r.duplicates.length, 1);
        const flags = await ok(api('GET', '/api/mes/duplicates', undefined, T));
        assert.strictEqual(flags.length, 1);
        const list = await ok(api('GET', '/api/mes/animals?q=1001', undefined, T));
        assert.strictEqual(list.total, 2, 'both records must still exist');
      }
    },
    {
      name: 'MES-02 group rules, transfer, culling; pedigree-only and exits excluded from inventory',
      fn: async () => {
        const m = await reg({ individual_no: '2001', sex: 'M', birth_date: '2023-02-01', group_code: 'PG-SM-001' });
        assert.strictEqual((await api('POST', '/api/mes/animals', { unit_code: UNIT, species: 'Cattle', breed: 'Angus', sex: 'M', individual_no: '2002', group_code: 'PG-SF-001' }, T)).status, 400);
        await reg({ individual_no: 'ANC-1', sex: 'F', is_pedigree_only: 1, group_code: null, birth_date: '2015-01-01' });
        const before = await ok(api('GET', '/api/mes/summary', undefined, T));
        const t = await ok(api('POST', `/api/mes/animals/${m.animal.id}/events`, { event_type: 'transfer', to_group: 'PG-CD-001' }, T));
        assert.strictEqual(t.group_code, 'PG-CD-001');
        await ok(api('POST', `/api/mes/animals/${m.animal.id}/events`, { event_type: 'cull', cause: 'lameness' }, T));
        const after = await ok(api('GET', '/api/mes/summary', undefined, T));
        assert.strictEqual(after.live, before.live - 1);
        assert.strictEqual(after.pedigreeOnly, 1);
        assert.strictEqual((await api('POST', `/api/mes/animals/${m.animal.id}/events`, { event_type: 'transfer', to_group: 'PG-FT-001' }, T)).status, 400);
        const inv = await ok(api('GET', `/api/mes/inventory?from=2000-01-01&to=2100-01-01`, undefined, T));
        const cd = inv.find((g: any) => g.code === 'PG-CD-001');
        assert.strictEqual(cd.transfer_in, 1); assert.strictEqual(cd.culled, 1);
      }
    },
    {
      name: 'AT-02 pedigree: parent checks, cycle rejection, correction recalculates descendants',
      fn: async () => {
        const g1 = await reg({ individual_no: 'P1', sex: 'M', birth_date: '2018-01-01', group_code: 'PG-SM-001' });
        const g2 = await reg({ individual_no: 'P2', sex: 'F', birth_date: '2018-02-01', group_code: 'PG-SF-001' });
        const s1 = await reg({ individual_no: 'P3', sex: 'M', birth_date: '2020-01-01', sire_id: g1.animal.id, dam_id: g2.animal.id, group_code: 'PG-SM-001' });
        const d1 = await reg({ individual_no: 'P4', sex: 'F', birth_date: '2020-01-02', sire_id: g1.animal.id, dam_id: g2.animal.id, group_code: 'PG-SF-001' });
        const other = await reg({ individual_no: 'P5', sex: 'F', birth_date: '2019-01-01', group_code: 'PG-SF-001' });
        const kid = await reg({ individual_no: 'P6', sex: 'F', birth_date: '2022-01-01', sire_id: s1.animal.id, dam_id: other.animal.id });
        const grandkid = await reg({ individual_no: 'P7', sex: 'M', birth_date: '2024-01-01', sire_id: s1.animal.id, dam_id: kid.animal.id });
        // Sire must be male, born before offspring.
        assert.strictEqual((await api('POST', '/api/mes/animals', { unit_code: UNIT, species: 'Cattle', breed: 'Angus', sex: 'M', individual_no: 'X1', group_code: 'PG-FT-001', sire_id: g2.animal.id }, T)).status, 400);
        assert.strictEqual((await api('POST', '/api/mes/animals', { unit_code: UNIT, species: 'Cattle', breed: 'Angus', sex: 'M', individual_no: 'X2', group_code: 'PG-FT-001', birth_date: '2017-01-01', sire_id: g1.animal.id }, T)).status, 400);
        // Cycle: make the grandchild the sire of its own grandsire.
        const cyc = await api('POST', `/api/mes/pedigree/${g1.animal.id}/correct`, { role: 'sire', parent_id: grandkid.animal.id, reason: 'test' }, T);
        assert.strictEqual(cyc.status, 400);
        // Without birth dates the birth-order check cannot catch it; the cycle check must.
        const q1 = await reg({ individual_no: 'Q1', sex: 'M', group_code: 'PG-SM-001' });
        const q2 = await reg({ individual_no: 'Q2', sex: 'M', sire_id: q1.animal.id, group_code: 'PG-SM-001' });
        const q3 = await reg({ individual_no: 'Q3', sex: 'M', sire_id: q2.animal.id, group_code: 'PG-SM-001' });
        const cyc2 = await api('POST', `/api/mes/pedigree/${q1.animal.id}/correct`, { role: 'sire', parent_id: q3.animal.id, reason: 'test' }, T);
        assert.strictEqual(cyc2.status, 400);
        assert.ok(/cycle/.test(cyc2.body.error), cyc2.body.error);
        let gk = (await ok(api('GET', `/api/mes/animals/${grandkid.animal.id}`, undefined, T))).animal;
        assert.ok(Math.abs(gk.inbreeding_f - 0.25) < 1e-6, `F before ${gk.inbreeding_f}`);
        // Correct kid's dam from "other" to full sib d1: grandkid F changes, dependent records preserved.
        const c = await ok(api('POST', `/api/mes/pedigree/${kid.animal.id}/correct`, { role: 'dam', parent_id: d1.animal.id, reason: 'DNA parentage test' }, T));
        assert.ok(c.recalculated >= 2);
        gk = (await ok(api('GET', `/api/mes/animals/${grandkid.animal.id}`, undefined, T))).animal;
        assert.ok(Math.abs(gk.inbreeding_f - 0.375) < 1e-6, `F after ${gk.inbreeding_f}`);
        const ped = await ok(api('GET', `/api/mes/pedigree/${grandkid.animal.id}`, undefined, T));
        assert.strictEqual(ped.tree.sire.reg_id, s1.animal.reg_id);
        assert.strictEqual(ped.tree.dam.dam.reg_id, d1.animal.reg_id);
        assert.ok(ped.common_ancestors.length > 0);
        const k = await ok(api('GET', `/api/mes/kinship?a=${s1.animal.id}&b=${d1.animal.id}`, undefined, T));
        assert.strictEqual(k.offspring_inbreeding, 0.25);
      }
    },
    {
      name: 'MES-04 duplicate merge reassigns offspring before retiring the record',
      fn: async () => {
        const x = await reg({ individual_no: 'DUP1', sex: 'M', birth_date: '2019-05-05', rfid: 'RF-DUP', group_code: 'PG-SM-001' });
        const y = await reg({ individual_no: 'DUP1B', sex: 'M', birth_date: '2019-05-05', rfid: 'RF-DUP', group_code: 'PG-SM-001' });
        const calf = await reg({ individual_no: 'CALF1', sex: 'F', birth_date: '2023-03-03', sire_id: y.animal.id });
        assert.strictEqual(y.duplicates[0].reason, 'Same RFID tag');
        const flag = (await ok(api('GET', '/api/mes/duplicates', undefined, T))).find((f: any) => f.animal_id === y.animal.id);
        const r = await ok(api('POST', `/api/mes/duplicates/${flag.id}/resolve`, { action: 'merge', keep_id: x.animal.id, note: 'same bull' }, T));
        assert.strictEqual(r.offspring_reassigned, 1);
        const c = (await ok(api('GET', `/api/mes/animals/${calf.animal.id}`, undefined, T))).animal;
        assert.strictEqual(c.sire_id, x.animal.id);
        const dropped = (await ok(api('GET', `/api/mes/animals/${y.animal.id}`, undefined, T))).animal;
        assert.strictEqual(dropped.status, 'merged');
        assert.strictEqual(dropped.merged_into, x.animal.id);
      }
    },
    {
      name: 'AT-08 CPS stores readings, forwards weights idempotently, buffers while MES fails',
      fn: async () => {
        await ok(api('POST', '/api/cps/devices', { device_code: 'D-W1', name: 'Scale 1', category: 'Weighing', protocol: 'RS232' }, T), 201);
        const a = await reg({ individual_no: 'W1', sex: 'F', birth_date: '2024-02-02', rfid: 'RFID-W1' });
        const ev = { event_uid: 'evt-1', device_code: 'D-W1', data_type: 'weight', value: 412.5, animal_rfid: 'RFID-W1' };
        await ok(api('POST', '/api/cps/acquisition', ev, T), 201);
        assert.strictEqual((await ok(api('POST', '/api/cps/acquisition', ev, T))).duplicate, true);
        const bad = await ok(api('POST', '/api/cps/acquisition', { device_code: 'D-W1', data_type: 'weight', value: -3, animal_rfid: 'RFID-W1' }, T), 201);
        assert.strictEqual(bad.event.status, 'rejected');
        // Simulate MES outage: reading stays pending, then replays.
        const mes = S.ctx.mes as { recordWeightFromCps: unknown };
        const real = mes.recordWeightFromCps;
        mes.recordWeightFromCps = async () => { throw new Error('MES unavailable'); };
        await ok(api('POST', '/api/cps/acquisition', { event_uid: 'evt-2', device_code: 'D-W1', data_type: 'weight', value: 415, animal_rfid: 'RFID-W1' }, T), 201);
        let f = await ok(api('POST', '/api/cps/forward', {}, T));
        assert.strictEqual(f.failed, 2);
        assert.strictEqual((await ok(api('GET', '/api/cps/events?forward=pending', undefined, T))).total, 2);
        mes.recordWeightFromCps = real;
        f = await ok(api('POST', '/api/cps/forward', {}, T));
        assert.strictEqual(f.recorded, 2);
        f = await ok(api('POST', '/api/cps/forward', {}, T));
        assert.strictEqual(f.processed, 0);
        const d = await ok(api('GET', `/api/mes/animals/${a.animal.id}`, undefined, T));
        assert.strictEqual(d.weights.length, 2);
        // Unknown tag goes to operator review, then can be assigned.
        await ok(api('POST', '/api/cps/acquisition', { event_uid: 'evt-3', device_code: 'D-W1', data_type: 'weight', value: 300, animal_rfid: 'UNKNOWN' }, T), 201);
        await ok(api('POST', '/api/cps/forward', {}, T));
        const review = await ok(api('GET', '/api/cps/events?forward=review', undefined, T));
        assert.strictEqual(review.total, 1);
        await ok(api('POST', `/api/cps/events/${review.rows[0].id}/assign`, { reg_id: a.animal.reg_id }, T));
        assert.strictEqual((await ok(api('GET', `/api/mes/animals/${a.animal.id}`, undefined, T))).weights.length, 3);
      }
    },
    {
      name: 'AT-11 transfer package: signed, idempotent, rejects tampering, untrusted signers and wrong passphrase',
      fn: async () => {
        const exp = await ok(api('POST', '/api/mes/transfer/export', { source_unit: UNIT, dest_unit: 'PROVINCE-01', date_from: '2000-01-01', date_to: '2100-12-31' }, T));
        assert.ok(exp.package.body.animals.length > 5);
        const pkg = exp.package;
        const S2 = await startServer('import');
        try {
          const r1 = await S2.api('POST', '/api/mes/transfer/import', { package: pkg }, S2.token);
          assert.strictEqual(r1.status, 400); assert.strictEqual(r1.body.code, 'UNTRUSTED_SIGNER');
          const tampered = JSON.parse(JSON.stringify(pkg)); tampered.body.animals[0].breed = 'Holstein';
          assert.ok(/Checksum/.test((await S2.api('POST', '/api/mes/transfer/import', { package: tampered, trust_signer: true }, S2.token)).body.error));
          const forged = JSON.parse(JSON.stringify(pkg)); forged.dest_unit = 'ELSEWHERE';
          assert.ok(/Signature/.test((await S2.api('POST', '/api/mes/transfer/import', { package: forged, trust_signer: true }, S2.token)).body.error));
          const imp = (await S2.api('POST', '/api/mes/transfer/import', { package: pkg, trust_signer: true }, S2.token)).body;
          assert.strictEqual(imp.status, 'imported', JSON.stringify(imp));
          assert.strictEqual(imp.report.inserted, pkg.body.animals.length);
          const again = (await S2.api('POST', '/api/mes/transfer/import', { package: pkg }, S2.token)).body;
          assert.strictEqual(again.status, 'already_imported');
          // Pedigree links survive the transfer.
          const gk = (await S2.api('GET', `/api/mes/animals?q=P7`, undefined, S2.token)).body.rows[0];
          assert.ok(gk.sire_id && gk.dam_id);
          const enc = (await api('POST', '/api/mes/transfer/export', { source_unit: UNIT, dest_unit: 'P', date_from: '2000-01-01', date_to: '2100-12-31', passphrase: 'correct horse' }, T)).body.package;
          assert.strictEqual(enc.format, 'IIMS-XFR-ENC');
          assert.ok(/Decryption failed/.test((await S2.api('POST', '/api/mes/transfer/import', { package: enc, passphrase: 'wrong' }, S2.token)).body.error));
          const encOk = (await S2.api('POST', '/api/mes/transfer/import', { package: enc, passphrase: 'correct horse' }, S2.token)).body;
          assert.strictEqual(encOk.status, 'imported');
          assert.strictEqual(encOk.report.inserted, 0, 'second package overlaps first; nothing re-inserted');
        } finally { await S2.close(); }
      }
    },
    {
      name: 'AT-10 backup verifies and restores one domain without touching others',
      fn: async () => {
        await ok(api('POST', '/api/erp/org', { code: 'ORG-1', name: 'Livestock Enterprise', unit_type: 'Enterprise' }, T), 201);
        const b = await ok(api('POST', '/api/system/backups', { scope: 'full' }, T), 201);
        assert.strictEqual(b.ok, true);
        const before = (await ok(api('GET', '/api/mes/animals?pageSize=1', undefined, T))).total;
        await reg({ individual_no: 'AFTER-BACKUP', sex: 'F' });
        await ok(api('POST', '/api/erp/org', { code: 'ORG-2', name: 'Head Office', unit_type: 'Department' }, T), 201);
        assert.strictEqual((await api('POST', `/api/system/backups/${b.name}/restore`, { domains: ['mes'] }, T)).status, 400, 'confirmation required');
        const r = await ok(api('POST', `/api/system/backups/${b.name}/restore`, { domains: ['mes'], confirm: b.name }, T));
        assert.deepStrictEqual(r.restored, ['mes']);
        assert.strictEqual((await ok(api('GET', '/api/mes/animals?pageSize=1', undefined, T))).total, before);
        const org = await ok(api('GET', '/api/erp/org', undefined, T));
        assert.strictEqual(org.length, 2, 'ERP tables must keep the change made after the backup');
        // Corruption is detected.
        fs.appendFileSync(path.join(S.dir, 'backups', b.name, 'cps.json.gz'), 'garbage');
        const v = await ok(api('POST', `/api/system/backups/${b.name}/verify`, {}, T));
        assert.strictEqual(v.ok, false);
      }
    },
    {
      name: 'AT-13 role permissions are enforced on the server',
      fn: async () => {
        await ok(api('POST', '/api/system/users', { username: 'viewer1', role: 'Viewer', password: STRONG }, T), 201);
        let r = await api('POST', '/api/auth/login', { username: 'viewer1', password: STRONG });
        assert.strictEqual((await api('GET', '/api/mes/animals', undefined, r.body.token)).status, 403, 'must change password first');
        await api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'An0ther!Passw0rd' }, r.body.token);
        r = await api('POST', '/api/auth/login', { username: 'viewer1', password: 'An0ther!Passw0rd' });
        const vt = r.body.token;
        assert.strictEqual((await api('GET', '/api/mes/animals', undefined, vt)).status, 200);
        assert.strictEqual((await api('POST', '/api/mes/animals', { unit_code: UNIT }, vt)).status, 403);
        assert.strictEqual((await api('GET', '/api/system/status', undefined, vt)).status, 403);
        assert.strictEqual((await api('POST', '/api/cps/acquisition', {}, vt)).status, 403);
      }
    },
    {
      name: 'AT-14 each application can only reach its own tables (runtime guard and source scan)',
      fn: async () => {
        const db = S.ctx.db;
        await assert.rejects(() => db.erp.all('SELECT COUNT(*) AS c FROM mes_animals'), /ARCH-01/);
        await assert.rejects(() => db.cps.run('UPDATE mes_weights SET weight_kg = 0'), /ARCH-01/);
        await assert.rejects(() => db.mes.get('SELECT * FROM sys_users'), /ARCH-01/);
        await assert.rejects(() => db.mes.tx((h) => h.all('SELECT * FROM erp_farms')), /ARCH-01/);
        assert.ok((await db.mes.get('SELECT COUNT(*) AS c FROM mes_animals'))!.c > 0);
        // Every SQL string in each application's source must name only its own tables.
        const root = path.join(__dirname, '..', '..', '..', '..');
        const apps: Domain[] = ['erp', 'mes', 'cps'];
        for (const app of apps) {
          const dir = path.join(root, app, 'api');
          for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
            const bad = foreignTable(app, fs.readFileSync(path.join(dir, f), 'utf8'));
            assert.strictEqual(bad, null, `${app}/api/${f} references ${bad}`);
          }
        }
      }
    },
    {
      name: 'livestock.sql is the only schema: one database, prefixed tables, columns added on start',
      fn: async () => {
        const schema = loadSchema();
        assert.strictEqual(schema.database, 'livestock');
        for (const t of schema.tables) assert.ok((DOMAINS as readonly string[]).includes(t.name.split('_')[0]), t.name);
        const dir = path.join(S.dir, '..', path.basename(S.dir) + '-mig');
        fs.mkdirSync(dir);
        // Simulate a database created by an older schema: drop a column, restart, expect it back.
        const S3 = await startServer('mig', dir);
        if (ON_MYSQL) await S3.ctx.db.engine.run('ALTER TABLE erp_org_units DROP COLUMN parent_id, DROP COLUMN status, DROP COLUMN description');
        await S3.close();
        if (!ON_MYSQL) {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const initSqlJs = require('sql.js');
          const SQL = await initSqlJs();
          const file = path.join(dir, 'livestock.sqlite');
          const raw = new SQL.Database(fs.readFileSync(file));
          raw.run('CREATE TABLE t_old AS SELECT id, code, name, unit_type, created_at FROM erp_org_units');
          raw.run('DROP TABLE erp_org_units');
          raw.run('ALTER TABLE t_old RENAME TO erp_org_units');
          fs.writeFileSync(file, Buffer.from(raw.export())); raw.close();
        }
        const S4 = await startServer('mig', dir);
        try {
          const cols = (ON_MYSQL
            ? await S4.ctx.db.engine.all("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'erp_org_units'")
            : await S4.ctx.db.engine.all('PRAGMA table_info(erp_org_units)')).map((c) => c.name);
          for (const c of ['parent_id', 'status', 'description']) assert.ok(cols.includes(c), `${c} re-added`);
          const log = await S4.ctx.db.sys.all("SELECT detail FROM sys_audit_log WHERE action = 'schema.migrate'");
          assert.ok(log.length === 1 && /erp_org_units.parent_id/.test(log[0].detail));
        } finally { await S4.close(); }
      }
    }
  ]
};
export default suite;
