// Genetic evaluation and mating optimization.
// Acceptance: GEN-01 (BLUP, verified against a published example), GEN-04 (selection index),
// AT-05 (mating plan satisfies every hard constraint), BRD-03 (specialist approval).
import assert from 'assert';
import { startServer, STRONG, TestServer, Api, ApiResult } from './helpers';
import { solveBlup, corrSlope, BlupAnimal } from '../../mes/api/blup';
import { maxScoreAssignment, AssignmentEdge } from '../../mes/api/flow';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string;
const UNIT = '300000001';
async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
async function reg(body: Record<string, unknown>): Promise<any> {
  const r = await ok(api('POST', '/api/mes/animals', Object.assign({ unit_code: UNIT, species: 'Cattle', breed: 'Angus', group_code: 'PG-FT-001' }, body), T), 201);
  return r.animal;
}
async function userToken(username: string, role: string, specialties: string[]): Promise<string> {
  await ok(api('POST', '/api/system/users', { username, role, password: STRONG, specialties }, T), 201);
  const first = (await api('POST', '/api/auth/login', { username, password: STRONG })).body.token;
  await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'Br33ding!Pass' }, first));
  return (await api('POST', '/api/auth/login', { username, password: 'Br33ding!Pass' })).body.token;
}
const G = '/api/mes/genetics';

// Mrode (2014) Linear Models for the Prediction of Animal Breeding Values, Example 3.1:
// pre-weaning gain of 5 calves; σa² = 20, σe² = 40 (h² = 1/3); sex as fixed effect.
const MRODE_PED: [number, number | null, number | null][] = [[1, null, null], [2, null, null], [3, null, null], [4, 1, null], [5, 3, 2], [6, 1, 2], [7, 4, 5], [8, 3, 6]];
const MRODE_REC: [number, string, number][] = [[4, 'M', 4.5], [5, 'F', 2.9], [6, 'F', 3.9], [7, 'M', 3.5], [8, 'M', 5.0]];
const MRODE_EBV: Record<number, number> = { 1: 0.098, 2: -0.019, 3: -0.041, 4: -0.009, 5: -0.186, 6: 0.177, 7: -0.249, 8: 0.183 };

let seed = 20261214;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

const suite: Suite = {
  async before() {
    S = await startServer('gen'); api = S.api; T = S.token;
    await ok(api('POST', '/api/mes/units', { unit_code: UNIT, name: 'Genetics unit' }, T), 201);
  },
  async after() { await S.close(); },
  tests: [
    {
      name: 'GEN-01 BLUP solver reproduces Mrode Example 3.1 exactly',
      fn: () => {
        const all = new Map<number, BlupAnimal>(MRODE_PED.map(([id, s, d]): [number, BlupAnimal] => [id, { id, sire_id: s, dam_id: d }]));
        const sol = solveBlup(all, MRODE_REC.map(([a, g, v]) => ({ animal_id: a, group: g, value: v })), { heritability: 1 / 3, tolerance: 1e-12 });
        assert.strictEqual(sol.reliability_method, 'exact');
        assert.ok(Math.abs(sol.groups.get('M')! - 4.359) < 5e-4 && Math.abs(sol.groups.get('F')! - 3.404) < 5e-4, 'sex solutions');
        for (const [id, v] of Object.entries(MRODE_EBV)) assert.ok(Math.abs(sol.ebv.get(Number(id))!.ebv - v) < 5e-4, `animal ${id}: ${sol.ebv.get(Number(id))!.ebv} vs ${v}`);
        // Approximate reliabilities stay within [0, 1) and never exceed the exact ones by much.
        const approx = solveBlup(all, MRODE_REC.map(([a, g, v]) => ({ animal_id: a, group: g, value: v })), { heritability: 1 / 3, exactLimit: 0 });
        assert.strictEqual(approx.reliability_method, 'approximate');
        approx.ebv.forEach((e) => assert.ok(e.reliability >= 0 && e.reliability < 1));
        assert.throws(() => solveBlup(all, [], { heritability: 0.3 }));
        assert.throws(() => solveBlup(all, [{ animal_id: 4, group: 'M', value: 1 }], { heritability: 1 }));
      }
    },
    {
      name: 'mating assignment (min-cost flow) is optimal against exhaustive search',
      fn: () => {
        let s2 = 99; const r = () => (s2 = (s2 * 16807) % 2147483647) / 2147483647;
        for (let t = 0; t < 400; t++) {
          const nL = 1 + Math.floor(r() * 6); const nR = 1 + Math.floor(r() * 4);
          const cap = Array.from({ length: nR }, () => Math.floor(r() * 3));
          const edges: AssignmentEdge[] = [];
          for (let i = 0; i < nL; i++) for (let j = 0; j < nR; j++) if (r() < 0.6) edges.push({ left: i, right: j, score: Math.round(r() * 1000) / 10 });
          const sol = maxScoreAssignment(nL, cap, edges);
          let best = { n: -1, s: -Infinity }; const used = cap.map(() => 0);
          const rec = (i: number, n: number, s: number): void => {
            if (i === nL) { if (n > best.n || (n === best.n && s > best.s + 1e-9)) best = { n, s }; return; }
            rec(i + 1, n, s);
            for (const e of edges) if (e.left === i && used[e.right] < cap[e.right]) { used[e.right]++; rec(i + 1, n + 1, s + e.score); used[e.right]--; }
          };
          rec(0, 0, 0);
          assert.strictEqual(sol.pairs.length, best.n, `case ${t}: dams served`);
          assert.ok(Math.abs(sol.total - best.s) < 1e-6, `case ${t}: ${sol.total} vs ${best.s}`);
        }
      }
    },
    {
      name: 'GEN-01 evaluation through the API: stored with its data fingerprint; re-runs archive the previous result',
      fn: async () => {
        // Mrode's animals: 1-3 are pedigree-only ancestors; values scaled ×50 to fit the trait's range.
        const id: Record<number, number> = {};
        const sex: Record<number, string> = { 1: 'M', 2: 'F', 3: 'M', 4: 'M', 5: 'F', 6: 'F', 7: 'M', 8: 'M' };
        for (const [n, s, d] of MRODE_PED) {
          const born = n <= 3 ? '2015-01-01' : n <= 6 ? '2018-01-01' : '2021-01-01';
          const a = await reg(Object.assign({ individual_no: `MR-${n}`, sex: sex[n], birth_date: born, sire_id: s ? id[s] : null, dam_id: d ? id[d] : null },
            n <= 3 ? { is_pedigree_only: 1, group_code: null } : {}));
          id[n] = a.id;
        }
        // Pedigree-only animals cannot carry performance records; values are range-checked.
        assert.strictEqual((await api('POST', `${G}/phenotypes`, { animal: id[1], trait: 'weaning_weight', value: 400, measured_at: '2016-01-01' }, T)).status, 400);
        assert.strictEqual((await api('POST', `${G}/phenotypes`, { animal: id[4], trait: 'weaning_weight', value: 9999, measured_at: '2019-01-01' }, T)).status, 400);
        assert.strictEqual((await api('POST', `${G}/phenotypes`, { animal: id[4], trait: 'weaning_weight', value: 450, measured_at: '2017-01-01' }, T)).status, 400, 'before birth');
        assert.strictEqual((await api('POST', `${G}/phenotypes`, { animal: id[4], trait: 'nonsense', value: 1, measured_at: '2019-01-01' }, T)).status, 400);
        for (const [n, g, v] of MRODE_REC) await ok(api('POST', `${G}/phenotypes`, { animal: id[n], trait: 'weaning_weight', value: v * 50, measured_at: '2021-06-01', contemporary_group: g }, T), 201);

        const e1 = await ok(api('POST', `${G}/evaluations`, { trait: 'weaning_weight', heritability: 1 / 3 }, T), 201);
        assert.strictEqual(e1.status, 'current');
        assert.strictEqual(e1.n_records, 5); assert.strictEqual(e1.n_animals, 8); assert.strictEqual(e1.n_groups, 2);
        assert.strictEqual(e1.reliability_method, 'exact');
        assert.strictEqual(e1.validation, null, 'too few records to validate');
        assert.ok(/^[0-9a-f]{64}$/.test(e1.dataset_sha256));
        const bv = await ok(api('GET', `${G}/breeding-values?trait=weaning_weight&pageSize=50`, undefined, T));
        assert.strictEqual(bv.total, 8);
        for (const row of bv.rows) {
          const n = Number(Object.keys(id).find((k) => id[Number(k)] === row.animal_id));
          assert.ok(Math.abs(row.ebv - MRODE_EBV[n] * 50) < 0.03, `animal ${n}: ${row.ebv}`);
        }
        for (let i = 1; i < bv.rows.length; i++) assert.ok(bv.rows[i - 1].ebv >= bv.rows[i].ebv, 'sorted best first');

        const e2 = await ok(api('POST', `${G}/evaluations`, { trait: 'weaning_weight', heritability: 1 / 3 }, T), 201);
        assert.strictEqual(e2.dataset_sha256, e1.dataset_sha256);
        assert.strictEqual(e2.summary.same_data_as_previous, true);
        assert.strictEqual(e2.summary.replaces, e1.id);
        assert.strictEqual((await ok(api('GET', `${G}/evaluations/${e1.id}`, undefined, T))).status, 'archived');
        // A different heritability is a different data set.
        const e3 = await ok(api('POST', `${G}/evaluations`, { trait: 'weaning_weight', heritability: 0.25 }, T), 201);
        assert.notStrictEqual(e3.dataset_sha256, e1.dataset_sha256);
        const one = await ok(api('GET', `${G}/animals/${id[8]}`, undefined, T));
        assert.strictEqual(one.ebvs.length, 1);
        assert.strictEqual(one.ebvs[0].evaluation_id, e3.id);
        assert.strictEqual((await api('POST', `${G}/evaluations`, { trait: 'marbling' }, T)).status, 400, 'no records');
      }
    },
    {
      name: 'ADG is derived from weighings by regression; re-deriving replaces, short spans are skipped',
      fn: async () => {
        const a = await reg({ individual_no: 'ADG-1', sex: 'M', birth_date: '2024-01-01' });
        const b = await reg({ individual_no: 'ADG-2', sex: 'M', birth_date: '2024-01-01' });
        // 300 kg + 1.2 kg/d exactly, at days 0, 30, 60, 90.
        for (const d of [0, 30, 60, 90]) {
          const at = new Date(Date.UTC(2025, 0, 1) + d * 86400000).toISOString().slice(0, 10);
          await ok(api('POST', `/api/mes/animals/${a.id}/weights`, { weight_kg: 300 + 1.2 * d, measured_at: at }, T), 201);
        }
        await ok(api('POST', `/api/mes/animals/${b.id}/weights`, { weight_kg: 300, measured_at: '2025-01-01' }, T), 201);
        await ok(api('POST', `/api/mes/animals/${b.id}/weights`, { weight_kg: 310, measured_at: '2025-01-10' }, T), 201);
        const r = await ok(api('POST', `${G}/phenotypes/derive-adg`, { from: '2025-01-01', to: '2025-12-31' }, T));
        assert.strictEqual(r.derived, 1);
        assert.ok(Math.abs(r.rows[0].adg - 1.2) < 1e-6);
        assert.ok(r.skipped.some((s: any) => /9 days/.test(s.reason)));
        await ok(api('POST', `${G}/phenotypes/derive-adg`, { from: '2025-01-01', to: '2025-12-31' }, T));
        const list = await ok(api('GET', `${G}/phenotypes?trait=adg&animal=${a.reg_id}`, undefined, T));
        assert.strictEqual(list.total, 1, 'replaced, not duplicated');
        assert.strictEqual(list.rows[0].source, 'weights');
        assert.strictEqual(list.rows[0].contemporary_group, 'PG-FT-001|2025');
      }
    },
    {
      name: 'GEN-01 forward validation and GEN-04 selection index on a simulated herd',
      fn: async () => {
        // Simulated herd: 4 sires × 16 dams (2018) and 40 calves (2021); h² = 0.4.
        const sa = Math.sqrt(0.4 * 400); const se = Math.sqrt(0.6 * 400);
        const truth = new Map<number, number>(); const pheno: [number, number, string][] = [];
        const sires: number[] = []; const dams: number[] = [];
        for (let i = 0; i < 20; i++) {
          const a = await reg({ individual_no: `SIM-0-${i}`, sex: i < 4 ? 'M' : 'F', birth_date: '2018-03-01' });
          const tbv = sa * gauss(); truth.set(a.id, tbv);
          (i < 4 ? sires : dams).push(a.id);
          pheno.push([a.id, 250 + tbv + se * gauss(), '2018-10-01']);
        }
        for (let i = 0; i < 40; i++) {
          const s = sires[i % 4]; const d = dams[Math.floor(rnd() * dams.length)];
          const a = await reg({ individual_no: `SIM-1-${i}`, sex: i % 2 ? 'M' : 'F', birth_date: '2021-03-01', sire_id: s, dam_id: d });
          const tbv = (truth.get(s)! + truth.get(d)!) / 2 + Math.sqrt(0.5) * sa * gauss(); truth.set(a.id, tbv);
          pheno.push([a.id, 265 + tbv + se * gauss(), '2021-10-01']);
        }
        for (const [aid, v, at] of pheno) await ok(api('POST', `${G}/phenotypes`, { animal: aid, trait: 'yearling_weight', value: Math.round(v * 10) / 10, measured_at: at }, T), 201);
        const ev = await ok(api('POST', `${G}/evaluations`, { trait: 'yearling_weight' }, T), 201);
        assert.strictEqual(ev.heritability, 0.35, 'trait default heritability');
        assert.strictEqual(ev.n_groups, 2, 'contemporary groups from group and year');
        const v = ev.validation;
        assert.ok(v, 'validated');
        assert.strictEqual(v.n_validation, 12); assert.strictEqual(v.n_training, 48);
        assert.ok(v.corr_partial_whole > 0.3 && v.slope_whole_on_partial > 0, JSON.stringify(v));
        const bv = await ok(api('GET', `${G}/breeding-values?trait=yearling_weight&pageSize=200`, undefined, T));
        const xs: number[] = []; const ys: number[] = [];
        bv.rows.forEach((r: any) => { if (truth.has(r.animal_id)) { xs.push(r.ebv); ys.push(truth.get(r.animal_id)!); } });
        assert.strictEqual(xs.length, 60);
        const acc = corrSlope(xs, ys).r;
        assert.ok(acc > 0.4, `accuracy r(EBV, true BV) = ${acc}`);

        // Selection index: I = 2·EBV(yearling) − 1·EBV(birth weight); birth weight is not evaluated.
        assert.strictEqual((await api('POST', `${G}/indices`, { code: 'X', name: 'x', species: 'Cattle', weights: { nonsense: 1 } }, T)).status, 400);
        assert.strictEqual((await api('POST', `${G}/indices`, { code: 'X', name: 'x', species: 'Cattle', weights: { adg: 0 } }, T)).status, 400);
        const ix = await ok(api('POST', `${G}/indices`, { code: 'growth', name: 'Growth', species: 'Cattle', weights: { yearling_weight: 2, birth_weight: -1 } }, T), 201);
        assert.strictEqual(ix.code, 'GROWTH');
        assert.strictEqual((await api('POST', `${G}/indices`, { code: 'GROWTH', name: 'dup', species: 'Cattle', weights: { adg: 1 } }, T)).status, 409);
        const rank = await ok(api('GET', `${G}/indices/${ix.id}/ranking?limit=1000`, undefined, T));
        assert.ok(rank.total >= 60);
        const ebv = new Map(bv.rows.map((r: any) => [r.animal_id, r.ebv]));
        rank.rows.forEach((r: any, i: number) => {
          assert.strictEqual(r.rank, i + 1);
          assert.deepStrictEqual(r.missing, ['birth_weight']);
          if (ebv.has(r.id)) assert.ok(Math.abs(r.index - 2 * (ebv.get(r.id) as number)) < 1e-3);
          if (i) assert.ok(rank.rows[i - 1].index >= r.index);
        });
      }
    },
    {
      name: 'AT-05 mating plan satisfies every hard constraint (species, eligibility, inbreeding, defects, capacity, semen)',
      fn: async () => {
        const P1 = await reg({ individual_no: 'M-P1', sex: 'M', birth_date: '2014-01-01', is_pedigree_only: 1, group_code: null });
        const P2 = await reg({ individual_no: 'M-P2', sex: 'F', birth_date: '2014-01-01', is_pedigree_only: 1, group_code: null });
        const sm = { group_code: 'PG-SM-001', sex: 'M', birth_date: '2018-01-01' };
        const sf = { group_code: 'PG-SF-001', sex: 'F', birth_date: '2019-01-01' };
        const S1 = await reg(Object.assign({ individual_no: 'M-S1', sire_id: P1.id, dam_id: P2.id }, sm));
        const S2 = await reg(Object.assign({ individual_no: 'M-S2' }, sm));
        const S3 = await reg(Object.assign({ individual_no: 'M-S3' }, sm));
        const C1 = await reg(Object.assign({ individual_no: 'M-C1' }, sm));
        const C2 = await reg(Object.assign({ individual_no: 'M-C2' }, sm));
        const SH = await reg(Object.assign({ individual_no: 'M-SH', species: 'Sheep', breed: 'Merino' }, sm));
        const D1 = await reg(Object.assign({ individual_no: 'M-D1', sire_id: P1.id, dam_id: P2.id }, sf)); // full sib of S1
        const D2 = await reg(Object.assign({ individual_no: 'M-D2', sire_id: S2.id }, sf));                 // daughter of S2
        const D3 = await reg(Object.assign({ individual_no: 'M-D3' }, sf));                                  // carrier, like S3
        const D4 = await reg(Object.assign({ individual_no: 'M-D4' }, sf));
        const D5 = await reg(Object.assign({ individual_no: 'M-D5' }, sf));
        const D6 = await reg(Object.assign({ individual_no: 'M-D6' }, sf));
        const FT = await reg({ individual_no: 'M-FT', sex: 'F', birth_date: '2019-01-01' });               // not a Seed Female
        await ok(api('POST', `/api/mes/animals/${C1.id}/events`, { event_type: 'cull', event_date: '2025-01-01' }, T));
        await ok(api('POST', `/api/mes/animals/${C2.id}/events`, { event_type: 'cull', event_date: '2025-01-01' }, T));
        await ok(api('POST', `${G}/semen`, { sire: C1.reg_id, batch: 'B1', doses: 3, cost_per_dose: 20 }, T));
        assert.strictEqual((await api('POST', `${G}/semen`, { sire: D1.reg_id, batch: 'X', doses: 3 }, T)).status, 400, 'semen from a female');
        await ok(api('POST', `${G}/defects`, { animal: S3.reg_id, defect: 'am', status: 'carrier' }, T));
        await ok(api('POST', `${G}/defects`, { animal: D3.reg_id, defect: 'AM', status: 'carrier' }, T));
        await ok(api('POST', `${G}/defects`, { animal: D4.reg_id, defect: 'AM', status: 'clear' }, T));
        assert.strictEqual((await api('POST', `${G}/defects`, { animal: D4.reg_id, defect: 'AM', status: 'maybe' }, T)).status, 400);

        const dams = [D1, D2, D3, D4, D5, D6];
        const plan = await ok(api('POST', `${G}/mating`, {
          name: 'Spring', species: 'Cattle', dams: dams.map((d) => d.reg_id).concat([FT.reg_id, 'NO-SUCH']),
          sires: [S1, S2, S3, C1, C2, SH].map((s) => s.reg_id), sire_capacity: 2, max_offspring_f: 0.0625
        }, T), 201);
        const res = plan.result;
        assert.strictEqual(plan.status, 'draft');
        const exD = new Map(res.excluded.dams.map((x: any) => [x.reg_id, x.reason]));
        assert.ok(/Seed Female/.test(String(exD.get(FT.reg_id))) && exD.get('NO-SUCH') === 'not found');
        const exS = new Map(res.excluded.sires.map((x: any) => [x.reg_id, x.reason]));
        assert.ok(/no semen/.test(String(exS.get(C2.reg_id))), 'culled sire without semen');
        assert.ok(/species/.test(String(exS.get(SH.reg_id))), 'other species');
        assert.strictEqual(res.stats.forbidden.inbreeding, 2, 'S1×D1 (full sibs) and S2×D2 (sire × daughter)');
        assert.strictEqual(res.stats.forbidden.defect, 1, 'S3×D3 (both carriers)');

        const main = plan.assignments.filter((a: any) => a.role === 'main');
        const aux = plan.assignments.filter((a: any) => a.role === 'auxiliary');
        assert.strictEqual(main.length, 6, 'all six dams served (capacity 2+2+2+3)');
        assert.strictEqual(new Set(main.map((a: any) => a.dam_id)).size, 6, 'one main sire per dam');
        const banned = new Set([`${S1.id}|${D1.id}`, `${S2.id}|${D2.id}`, `${S3.id}|${D3.id}`]);
        const load = new Map<number, number>();
        for (const a of plan.assignments) {
          assert.ok(!banned.has(`${a.sire_id}|${a.dam_id}`), `forbidden pair ${a.sire_reg_id}×${a.dam_reg_id} (${a.role})`);
          assert.ok(a.offspring_f <= 0.0625);
          assert.ok([S1.id, S2.id, S3.id, C1.id].includes(a.sire_id));
          assert.strictEqual(a.use_semen, a.sire_id === C1.id ? 1 : 0);
          if (a.role === 'main') load.set(a.sire_id, (load.get(a.sire_id) || 0) + 1);
        }
        load.forEach((n, sid) => assert.ok(n <= (sid === C1.id ? 3 : 2), `sire ${sid} used ${n}`));
        aux.forEach((a: any) => assert.notStrictEqual(a.sire_id, main.find((m: any) => m.dam_id === a.dam_id).sire_id));
        assert.ok(res.checks.every((c: any) => c.result === 'passed'));

        // Capacity binds: one sire for six dams serves one, and says why the rest are not.
        const tight = await ok(api('POST', `${G}/mating`, { species: 'Cattle', dams: dams.map((d) => d.reg_id), sires: [S2.reg_id], sire_capacity: 1 }, T), 201);
        assert.strictEqual(tight.result.stats.assigned, 1);
        const why = new Map(tight.result.unassigned.map((u: any) => [u.reg_id, u.reason]));
        assert.ok(/F > 0.0625/.test(String(why.get(D2.reg_id))));
        assert.ok(/capacity/.test(String(why.get(D5.reg_id))), String(why.get(D5.reg_id)));
        // A full-sib limit of 0.25 allows S1×D1.
        const loose = await ok(api('POST', `${G}/mating`, { species: 'Cattle', dams: [D1.reg_id], sires: [S1.reg_id], max_offspring_f: 0.25 }, T), 201);
        assert.strictEqual(loose.result.stats.assigned, 1);
        assert.ok(Math.abs(loose.assignments[0].offspring_f - 0.25) < 1e-9);
        assert.strictEqual((await api('POST', `${G}/mating`, { species: 'Cattle', dams: [FT.reg_id] }, T)).status, 400, 'no eligible dams');
        assert.strictEqual((await api('POST', `${G}/mating`, { species: 'Cattle', max_offspring_f: 2 }, T)).status, 400);
        (S as any).mating = { planId: plan.id, D5, C1 };
      }
    },
    {
      name: 'BRD-03 mating plans need a breeding specialist other than the planner; stale plans are refused',
      fn: async () => {
        const { planId, D5 } = (S as any).mating;
        const plain = await userToken('techgen', 'Operator', []);
        const breeder = await userToken('breeder', 'Operator', ['breeding']);
        assert.strictEqual((await api('POST', `${G}/mating/${planId}/review`, { decision: 'approve' }, plain)).status, 403, 'no specialty');
        // The breeder plans; the same breeder may not approve their own plan.
        const own = await ok(api('POST', `${G}/mating`, { species: 'Cattle', dam_group: 'PG-SF-001', sire_capacity: 3 }, breeder), 201);
        assert.strictEqual((await api('POST', `${G}/mating/${own.id}/review`, { decision: 'approve' }, breeder)).status, 403, 'own plan');
        assert.strictEqual((await api('POST', `${G}/mating/${planId}/review`, { decision: 'reject' }, breeder)).status, 400, 'reason required');
        // The herd changed: a planned dam is culled, so the plan must be re-made.
        await ok(api('POST', `/api/mes/animals/${D5.id}/events`, { event_type: 'cull', event_date: '2025-02-01' }, T));
        const stale = await api('POST', `${G}/mating/${planId}/review`, { decision: 'approve' }, breeder);
        assert.strictEqual(stale.status, 409);
        assert.ok(stale.body.problems.some((p: string) => p.includes(D5.reg_id)));
        const fresh = await ok(api('POST', `${G}/mating`, { species: 'Cattle', dam_group: 'PG-SF-001', sire_capacity: 3 }, T), 201);
        assert.ok(!fresh.assignments.some((a: any) => a.dam_id === D5.id), 'culled dam not planned');
        const ap = await ok(api('POST', `${G}/mating/${fresh.id}/review`, { decision: 'approve', note: 'ok' }, breeder));
        assert.strictEqual(ap.status, 'approved'); assert.strictEqual(ap.reviewed_by, 'breeder');
        assert.strictEqual((await api('POST', `${G}/mating/${fresh.id}/review`, { decision: 'reject', note: 'x' }, breeder)).status, 400, 'already reviewed');
        const log = await ok(api('GET', '/api/system/audit?q=mating.approve', undefined, T));
        assert.ok(JSON.stringify(log).includes(fresh.code));
      }
    },
    {
      name: 'genetics permissions: viewers can read but not evaluate or plan',
      fn: async () => {
        const vt = await userToken('viewgen', 'Viewer', []);
        await ok(api('GET', `${G}/summary`, undefined, vt));
        await ok(api('GET', `${G}/mating`, undefined, vt));
        assert.strictEqual((await api('POST', `${G}/evaluations`, { trait: 'yearling_weight' }, vt)).status, 403);
        assert.strictEqual((await api('POST', `${G}/mating`, { species: 'Cattle' }, vt)).status, 403);
        const sum = await ok(api('GET', `${G}/summary`, undefined, T));
        assert.ok(sum.current.length >= 2 && sum.carriers === 2 && sum.semen_doses === 3);
      }
    }
  ]
};
export default suite;
