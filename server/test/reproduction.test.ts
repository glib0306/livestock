// Reproduction records (MES-03): matings, repeat services, semen use, plan compliance,
// pregnancy checks, births with offspring registration, weaning and promotion.
import assert from 'assert';
import { startServer, STRONG, TestServer, Api, ApiResult } from './helpers';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string;
const UNIT = '500000001';
const R = '/api/mes/reproduction';
async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
let n = 0;
async function reg(body: Record<string, unknown>): Promise<any> {
  return (await ok(api('POST', '/api/mes/animals', Object.assign({ unit_code: UNIT, species: 'Cattle', breed: 'Angus', birth_date: '2020-01-01', individual_no: `R-${++n}` }, body), T), 201)).animal;
}
const dayAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
const plus = (date: string, d: number) => new Date(Date.parse(date) + d * 86400000).toISOString().slice(0, 10);
const F = { sex: 'F', group_code: 'PG-SF-001' }; const M = { sex: 'M', group_code: 'PG-SM-001' };
const ctx: Record<string, any> = {};

const suite: Suite = {
  async before() {
    S = await startServer('repro'); api = S.api; T = S.token;
    await ok(api('POST', '/api/mes/units', { unit_code: UNIT, name: 'Repro unit' }, T), 201);
  },
  async after() { await S.close(); },
  tests: [
    {
      name: 'MES-03 matings: eligibility, AI draws semen doses, repeat services, pregnant dams cannot be served',
      fn: async () => {
        const d1 = await reg(F); const d2 = await reg(F); const s1 = await reg(M); const s2 = await reg(M); const ram = await reg(Object.assign({ species: 'Sheep', breed: 'Merino' }, M));
        const culled = await reg(M);
        await ok(api('POST', `/api/mes/animals/${culled.id}/events`, { event_type: 'cull' }, T));
        await ok(api('POST', '/api/mes/genetics/semen', { sire: culled.reg_id, batch: 'C-1', doses: 1, cost_per_dose: 30 }, T));
        const post = (b: any) => api('POST', `${R}/matings`, b, T);
        assert.strictEqual((await post({ dam: s1.reg_id, sire: s2.reg_id })).status, 400, 'dam must be female');
        assert.strictEqual((await post({ dam: d1.reg_id, sire: ram.reg_id })).status, 400, 'species');
        assert.ok(/use AI/.test((await post({ dam: d1.reg_id, sire: culled.reg_id, mating_date: dayAgo(300) })).body.error), 'culled sire only by AI');
        const ai = await ok(post({ dam: d1.reg_id, sire: culled.reg_id, method: 'ai', mating_date: dayAgo(300), technician: 'AI tech' }), 201);
        assert.strictEqual(ai.semen_batch, 'C-1'); assert.strictEqual(ai.service_no, 1);
        assert.strictEqual(ai.expected_due, plus(dayAgo(300), 283));
        const semen = await ok(api('GET', '/api/mes/genetics/semen', undefined, T));
        assert.strictEqual(semen.find((x: any) => x.batch === 'C-1').doses, 0);
        assert.ok(/empty/.test((await post({ dam: d2.reg_id, sire: culled.reg_id, method: 'ai', semen_batch: 'C-1', mating_date: dayAgo(299) })).body.error));
        // Returns to heat: a second service 21 days later is a repeat; the first did not take.
        const rep = await ok(post({ dam: d1.reg_id, sire: s1.reg_id, mating_date: dayAgo(279) }), 201);
        assert.strictEqual(rep.service_no, 2);
        assert.strictEqual((await ok(api('GET', `${R}/matings/${ai.id}`, undefined, T))).status, 'not_pregnant');
        assert.strictEqual((await api('POST', `${R}/matings/${rep.id}/checks`, { result: 'pregnant', check_date: dayAgo(290) }, T)).status, 400, 'check before mating');
        const chk = await ok(api('POST', `${R}/matings/${rep.id}/checks`, { result: 'pregnant', check_date: dayAgo(240), method: 'ultrasound' }, T), 201);
        assert.strictEqual(chk.status, 'pregnant'); assert.strictEqual(chk.checks.length, 1);
        assert.strictEqual((await post({ dam: d1.reg_id, sire: s2.reg_id, mating_date: dayAgo(200) })).status, 409, 'pregnant dam');
        // Related pair: recorded (it happened) with a warning.
        const daughter = await reg(Object.assign({ sire_id: s2.id, dam_id: d2.id, birth_date: '2022-01-01' }, F));
        const inb = await ok(post({ dam: daughter.reg_id, sire: s2.reg_id, mating_date: dayAgo(100) }), 201);
        assert.ok(inb.warnings.some((w: string) => /inbreeding 25 %/.test(w)) && inb.offspring_f === 0.25);
        Object.assign(ctx, { d1, d2, s1, s2, rep });
      }
    },
    {
      name: 'BRD-03 a mating that cites a plan must be approved and match the plan\'s sire for that dam',
      fn: async () => {
        const { d2, s1, s2 } = ctx;
        await ok(api('POST', '/api/system/users', { username: 'breeder2', role: 'Operator', password: STRONG, specialties: ['breeding'] }, T), 201);
        const f = (await api('POST', '/api/auth/login', { username: 'breeder2', password: STRONG })).body.token;
        await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'Br33der!Passw0rd' }, f));
        const bt = (await api('POST', '/api/auth/login', { username: 'breeder2', password: 'Br33der!Passw0rd' })).body.token;
        const plan = await ok(api('POST', '/api/mes/genetics/mating', { species: 'Cattle', dams: [d2.reg_id], sires: [s1.reg_id] }, T), 201);
        assert.ok(/not approved/.test((await api('POST', `${R}/matings`, { dam: d2.reg_id, sire: s1.reg_id, scenario_id: plan.id }, T)).body.error));
        await ok(api('POST', `/api/mes/genetics/mating/${plan.id}/review`, { decision: 'approve' }, bt));
        assert.ok(/another sire/.test((await api('POST', `${R}/matings`, { dam: d2.reg_id, sire: s2.reg_id, scenario_id: plan.id }, T)).body.error));
        const m = await ok(api('POST', `${R}/matings`, { dam: d2.reg_id, sire: s1.reg_id, scenario_id: plan.id, mating_date: dayAgo(30) }, T), 201);
        assert.strictEqual(m.scenario_id, plan.id);
      }
    },
    {
      name: 'births register live offspring with sire, dam and birth weight; stillborn are counted, not registered',
      fn: async () => {
        const { d1, s1, rep } = ctx;
        assert.strictEqual((await api('POST', `${R}/births`, { dam: d1.reg_id, outcome: 'birth', offspring: [] }, T)).status, 400);
        assert.strictEqual((await api('POST', `${R}/births`, { dam: d1.reg_id, outcome: 'birth', offspring: [{ individual_no: 'C1', sex: 'X' }] }, T)).status, 400);
        const b = await ok(api('POST', `${R}/births`, { dam: d1.reg_id, outcome: 'birth', birth_date: dayAgo(0), calving_ease: 2,
          offspring: [{ individual_no: 'TWIN-A', sex: 'M', birth_weight: 36.5, rfid: 'RF-TWIN-A' }, { individual_no: 'TWIN-B', sex: 'F', stillborn: true }] }, T), 201);
        assert.strictEqual(b.mating_id, rep.id, 'found the pregnant service');
        assert.strictEqual(b.litter_size, 2); assert.strictEqual(b.live_born, 1);
        assert.strictEqual(b.gestation_days, 279); assert.strictEqual(b.warnings.length, 0);
        const calf = (await ok(api('GET', `/api/mes/animals/${b.offspring[0].id}`, undefined, T))).animal;
        assert.strictEqual(calf.sire_id, s1.id); assert.strictEqual(calf.dam_id, d1.id);
        assert.strictEqual(calf.group_code, 'PG-YG-001'); assert.strictEqual(calf.birth_date, dayAgo(0));
        assert.ok(b.offspring[1].stillborn && !b.offspring[1].id);
        const bw = await ok(api('GET', `/api/mes/genetics/phenotypes?trait=birth_weight&animal=${calf.reg_id}`, undefined, T));
        assert.strictEqual(bw.rows[0].value, 36.5);
        assert.strictEqual((await ok(api('GET', `${R}/matings/${rep.id}`, undefined, T))).status, 'calved');
        // An abortion closes the service without offspring; a short gestation is flagged.
        const { d2 } = ctx;
        const ab = await ok(api('POST', `${R}/births`, { dam: d2.reg_id, outcome: 'abortion', birth_date: dayAgo(1) }, T), 201);
        assert.strictEqual(ab.live_born, 0);
      }
    },
    {
      name: 'weaning records the 200-day adjusted weight and moves the calf; promotion needs weaning',
      fn: async () => {
        const calf = await reg({ sex: 'F', group_code: 'PG-YG-001', birth_date: dayAgo(210) });
        await ok(api('POST', '/api/mes/genetics/phenotypes', { animal: calf.reg_id, trait: 'birth_weight', value: 40, measured_at: dayAgo(210) }, T), 201);
        assert.ok(/not been weaned/.test((await api('POST', `${R}/promotions`, { animal: calf.reg_id, to_group: 'PG-CD-001' }, T)).body.error));
        const w = await ok(api('POST', `${R}/weanings`, { animal: calf.reg_id, weight_kg: 250, wean_date: dayAgo(0), to_group: 'PG-NT-001' }, T), 201);
        assert.strictEqual(w.age_days, 210); assert.strictEqual(w.adjusted_200d, 240);
        assert.strictEqual((await api('POST', `${R}/weanings`, { animal: calf.reg_id, weight_kg: 250 }, T)).status, 409);
        const ww = await ok(api('GET', `/api/mes/genetics/phenotypes?trait=weaning_weight&animal=${calf.reg_id}`, undefined, T));
        assert.strictEqual(ww.rows[0].value, 240);
        const d = await ok(api('GET', `/api/mes/animals/${calf.id}`, undefined, T));
        assert.strictEqual(d.animal.group_code, 'PG-NT-001'); assert.strictEqual(d.weights.length, 1);
        assert.strictEqual((await api('POST', `${R}/promotions`, { animal: calf.reg_id, to_group: 'PG-FT-001' }, T)).status, 400, 'not a breeding group');
        const p = await ok(api('POST', `${R}/promotions`, { animal: calf.reg_id, to_group: 'PG-CD-001' }, T));
        assert.strictEqual(p.group_code, 'PG-CD-001');
      }
    },
    {
      name: 'utilization and summary: services, conception rate, offspring per sire',
      fn: async () => {
        const u = await ok(api('GET', `${R}/utilization`, undefined, T));
        const s1 = u.sires.find((x: any) => x.reg_id === ctx.s1.reg_id);
        assert.strictEqual(s1.services, 2); assert.strictEqual(s1.live_offspring, 1);
        const d1 = u.dams.find((x: any) => x.reg_id === ctx.d1.reg_id);
        assert.strictEqual(d1.services, 2); assert.strictEqual(d1.conceptions, 1); assert.strictEqual(d1.services_per_conception, 2);
        const s = await ok(api('GET', `${R}/summary`, undefined, T));
        assert.ok(s.matings_12m >= 4 && s.repeat_services_12m === 1 && s.births_12m === 1 && s.abortions_12m === 1 && s.live_born_12m === 1);
      }
    }
  ]
};
export default suite;
