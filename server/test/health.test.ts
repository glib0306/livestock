// Veterinary & disease records, vital signs from CPS, and the health risk screen.
// Acceptance: AT-07 (health outputs show uncertainty and require approval), MES-06, VET-02/03.
import assert from 'assert';
import { startServer, STRONG, TestServer, Api, ApiResult } from './helpers';
import type { Suite } from './run';

/* eslint-disable @typescript-eslint/no-explicit-any */
let S: TestServer; let api: Api; let T: string; let VET: string; let TECH: string; let GROUP: string;
const UNIT = '400000001';
const H = '/api/mes/health';
async function ok(p: Promise<ApiResult>, expect?: number): Promise<any> {
  const r = await p;
  assert.strictEqual(r.status, expect || 200, `HTTP ${r.status}: ${r.text}`);
  return r.body;
}
let n = 0;
async function reg(body: Record<string, unknown> = {}): Promise<any> {
  return (await ok(api('POST', '/api/mes/animals', Object.assign({ unit_code: UNIT, species: 'Cattle', breed: 'Angus', sex: 'F', birth_date: '2023-01-01', group_code: GROUP, individual_no: `H-${++n}` }, body), T), 201)).animal;
}
async function userToken(username: string, specialties: string[]): Promise<string> {
  await ok(api('POST', '/api/system/users', { username, role: 'Operator', password: STRONG, specialties }, T), 201);
  const first = (await api('POST', '/api/auth/login', { username, password: STRONG })).body.token;
  await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'H3alth!Passw0rd' }, first));
  return (await api('POST', '/api/auth/login', { username, password: 'H3alth!Passw0rd' })).body.token;
}
const ago = (days: number, hours = 0) => new Date(Date.now() - days * 86400000 - hours * 3600000).toISOString();
const dayAgo = (days: number) => ago(days).slice(0, 10);

const suite: Suite = {
  async before() {
    S = await startServer('health'); api = S.api; T = S.token;
    await ok(api('POST', '/api/mes/units', { unit_code: UNIT, name: 'Health unit' }, T), 201);
    GROUP = (await ok(api('POST', '/api/mes/groups', { name: 'Health pen', group_type: 'Fattening' }, T), 201)).code;
    VET = await userToken('vet1', ['veterinary']);
    TECH = await userToken('tech1', []);
  },
  async after() { await S.close(); },
  tests: [
    {
      name: 'VET-02 CPS forwards tagged body temperature, activity and intake to MES; ambient readings stay in CPS',
      fn: async () => {
        const a = await reg({ rfid: 'RF-H-1' });
        await ok(api('POST', '/api/cps/devices', { device_code: 'D-MED', name: 'Bolus', category: 'Medical', protocol: 'Bluetooth' }, T), 201);
        await ok(api('POST', '/api/cps/devices', { device_code: 'D-ENV', name: 'Barn sensor', category: 'Environment', protocol: 'MQTT' }, T), 201);
        const post = (b: any) => ok(api('POST', '/api/cps/acquisition', Object.assign({ device_code: 'D-MED', captured_at: ago(0, 1) }, b), T), 201);
        await post({ event_uid: 'v1', data_type: 'temperature', value: 39.1, animal_rfid: 'RF-H-1' });
        await post({ event_uid: 'v2', data_type: 'activity', value: 5400, animal_rfid: 'RF-H-1' });
        await post({ event_uid: 'v3', data_type: 'feed_amount', value: 9.5, animal_rfid: 'RF-H-1' });
        await post({ event_uid: 'v4', data_type: 'temperature', value: 61, animal_rfid: 'RF-H-1' }); // valid for CPS, not a body temperature
        const env = await post({ event_uid: 'v5', device_code: 'D-ENV', data_type: 'temperature', value: 21.5 });
        assert.strictEqual(env.event.forward_state, 'n/a', 'ambient temperature is not an animal reading');
        const f = await ok(api('POST', '/api/cps/forward', {}, T));
        assert.strictEqual(f.recorded, 3); assert.strictEqual(f.review, 1);
        const review = await ok(api('GET', '/api/cps/events?forward=review', undefined, T));
        assert.ok(/rejected by MES: body_temperature 61/.test(review.rows[0].forward_error));
        await ok(api('POST', '/api/cps/forward', {}, T));
        const h = await ok(api('GET', `${H}/animals/${a.reg_id}`, undefined, T));
        assert.deepStrictEqual(h.vitals.map((v: any) => v.kind).sort(), ['activity', 'body_temperature', 'intake']);
        assert.ok(h.vitals.every((v: any) => v.source === 'cps'));
      }
    },
    {
      name: 'MES-06/VET-03 diagnoses and treatments need a veterinarian other than the author; campaigns and mortality',
      fn: async () => {
        const a = await reg(); const b = await reg();
        assert.strictEqual((await api('POST', `${H}/records`, { record_type: 'treatment', animal: a.reg_id, event_date: dayAgo(1) }, TECH)).status, 400, 'medicine required');
        assert.strictEqual((await api('POST', `${H}/records`, { record_type: 'treatment', animal: a.reg_id, event_date: dayAgo(-2), medicine: 'X' }, TECH)).status, 400, 'future date');
        const tr = await ok(api('POST', `${H}/records`, { record_type: 'treatment', animal: a.reg_id, event_date: dayAgo(1), disease: 'BRD', medicine: 'Oxytetracycline', dose: '20 mg/kg', route: 'IM', withdrawal_days: 28 }, TECH), 201);
        assert.strictEqual(tr.status, 'pending');
        assert.strictEqual(tr.withdrawal_until, new Date(Date.parse(dayAgo(1)) + 28 * 86400000).toISOString().slice(0, 10));
        assert.strictEqual((await api('POST', `${H}/records/${tr.id}/review`, { decision: 'approve' }, TECH)).status, 403, 'not a vet');
        assert.strictEqual((await api('POST', `${H}/records/${tr.id}/review`, { decision: 'reject' }, VET)).status, 400, 'reason required');
        const ap = await ok(api('POST', `${H}/records/${tr.id}/review`, { decision: 'approve', note: 'Agreed' }, VET));
        assert.strictEqual(ap.status, 'approved'); assert.strictEqual(ap.approved_by, 'vet1');
        // A veterinarian's own diagnosis counts as approved; nobody reviews their own pending record.
        const dx = await ok(api('POST', `${H}/records`, { record_type: 'diagnosis', animal: b.reg_id, event_date: dayAgo(0), disease: 'Pinkeye' }, VET), 201);
        assert.strictEqual(dx.status, 'approved');
        const own = await ok(api('POST', `${H}/records`, { record_type: 'diagnosis', animal: b.reg_id, event_date: dayAgo(0), disease: 'Lameness' }, TECH), 201);
        assert.strictEqual((await api('POST', `${H}/records/${own.id}/review`, { decision: 'approve' }, TECH)).status, 403);
        // Group vaccination campaign: one record per live animal, no approval needed.
        const camp = await ok(api('POST', `${H}/records`, { record_type: 'vaccination', group_code: GROUP, event_date: dayAgo(0), medicine: 'FMD vaccine', dose: '2 ml' }, TECH), 201);
        assert.ok(camp.campaign && camp.animals >= 3);
        assert.ok(camp.records.every((r: any) => r.status === 'recorded' && r.campaign === camp.campaign));
        // Site-level biosecurity measure.
        await ok(api('POST', `${H}/records`, { record_type: 'biosecurity', unit_code: UNIT, event_date: dayAgo(0), diagnosis: 'Footbath and visitor log at the gate' }, TECH), 201);
        // Mortality: the animal leaves inventory at once; the cause awaits a vet.
        const c = await reg();
        const m = await ok(api('POST', `${H}/records`, { record_type: 'mortality', animal: c.reg_id, event_date: dayAgo(0), disease: 'Suspected bloat' }, TECH), 201);
        assert.strictEqual(m.status, 'pending');
        assert.strictEqual((await ok(api('GET', `/api/mes/animals/${c.id}`, undefined, T))).animal.status, 'dead');
        assert.strictEqual((await api('POST', `${H}/records`, { record_type: 'treatment', animal: c.reg_id, event_date: dayAgo(0), medicine: 'X' }, VET)).status, 400, 'no treatment of a dead animal');
        const pend = await ok(api('GET', `${H}/records?status=pending`, undefined, T));
        assert.strictEqual(pend.total, 2);
      }
    },
    {
      name: 'medicine withdrawal and open quarantine block sale and slaughter; only a vet releases quarantine',
      fn: async () => {
        const a = await reg(); const old = await reg(); const q = await reg();
        await ok(api('POST', `${H}/records`, { record_type: 'treatment', animal: a.reg_id, event_date: dayAgo(2), medicine: 'Penicillin', withdrawal_days: 14 }, VET), 201);
        const sale = await api('POST', `/api/mes/animals/${a.id}/events`, { event_type: 'sale', buyer: 'B' }, T);
        assert.strictEqual(sale.status, 400); assert.ok(/withdrawal period for Penicillin/.test(sale.body.error));
        assert.strictEqual((await api('POST', `/api/mes/animals/${a.id}/events`, { event_type: 'slaughter' }, T)).status, 400);
        // A rejected treatment still counts: the medicine was given.
        const rej = await ok(api('POST', `${H}/records`, { record_type: 'treatment', animal: old.reg_id, event_date: dayAgo(40), medicine: 'Oxy', withdrawal_days: 28 }, TECH), 201);
        await ok(api('POST', `${H}/records/${rej.id}/review`, { decision: 'reject', note: 'Wrong drug choice' }, VET));
        await ok(api('POST', `/api/mes/animals/${old.id}/events`, { event_type: 'sale', buyer: 'B' }, T)); // 40 days ago + 28: expired
        const qt = await ok(api('POST', `${H}/quarantines`, { animal: q.reg_id, reason: 'Purchased animal, 21-day isolation', location: 'Isolation pen' }, TECH), 201);
        assert.strictEqual((await api('POST', `${H}/quarantines`, { animal: q.reg_id, reason: 'again' }, TECH)).status, 409);
        assert.ok(/quarantine/.test((await api('POST', `/api/mes/animals/${q.id}/events`, { event_type: 'sale', buyer: 'B' }, T)).body.error));
        assert.strictEqual((await api('POST', `${H}/quarantines/${qt.id}/release`, {}, TECH)).status, 403);
        await ok(api('POST', `${H}/quarantines/${qt.id}/release`, { note: 'Tests negative' }, VET));
        await ok(api('POST', `/api/mes/animals/${q.id}/events`, { event_type: 'sale', buyer: 'B' }, T));
        const s = await ok(api('GET', `${H}/summary`, undefined, T));
        assert.ok(s.in_withdrawal >= 2 && s.open_quarantines === 0);
      }
    },
    {
      name: 'AT-07 risk screen shows range, data quality, model version and reasons; abstains on bad or thin data; a vet decides',
      fn: async () => {
        GROUP = (await ok(api('POST', '/api/mes/groups', { name: 'Screen pen', group_type: 'Fattening' }, T), 201)).code;
        const sick = await reg(); const well = await reg(); const bad = await reg(); const thin = await reg(); const none = await reg();
        const vital = (a: any, kind: string, value: number, at: string) => ok(api('POST', `${H}/vitals`, { animal: a.reg_id, kind, value, measured_at: at }, TECH), 201);
        for (const a of [sick, well, thin]) for (let d = 3; d <= 8; d++) await vital(a, 'intake', 10, ago(d));
        await vital(sick, 'intake', 6, ago(0, 6)); await vital(sick, 'body_temperature', 40.5, ago(0, 2));
        await vital(well, 'intake', 10.2, ago(0, 6)); await vital(well, 'body_temperature', 38.6, ago(0, 2));
        await vital(thin, 'intake', 5, ago(0, 6)); // no temperature: too little evidence to call
        await vital(bad, 'body_temperature', 47, ago(0, 1)); // implausible
        assert.strictEqual((await api('POST', `${H}/vitals`, { animal: bad.reg_id, kind: 'body_temperature', value: 80 }, TECH)).status, 400);

        const s = await ok(api('GET', `${H}/assess/${sick.reg_id}`, undefined, T));
        assert.strictEqual(s.decision, 'alert');
        assert.strictEqual(s.model_version, 'vet-baseline-v1');
        assert.ok(s.risk_low < s.risk && s.risk < s.risk_high, 'risk carries a range');
        assert.strictEqual(s.data_quality, 0.65);
        assert.deepStrictEqual(s.reasons.map((r: any) => r.factor), ['fever', 'intake'], JSON.stringify(s));
        assert.ok(s.missing.some((m: string) => /weights/.test(m)));
        assert.strictEqual((await ok(api('GET', `${H}/assess/${well.reg_id}`, undefined, T))).decision, 'no_alert');
        const b = await ok(api('GET', `${H}/assess/${bad.reg_id}`, undefined, T));
        assert.strictEqual(b.decision, 'abstain'); assert.ok(/implausible/.test(b.out_of_distribution[0]));
        const t = await ok(api('GET', `${H}/assess/${thin.reg_id}`, undefined, T));
        assert.strictEqual(t.decision, 'abstain'); assert.ok(t.data_quality < 0.45);
        assert.strictEqual((await ok(api('GET', `${H}/assess/${none.reg_id}`, undefined, T))).decision, 'no_data');

        const scan = await ok(api('POST', `${H}/scan`, { group_code: GROUP }, TECH));
        assert.deepStrictEqual([scan.scanned, scan.alerts, scan.abstained, scan.no_alert, scan.no_data], [5, 1, 2, 1, 1], JSON.stringify(scan));
        await ok(api('POST', `${H}/scan`, { group_code: GROUP }, TECH));
        const open = await ok(api('GET', `${H}/alerts?status=open`, undefined, T));
        assert.strictEqual(open.filter((x: any) => [sick.id, bad.id, thin.id].includes(x.animal_id)).length, 3, 're-scan supersedes, never duplicates');
        const al = open.find((x: any) => x.animal_id === sick.id);
        assert.ok(al.reasons.length && al.model_note && al.inputs.body_temperature === 40.5);
        // Nothing is acted on without a veterinarian.
        assert.strictEqual((await api('POST', `${H}/alerts/${al.id}/review`, { decision: 'confirm' }, TECH)).status, 403);
        const ab = open.find((x: any) => x.animal_id === bad.id);
        assert.strictEqual((await api('POST', `${H}/alerts/${ab.id}/review`, { decision: 'dismiss' }, VET)).status, 400, 'reason required');
        await ok(api('POST', `${H}/alerts/${ab.id}/review`, { decision: 'dismiss', note: 'Bolus faulty, replaced' }, VET));
        const cf = await ok(api('POST', `${H}/alerts/${al.id}/review`, { decision: 'confirm', disease: 'BRD', diagnosis: 'Fever, off feed' }, VET));
        assert.strictEqual(cf.status, 'confirmed');
        const rec = await ok(api('GET', `${H}/records/${cf.health_record_id}`, undefined, T));
        assert.strictEqual(rec.status, 'approved'); assert.strictEqual(rec.detail.from_alert, al.id);
        assert.strictEqual((await api('POST', `${H}/alerts/${al.id}/review`, { decision: 'dismiss', note: 'x' }, VET)).status, 400, 'already reviewed');
      }
    },
    {
      name: 'health permissions: viewers can read but not record',
      fn: async () => {
        await ok(api('POST', '/api/system/users', { username: 'viewh', role: 'Viewer', password: STRONG }, T), 201);
        const f = (await api('POST', '/api/auth/login', { username: 'viewh', password: STRONG })).body.token;
        await ok(api('POST', '/api/auth/change-password', { current_password: STRONG, new_password: 'V1ewer!Passw0rd' }, f));
        const v = (await api('POST', '/api/auth/login', { username: 'viewh', password: 'V1ewer!Passw0rd' })).body.token;
        await ok(api('GET', `${H}/summary`, undefined, v));
        assert.strictEqual((await api('POST', `${H}/scan`, {}, v)).status, 403);
        assert.strictEqual((await api('POST', `${H}/records`, { record_type: 'observation' }, v)).status, 403);
      }
    }
  ]
};
export default suite;
