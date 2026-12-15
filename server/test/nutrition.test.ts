// Precision nutrition: requirements, least-cost formulation, infeasibility, prescriptions.
// Acceptance: AT-03 (feed solution meets every hard nutrient constraint), NUT-02..04.
import assert from 'assert';
import { startServer, STRONG, TestServer, Api, ApiResult } from './helpers';
import { solveLp, checkSolution } from '../../mes/api/lp';
import { calculate } from '../../mes/api/nutrition-models';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string;
async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
/** Creates a user, completes the forced password change and returns a token. */
async function userToken(username: string, role: string, specialties: string[]): Promise<string> {
  await ok(api('POST', '/api/system/users', { username, role, password: STRONG, specialties }, T), 201);
  const first = (await api('POST', '/api/auth/login', { username, password: STRONG })).body.token;
  await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'Nutr1tion!Pass' }, first));
  return (await api('POST', '/api/auth/login', { username, password: 'Nutr1tion!Pass' })).body.token;
}

// Typical book values for illustration (DM basis); not a feed library.
const FEEDS = [
  { code: 'CORN', name: 'Corn grain', category: 'Concentrate', dm_pct: 88, price_per_kg: 0.26, max_inclusion_pct: 80, composition: { NEm: 2.24, NEg: 1.55, CP: 9.4, NDF: 9.5, EE: 4.2, Ca: 0.03, P: 0.3 } },
  { code: 'SBM', name: 'Soybean meal', category: 'Protein', dm_pct: 89, price_per_kg: 0.54, max_inclusion_pct: 30, composition: { NEm: 2.07, NEg: 1.4, CP: 49.9, NDF: 10, EE: 1.6, Ca: 0.4, P: 0.71 } },
  { code: 'HAY', name: 'Alfalfa hay', category: 'Roughage', dm_pct: 90, price_per_kg: 0.12, max_inclusion_pct: 100, composition: { NEm: 1.24, NEg: 0.68, CP: 18, NDF: 45, EE: 2.5, Ca: 1.4, P: 0.26 } },
  { code: 'LIME', name: 'Limestone', category: 'Mineral', dm_pct: 99, price_per_kg: 0.06, max_inclusion_pct: 2, composition: { NEm: 0, NEg: 0, CP: 0, NDF: 0, EE: 0, Ca: 38, P: 0.02 } },
  { code: 'DCP', name: 'Dicalcium phosphate', category: 'Mineral', dm_pct: 97, price_per_kg: 0.8, max_inclusion_pct: 2, composition: { NEm: 0, NEg: 0, CP: 0, NDF: 0, EE: 0, Ca: 22, P: 19.3 } }
];
const ids: Record<string, number> = {};

const suite: Suite = {
  async before() { S = await startServer('nut'); api = S.api; T = S.token; },
  async after() { await S.close(); },
  tests: [
    {
      name: 'LP solver: optimum matches exhaustive search and every constraint is satisfied',
      fn: () => {
        // 3 feeds on a 0.5 % grid: the LP optimum must be no worse than the best grid point.
        const p = { vars: ['a', 'b', 'c'], cost: [0.3, 0.6, 0.13], rows: [
          { name: 'sum', coef: [1, 1, 1], lo: 1, hi: 1 }, { name: 'CP', coef: [9.4, 49.9, 18], lo: 13 }, { name: 'NEm', coef: [2.24, 2.07, 1.24], lo: 1.75 }, { name: 'NDF', coef: [9.5, 10, 45], lo: 15, hi: 40 }],
        ub: [0.8, 0.3, 1] };
        const r = solveLp(p);
        assert.strictEqual(r.status, 'optimal');
        assert.ok(checkSolution(p, r.x).ok);
        let best = Infinity;
        for (let a = 0; a <= 200; a++) for (let b = 0; b + a <= 200; b++) {
          const x = [a / 200, b / 200, (200 - a - b) / 200];
          if (checkSolution(p, x).ok) best = Math.min(best, x[0] * 0.3 + x[1] * 0.6 + x[2] * 0.13);
        }
        assert.ok(r.objective <= best + 1e-9, `LP ${r.objective} vs grid ${best}`);
      }
    },
    {
      name: 'NUT-01 beef requirement (NASEM 2016 equations) is plausible and versioned',
      fn: async () => {
        const r = calculate('NASEM-BEEF-2016/growing-v1', { body_weight_kg: 300, adg_kg: 1.2, final_weight_kg: 600, intact_male: 0 });
        assert.strictEqual(r.standard, 'NASEM-BEEF-2016/growing-v1');
        assert.ok(r.dmi_kg > 6 && r.dmi_kg < 8, `DMI ${r.dmi_kg}`);
        assert.ok(r.bounds.NEm.min! > 1.5 && r.bounds.NEm.min! < 2.0, `NEm ${r.bounds.NEm.min}`);
        assert.ok(r.bounds.CP.min! > 11 && r.bounds.CP.min! < 15, `CP ${r.bounds.CP.min}`);
        assert.ok(r.daily.NEm_Mcal > 5 && r.daily.NEm_Mcal < 6);
        // Higher gain needs denser energy.
        const fast = calculate('NASEM-BEEF-2016/growing-v1', { body_weight_kg: 300, adg_kg: 1.6, final_weight_kg: 600, intact_male: 0 });
        assert.ok(fast.bounds.NEm.min! > r.bounds.NEm.min!);
        assert.strictEqual((await api('POST', '/api/mes/nutrition/requirements/preview', { standard: 'NASEM-BEEF-2016/growing-v1', inputs: { body_weight_kg: 5000 } }, T)).status, 400);
      }
    },
    {
      name: 'ingredient library validates composition and safety limits; changes are versioned',
      fn: async () => {
        for (const f of FEEDS) ids[f.code] = (await ok(api('POST', '/api/mes/nutrition/ingredients', f, T), 201)).id;
        assert.strictEqual((await api('POST', '/api/mes/nutrition/ingredients', Object.assign({}, FEEDS[0], { code: 'X1', composition: { Gold: 1 } }), T)).status, 400);
        assert.strictEqual((await api('POST', '/api/mes/nutrition/ingredients', Object.assign({}, FEEDS[0], { code: 'X2', min_inclusion_pct: 50, max_inclusion_pct: 10 }), T)).status, 400);
        assert.strictEqual((await api('POST', '/api/mes/nutrition/ingredients', FEEDS[0], T)).status, 409);
        const up = await ok(api('PUT', `/api/mes/nutrition/ingredients/${ids.CORN}`, { price_per_kg: 0.27 }, T));
        assert.strictEqual(up.version, 2);
      }
    },
    {
      name: 'AT-03 least-cost formulation meets every hard nutrient constraint and safety limit',
      fn: async () => {
        const req = await ok(api('POST', '/api/mes/nutrition/requirements', { name: 'Fattening steers 300 kg', standard: 'NASEM-BEEF-2016/growing-v1', target_type: 'group', target_code: 'PG-FT-001', inputs: { body_weight_kg: 300, adg_kg: 1.2, final_weight_kg: 600 } }, T), 201);
        const run = await ok(api('POST', '/api/mes/nutrition/formulations', {
          name: 'Grower ration', requirement_id: req.id, ingredient_ids: Object.values(ids),
          bounds: { NDF: { min: 20, max: 40 }, EE: { max: 6 }, CP: { min: 5 } }, // CP 5 must NOT lower the requirement's minimum
          inclusion: { [ids.SBM]: { max: 90 } } // cannot exceed the 30 % safety limit
        }, T), 201);
        assert.strictEqual(run.status, 'optimal', JSON.stringify(run.diagnosis));
        const sol = run.solution;
        assert.strictEqual(sol.verification.ok, true);
        const total = sol.lines.reduce((s: number, l: any) => s + l.pct_dm, 0);
        assert.ok(Math.abs(total - 100) < 1e-6, `total ${total}`);
        for (const n of sol.nutrients) assert.ok(n.ok, `${n.code} ${n.value} outside [${n.min}, ${n.max}]`);
        const cp = sol.nutrients.find((n: any) => n.code === 'CP');
        assert.ok(cp.min >= req.results.bounds.CP.min, 'requirement minimum kept');
        assert.ok(cp.value >= req.results.bounds.CP.min - 1e-6);
        for (const l of sol.lines) {
          const f = FEEDS.find((x) => x.code === l.code)!;
          assert.ok(l.pct_dm <= f.max_inclusion_pct + 1e-6, `${l.code} ${l.pct_dm} > safety ${f.max_inclusion_pct}`);
        }
        assert.ok(run.problem.notes.some((x: string) => /SBM.*safety limit/.test(x)));
        assert.ok(sol.cost_per_head_day > 0 && sol.as_fed_kg_per_head > sol.dmi_kg);
      }
    },
    {
      name: 'NUT-03 infeasible formulations are reported with a diagnosis and never relaxed',
      fn: async () => {
        const run = await ok(api('POST', '/api/mes/nutrition/formulations', {
          name: 'Impossible', dmi_kg: 7, ingredient_ids: [ids.CORN, ids.HAY], bounds: { CP: { min: 30 }, NEm: { min: 1.6 } }
        }, T), 201);
        assert.strictEqual(run.status, 'infeasible');
        assert.strictEqual(run.solution, null);
        const cp = run.diagnosis.constraints.find((c: any) => /CP/.test(c.name));
        assert.strictEqual(cp.conflict, true);
        assert.ok(cp.achievable.max < 30);
        // A constraint that is fine on its own is not blamed.
        assert.strictEqual(run.diagnosis.constraints.find((c: any) => /NEm/.test(c.name)).conflict, false);
        // Upper limit on a nutrient an ingredient has no value for: refused, not guessed.
        await ok(api('POST', '/api/mes/nutrition/ingredients', { code: 'MOL', name: 'Molasses', category: 'By-product', dm_pct: 75, price_per_kg: 0.2, composition: { NEm: 1.8, CP: 4 } }, T), 201);
        const all = await ok(api('GET', '/api/mes/nutrition/ingredients', undefined, T));
        const mol = all.find((g: any) => g.code === 'MOL');
        assert.strictEqual((await api('POST', '/api/mes/nutrition/formulations', { dmi_kg: 7, ingredient_ids: [ids.CORN, mol.id], bounds: { NDF: { max: 30 } } }, T)).status, 400);
        // Stock availability over the horizon is a hard limit too.
        await ok(api('PUT', `/api/mes/nutrition/ingredients/${ids.HAY}`, { available_kg: 1000 }, T));
        const short = await ok(api('POST', '/api/mes/nutrition/formulations', { dmi_kg: 7, ingredient_ids: [ids.CORN, ids.HAY], bounds: { NDF: { min: 30 } }, head_count: 50, days: 30 }, T), 201);
        assert.strictEqual(short.status, 'infeasible');
        assert.ok(short.diagnosis.constraints.some((c: any) => /HAY stock/.test(c.name)));
      }
    },
    {
      name: 'NUT-04 prescriptions: mixer limit, specialist approval by another user, supersession',
      fn: async () => {
        const runs = await ok(api('GET', '/api/mes/nutrition/formulations', undefined, T));
        const good = runs.find((r: any) => r.status === 'optimal');
        const bad = runs.find((r: any) => r.status === 'infeasible');
        const body = { run_id: good.id, target_type: 'group', target_code: 'PG-FT-001', head_count: 400, start_date: '2026-01-01' };
        assert.strictEqual((await api('POST', '/api/mes/nutrition/prescriptions', Object.assign({}, body, { run_id: bad.id }), T)).status, 400);
        const tooBig = await api('POST', '/api/mes/nutrition/prescriptions', Object.assign({}, body, { mixer_capacity_kg: 1000 }), T);
        assert.strictEqual(tooBig.status, 400); assert.ok(/mixer capacity/.test(tooBig.body.error));
        const rx = await ok(api('POST', '/api/mes/nutrition/prescriptions', Object.assign({}, body, { mixer_capacity_kg: 1000, batches_per_day: 4 }), T), 201);
        assert.strictEqual(rx.status, 'draft');
        assert.ok(rx.batch_kg_as_fed <= 1000);
        // The admin wrote it and has no nutrition specialty.
        assert.strictEqual((await api('POST', `/api/mes/nutrition/prescriptions/${rx.id}/review`, { decision: 'approve' }, T)).status, 403);
        const nut = await userToken('nutri1', 'Manager', ['nutrition']);
        const op = await userToken('oper1', 'Operator', []);
        assert.strictEqual((await api('POST', `/api/mes/nutrition/prescriptions/${rx.id}/review`, { decision: 'approve' }, op)).status, 403);
        assert.strictEqual((await api('POST', `/api/mes/nutrition/prescriptions/${rx.id}/review`, { decision: 'reject' }, nut)).status, 400, 'reason required');
        const ap = await ok(api('POST', `/api/mes/nutrition/prescriptions/${rx.id}/review`, { decision: 'approve', note: 'Checked' }, nut));
        assert.strictEqual(ap.status, 'approved'); assert.strictEqual(ap.reviewed_by, 'nutri1');
        // The specialist cannot approve their own prescription.
        const own = await ok(api('POST', '/api/mes/nutrition/prescriptions', Object.assign({}, body, { batches_per_day: 4, mixer_capacity_kg: 1000 }), nut), 201);
        assert.strictEqual((await api('POST', `/api/mes/nutrition/prescriptions/${own.id}/review`, { decision: 'approve' }, nut)).status, 403);
        // A second approved prescription for the same group supersedes the first.
        const nut2 = await userToken('nutri2', 'Operator', ['nutrition']);
        await ok(api('POST', `/api/mes/nutrition/prescriptions/${own.id}/review`, { decision: 'approve' }, nut2));
        assert.strictEqual((await ok(api('GET', `/api/mes/nutrition/prescriptions/${rx.id}`, undefined, T))).status, 'superseded');
        assert.strictEqual((await api('PATCH', '/api/system/users/1', { specialties: ['astrology'] }, T)).status, 400);
        const log = await ok(api('GET', '/api/system/audit?q=nutrition.approve', undefined, T));
        assert.strictEqual(log.total, 2);
      }
    },
    {
      name: 'nutrition permissions: viewers can read but not formulate',
      fn: async () => {
        const v = await userToken('viewn', 'Viewer', []);
        await ok(api('GET', '/api/mes/nutrition/ingredients', undefined, v));
        assert.strictEqual((await api('POST', '/api/mes/nutrition/formulations', { dmi_kg: 7, ingredient_ids: [ids.CORN] }, v)).status, 403);
      }
    }
  ]
};
export default suite;
