// First-run setup: a new installation starts empty and an Administrator records the
// organization, farms and their licensed production units once.
import assert from 'assert';
import { startServer, STRONG, TestServer, Api, ApiResult } from './helpers';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string;
async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
const farm = (code: string, unit: string) => ({ code, name: `Farm ${code}`, farm_type: 'Beef Production', area_ha: 120, capacity: 400, unit: { unit_code: unit, name: `Unit ${unit}`, species: 'Cattle' } });

const suite: Suite = {
  async before() { S = await startServer('setup'); api = S.api; T = S.token; },
  async after() { await S.close(); },
  tests: [
    {
      name: 'A new installation is empty and reports setup as pending',
      async fn() {
        const s = await ok(api('GET', '/api/system/setup', undefined, T));
        assert.strictEqual(s.completed, false);
        assert.strictEqual(s.organizations, 0); assert.strictEqual(s.farms, 0); assert.strictEqual(s.production_units, 0);
        assert.strictEqual(s.site_name, '');
      }
    },
    {
      name: 'Setup validates everything before writing anything, and only Administrators may run it',
      async fn() {
        await ok(api('POST', '/api/system/users', { username: 'manager1', role: 'Manager', password: STRONG }, T), 201);
        const first = (await api('POST', '/api/auth/login', { username: 'manager1', password: STRONG })).body.token;
        await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'M4nager!Passw0rd' }, first));
        const M = (await api('POST', '/api/auth/login', { username: 'manager1', password: 'M4nager!Passw0rd' })).body.token;
        const body = { system_name: 'IIMS', site_name: 'North', organization: { code: 'ENT', name: 'Ranch Co' }, farms: [farm('F1', '100000001')] };
        await ok(api('POST', '/api/system/setup', body, M), 403);

        const bad = await ok(api('POST', '/api/system/setup', Object.assign({}, body, { farms: [farm('F1', '12345'), farm('F1', '100000002')] }), T), 400);
        assert.ok(bad.errors.some((e: string) => /does not match/.test(e)), bad.errors.join('; '));
        assert.ok(bad.errors.some((e: string) => /used twice/.test(e)), bad.errors.join('; '));
        const s = await ok(api('GET', '/api/system/setup', undefined, T));
        assert.strictEqual(s.organizations + s.farms + s.production_units, 0, 'a rejected setup writes nothing');
      }
    },
    {
      name: 'Setup creates the enterprise, farms and production units, then cannot run again',
      async fn() {
        const r = await ok(api('POST', '/api/system/setup', {
          system_name: 'Livestock IIMS', site_name: 'Northern Ranch', time_zone: 'UTC+08:00',
          organization: { code: 'ENT', name: 'Northern Ranch Co', contact: 'Office' },
          farms: [farm('F1', '100000001'), farm('F2', '100000002')]
        }, T), 201);
        assert.strictEqual(r.farms.length, 2);
        const s = await ok(api('GET', '/api/system/setup', undefined, T));
        assert.deepStrictEqual([s.completed, s.organizations, s.farms, s.production_units, s.site_name], [true, 1, 2, 2, 'Northern Ranch']);
        const farms = await ok(api('GET', '/api/erp/farms', undefined, T));
        const list = Array.isArray(farms) ? farms : farms.rows || farms.farms;
        assert.deepStrictEqual(list.map((f: any) => f.production_unit_code).sort(), ['100000001', '100000002']);
        await ok(api('POST', '/api/system/setup', { skip: true }, T), 409);
        const log = await ok(api('GET', '/api/system/audit?q=setup.complete', undefined, T));
        assert.ok((log.rows || log).length >= 1);
      }
    }
  ]
};
export default suite;
