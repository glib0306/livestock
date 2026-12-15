// Veterinary & disease (MES-06; SRS §8 VET-01..03; AT-07).
//   * health records: vaccination (single animal or group campaign), treatment, diagnosis,
//     mortality, observation, biosecurity and anti-epizootic measures
//   * diagnosis, treatment and mortality causes are approved by a veterinarian (the
//     'veterinary' specialty); a veterinarian's own entry counts as approved
//   * medicine withdrawal periods and open quarantines block sale and slaughter
//     (enforced in MES applyEvent)
//   * vital signs (manual or forwarded by CPS) feed a risk screen. The model below is a
//     transparent rule-based baseline, not a trained classifier: every output carries a
//     range, a data-quality score, the model version and its reasons; implausible or
//     insufficient inputs make it abstain and ask for manual review; and a veterinarian
//     must confirm or dismiss every alert. Trained models (CatBoost, TCN, …) belong to the
//     AI engine and would be registered under a new model_version.
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { SessionUser } from '../../server/src/core/auth';
import { hasSpecialty } from '../../server/src/core/auth';
import { now, today, httpErr, requireFields, isDate, paging } from '../../server/src/core/util';
import type { MesService } from './service';
import { VITAL_KINDS } from './service';

export const RECORD_TYPES = ['vaccination', 'treatment', 'diagnosis', 'mortality', 'observation', 'biosecurity', 'anti_epizootic'] as const;
export type RecordType = typeof RECORD_TYPES[number];
/** Records that are a veterinary decision (VET-03). */
export const NEEDS_VET: readonly string[] = ['treatment', 'diagnosis', 'mortality'];
const ANIMAL_TYPES: readonly string[] = ['treatment', 'diagnosis', 'mortality', 'observation'];
export const MODEL_VERSION = 'vet-baseline-v1';
const MODEL_NOTE = 'Rule-based logistic screen with fixed, documented weights (not trained). Preliminary triage only; a veterinarian decides.';

/** Normal rectal temperature ranges (°C), common veterinary reference values. */
export const NORMAL_TEMP: Record<string, [number, number]> = { Cattle: [38.0, 39.3], Sheep: [38.5, 40.0], Goat: [38.5, 40.0], Pig: [38.7, 39.8], Other: [37.5, 39.5] };
/** Logit weights of the baseline screen (documented, shown with every alert). */
export const WEIGHTS = { intercept: -3.2, fever_per_c: 2.5, hypothermia_per_c: 2.0, adg_deficit_per_kg: 3.0, intake_drop: 4.0, activity_drop: 2.5, rumination_drop: 3.0, recent_case: 0.5, young: 0.3 };
/** Share of the evidence each input carries; data quality = sum of available shares. */
const QUALITY = { temperature: 0.35, weight: 0.2, intake: 0.2, activity: 0.1, rumination: 0.05, history: 0.1 };
const ABSTAIN_QUALITY = 0.45;
const ALERT_RISK = 0.5;

const DAY = 86400000;
const round = (v: number, d = 3) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const addDays = (date: string, n: number) => new Date(Date.parse(date.slice(0, 10)) + n * DAY).toISOString().slice(0, 10);
const median = (xs: number[]) => { const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const slope = (pts: { t: number; v: number }[]) => {
  const n = pts.length; const mt = pts.reduce((s, p) => s + p.t, 0) / n; const mv = pts.reduce((s, p) => s + p.v, 0) / n;
  let sxy = 0; let sxx = 0; pts.forEach((p) => { sxy += (p.t - mt) * (p.v - mv); sxx += (p.t - mt) ** 2; });
  return sxx ? sxy / sxx : NaN;
};

export interface Reason { factor: string; text: string; logit: number }
export interface Assessment {
  animal_id: number; reg_id: string; model_version: string; model_note: string; as_of: string;
  risk: number; risk_low: number; risk_high: number; data_quality: number;
  decision: 'alert' | 'abstain' | 'no_alert' | 'no_data';
  reasons: Reason[]; missing: string[]; out_of_distribution: string[]; inputs: Row;
}

export function createHealthService({ db, audit, mes }: { db: DomainDb; audit: AuditFn; mes: MesService }) {
  async function animalRef(ref: unknown): Promise<Row> {
    if (ref === null || ref === undefined || ref === '') throw httpErr(400, 'animal is required');
    const a = /^\d+$/.test(String(ref)) && Number(ref) < 1e9
      ? await db.get('SELECT * FROM mes_animals WHERE id = ?', [Number(ref)])
      : await db.get('SELECT * FROM mes_animals WHERE reg_id = ?', [String(ref).trim()]);
    if (!a) throw httpErr(404, `Animal ${ref} not found`);
    if (a.is_pedigree_only) throw httpErr(400, 'Pedigree-only ancestors have no health records');
    return a;
  }
  const isVet = (u: SessionUser) => hasSpecialty(u, 'veterinary');
  async function nextCode(h: { get: DomainDb["get"] }, prefix: string, table: string): Promise<string> {
    const n = Number((await h.get(`SELECT COALESCE(MAX(id), 0) AS c FROM ${table}`))!.c) + 1;
    return `${prefix}-${today().replace(/-/g, '')}-${String(n).padStart(5, '0')}`;
  }

  // ------------------------------------------------------------------ records
  async function addRecord(b: Row, user: SessionUser) {
    requireFields(b, ['record_type', 'event_date']);
    const type = String(b.record_type);
    if (!(RECORD_TYPES as readonly string[]).includes(type)) throw httpErr(400, `record_type must be one of ${RECORD_TYPES.join(', ')}`);
    if (!isDate(b.event_date)) throw httpErr(400, 'event_date must be YYYY-MM-DD');
    if (b.event_date > today()) throw httpErr(400, 'event_date is in the future');
    const wdays = b.withdrawal_days == null || b.withdrawal_days === '' ? null : Number(b.withdrawal_days);
    if (wdays != null && !(Number.isInteger(wdays) && wdays >= 0 && wdays <= 730)) throw httpErr(400, 'withdrawal_days must be a whole number of days (0–730)');
    if ((type === 'treatment' || type === 'vaccination') && !b.medicine) throw httpErr(400, `A ${type} needs the medicine or vaccine name`);
    if (type === 'diagnosis' && !b.disease && !b.diagnosis) throw httpErr(400, 'A diagnosis needs a disease or a description');
    if (type === 'mortality' && !b.disease && !b.diagnosis) throw httpErr(400, 'A mortality record needs the (suspected) cause');
    if ((type === 'biosecurity' || type === 'anti_epizootic') && !b.diagnosis && !b.detail) throw httpErr(400, 'Describe the measure (diagnosis or detail)');
    const status = NEEDS_VET.includes(type) ? (isVet(user) ? 'approved' : 'pending') : 'recorded';
    const withdrawalUntil = wdays ? addDays(b.event_date, wdays) : null;
    const detail = b.detail == null ? null : typeof b.detail === 'string' ? JSON.stringify({ note: b.detail }) : JSON.stringify(b.detail);

    // Group vaccination campaign: one record per live animal in the group.
    if (type === 'vaccination' && !b.animal && b.group_code) {
      const animals = await db.all("SELECT id, reg_id, unit_code FROM mes_animals WHERE group_code = ? AND status = 'active' AND is_pedigree_only = 0 ORDER BY id", [b.group_code]);
      if (!animals.length) throw httpErr(400, `Group ${b.group_code} has no live animals`);
      const campaign = await nextCode(db, 'VAC', 'mes_health_records');
      await db.tx(async (h) => {

        for (const a of animals) {
          await h.run(`INSERT INTO mes_health_records (code, record_type, animal_id, group_code, unit_code, event_date, disease, medicine, dose, route, withdrawal_days, withdrawal_until, campaign, detail, status, recorded_by, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [await nextCode(h, 'HR', 'mes_health_records'), type, a.id, b.group_code, a.unit_code, b.event_date, b.disease || null, b.medicine, b.dose || null, b.route || null, wdays, withdrawalUntil, campaign, detail, status, user.username, now()]);
        }
      });
      await audit({ module: 'MES', action: 'health.vaccination_campaign', username: user.username, entity: 'group', entityId: b.group_code, detail: { campaign, animals: animals.length, vaccine: b.medicine } });
      return { campaign, animals: animals.length, records: await db.all('SELECT * FROM mes_health_records WHERE campaign = ? ORDER BY id', [campaign]) };
    }

    let animal: Row | null = null;
    if (b.animal) animal = await animalRef(b.animal);
    else if (ANIMAL_TYPES.includes(type) || type === 'vaccination') throw httpErr(400, type === 'vaccination' ? 'Give an animal or a group_code' : `A ${type} record needs an animal`);
    if (animal && animal.birth_date && b.event_date < animal.birth_date) throw httpErr(400, 'event_date is before the birth date');
    if (animal && type !== 'mortality' && animal.status !== 'active') throw httpErr(400, `${animal.reg_id} is ${animal.status}`);
    if (type === 'mortality' && animal && animal.status !== 'active' && animal.status !== 'dead') throw httpErr(400, `${animal.reg_id} is ${animal.status}`);

    const code = await nextCode(db, 'HR', 'mes_health_records');
    const id = (await db.run(`INSERT INTO mes_health_records (code, record_type, animal_id, group_code, unit_code, event_date, disease, diagnosis, medicine, dose, route, withdrawal_days, withdrawal_until, campaign, detail, status, recorded_by, approved_by, approved_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [code, type, animal ? animal.id : null, animal ? animal.group_code : b.group_code || null, animal ? animal.unit_code : b.unit_code || null, b.event_date,
      b.disease || null, b.diagnosis || null, b.medicine || null, b.dose || null, b.route || null, wdays, withdrawalUntil, null, detail, status, user.username,
      status === 'approved' ? user.username : null, status === 'approved' ? now() : null, now()])).lastId!;
    // A death is a fact: the animal leaves inventory now; the cause may still need approval.
    if (type === 'mortality' && animal && animal.status === 'active') {
      await mes.applyEvent(animal.id, { event_type: 'death', event_date: b.event_date, cause: b.disease || b.diagnosis }, user.username);
    }
    await audit({ module: 'MES', level: type === 'mortality' ? 'WARN' : 'INFO', action: `health.${type}`, username: user.username, entity: animal ? 'animal' : 'site', entityId: animal ? animal.reg_id : (b.unit_code || b.group_code || null),
      detail: { code, status, disease: b.disease, medicine: b.medicine, withdrawal_until: withdrawalUntil } });
    return getRecord(id);
  }

  async function getRecord(id: number) {
    const r = await db.get('SELECT h.*, a.reg_id FROM mes_health_records h LEFT JOIN mes_animals a ON a.id = h.animal_id WHERE h.id = ?', [id]);
    if (!r) throw httpErr(404, 'Health record not found');
    return Object.assign(r, { detail: r.detail ? JSON.parse(r.detail) : null });
  }

  async function listRecords(q: Row) {
    const where: string[] = []; const p: Param[] = [];
    if (q.type) { where.push('h.record_type = ?'); p.push(String(q.type)); }
    if (q.status) { where.push('h.status = ?'); p.push(String(q.status)); }
    if (q.animal) { const a = await animalRef(q.animal); where.push('h.animal_id = ?'); p.push(a.id); }
    if (q.campaign) { where.push('h.campaign = ?'); p.push(String(q.campaign)); }
    if (q.from) { where.push('h.event_date >= ?'); p.push(String(q.from)); }
    if (q.to) { where.push('h.event_date <= ?'); p.push(String(q.to)); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { size, page, offset } = paging(q);
    const total = Number((await db.get(`SELECT COUNT(*) AS c FROM mes_health_records h ${w}`, p))!.c);
    const rows = await db.all(`SELECT h.*, a.reg_id FROM mes_health_records h LEFT JOIN mes_animals a ON a.id = h.animal_id ${w} ORDER BY h.event_date DESC, h.id DESC LIMIT ${size} OFFSET ${offset}`, p);
    return { total, page, pageSize: size, rows: rows.map((r) => Object.assign(r, { detail: r.detail ? JSON.parse(r.detail) : null })) };
  }

  async function reviewRecord(id: number, decision: string, note: string | undefined, user: SessionUser) {
    if (!['approve', 'reject'].includes(decision)) throw httpErr(400, 'decision must be approve or reject');
    if (!isVet(user)) throw httpErr(403, 'Only a veterinarian (veterinary specialty) can approve diagnoses, treatments and causes of death');
    const r = await getRecord(id);
    if (r.status !== 'pending') throw httpErr(400, `Record is ${r.status}; only pending records are reviewed`);
    if (r.recorded_by === user.username) throw httpErr(403, 'A record must be reviewed by someone other than its author');
    if (decision === 'reject' && !note) throw httpErr(400, 'A reason is required to reject');
    await db.run('UPDATE mes_health_records SET status = ?, approved_by = ?, approved_at = ?, review_note = ? WHERE id = ?',
      [decision === 'approve' ? 'approved' : 'rejected', user.username, now(), note || null, id]);
    await audit({ module: 'MES', level: decision === 'approve' ? 'INFO' : 'WARN', action: `health.${decision}`, username: user.username, entity: 'health_record', entityId: r.code, detail: { note } });
    return getRecord(id);
  }

  // ------------------------------------------------------------------ quarantine
  async function startQuarantine(b: Row, user: SessionUser) {
    requireFields(b, ['animal', 'reason']);
    const start = b.start_date || today();
    if (!isDate(start) || start > today()) throw httpErr(400, 'start_date must be a date, not in the future');
    const a = await animalRef(b.animal);
    if (a.status !== 'active') throw httpErr(400, `${a.reg_id} is ${a.status}`);
    if (await db.get("SELECT id FROM mes_quarantines WHERE animal_id = ? AND status = 'open'", [a.id])) throw httpErr(409, `${a.reg_id} is already in quarantine`);
    const id = (await db.run('INSERT INTO mes_quarantines (animal_id, start_date, reason, location, status, started_by, created_at) VALUES (?,?,?,?,?,?,?)',
      [a.id, start, String(b.reason), b.location || null, 'open', user.username, now()])).lastId!;
    await audit({ module: 'MES', level: 'WARN', action: 'health.quarantine', username: user.username, entity: 'animal', entityId: a.reg_id, detail: { reason: b.reason, location: b.location } });
    return db.get('SELECT q.*, a.reg_id FROM mes_quarantines q JOIN mes_animals a ON a.id = q.animal_id WHERE q.id = ?', [id]);
  }
  async function releaseQuarantine(id: number, b: Row, user: SessionUser) {
    if (!isVet(user)) throw httpErr(403, 'Only a veterinarian can release an animal from quarantine');
    const q = await db.get('SELECT q.*, a.reg_id FROM mes_quarantines q JOIN mes_animals a ON a.id = q.animal_id WHERE q.id = ?', [id]);
    if (!q) throw httpErr(404, 'Quarantine not found');
    if (q.status !== 'open') throw httpErr(400, 'Quarantine is already closed');
    const end = b.end_date || today();
    if (!isDate(end) || end < q.start_date) throw httpErr(400, 'end_date must be on or after the start date');
    await db.run("UPDATE mes_quarantines SET status = 'released', end_date = ?, released_by = ?, release_note = ? WHERE id = ?", [end, user.username, b.note || null, id]);
    await audit({ module: 'MES', action: 'health.quarantine_release', username: user.username, entity: 'animal', entityId: q.reg_id, detail: { note: b.note } });
    return db.get('SELECT q.*, a.reg_id FROM mes_quarantines q JOIN mes_animals a ON a.id = q.animal_id WHERE q.id = ?', [id]);
  }
  async function listQuarantines(status?: string) {
    return status
      ? db.all('SELECT q.*, a.reg_id, a.group_code FROM mes_quarantines q JOIN mes_animals a ON a.id = q.animal_id WHERE q.status = ? ORDER BY q.start_date DESC', [status])
      : db.all('SELECT q.*, a.reg_id, a.group_code FROM mes_quarantines q JOIN mes_animals a ON a.id = q.animal_id ORDER BY q.status, q.start_date DESC LIMIT 500');
  }

  // ------------------------------------------------------------------ vital signs
  async function addVital(b: Row, user: string) {
    requireFields(b, ['animal', 'kind', 'value']);
    const spec = VITAL_KINDS[String(b.kind)];
    if (!spec) throw httpErr(400, `kind must be one of ${Object.keys(VITAL_KINDS).join(', ')}`);
    const v = Number(b.value);
    if (!isFinite(v) || v < spec.min || v > spec.max) throw httpErr(400, `${b.kind} must be between ${spec.min} and ${spec.max} ${spec.unit}`);
    const at = b.measured_at || now();
    if (isNaN(Date.parse(at))) throw httpErr(400, 'measured_at must be a date or date-time');
    const a = await animalRef(b.animal);
    const id = (await db.run('INSERT INTO mes_vital_signs (animal_id, kind, value, unit, measured_at, source, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [a.id, b.kind, v, spec.unit, at, 'manual', user, now()])).lastId;
    return db.get('SELECT * FROM mes_vital_signs WHERE id = ?', [id]);
  }

  // ------------------------------------------------------------------ risk screen
  async function assessAll(animals: Row[], asOf: string): Promise<Assessment[]> {
    if (!animals.length) return [];
    const t1 = Date.parse(asOf); const since = new Date(t1 - 30 * DAY).toISOString();
    const ids = animals.map((a) => a.id);
    const inList = ids.map(() => '?').join(',');
    const vitals = await db.all(`SELECT animal_id, kind, value, measured_at FROM mes_vital_signs WHERE animal_id IN (${inList}) AND measured_at >= ? AND measured_at <= ? ORDER BY measured_at`, (ids as Param[]).concat([since, asOf]));
    const weights = await db.all(`SELECT animal_id, weight_kg, measured_at FROM mes_weights WHERE animal_id IN (${inList}) AND measured_at >= ? AND measured_at <= ? ORDER BY measured_at`, (ids as Param[]).concat([since, asOf]));
    const cases = await db.all(`SELECT animal_id, COUNT(*) AS n FROM mes_health_records WHERE animal_id IN (${inList}) AND record_type IN ('treatment','diagnosis') AND status <> 'rejected' AND event_date >= ? GROUP BY animal_id`, (ids as Param[]).concat([since.slice(0, 10)]));
    const caseBy = new Map(cases.map((c): [number, number] => [c.animal_id, Number(c.n)]));
    const vBy = new Map<number, Row[]>(); vitals.forEach((v) => { if (!vBy.has(v.animal_id)) vBy.set(v.animal_id, []); vBy.get(v.animal_id)!.push(v); });
    const wBy = new Map<number, Row[]>(); weights.forEach((w) => { if (!wBy.has(w.animal_id)) wBy.set(w.animal_id, []); wBy.get(w.animal_id)!.push(w); });
    const adgOf = (ws: Row[] | undefined): number | null => {
      if (!ws || ws.length < 2) return null;
      const t0 = Date.parse(ws[0].measured_at); const span = (Date.parse(ws[ws.length - 1].measured_at) - t0) / DAY;
      if (span < 7) return null;
      const s = slope(ws.map((w) => ({ t: (Date.parse(w.measured_at) - t0) / DAY, v: Number(w.weight_kg) })));
      return isFinite(s) ? s : null;
    };
    // Expected ADG = median of the group's animals over the same window (≥ 3 animals).
    const groupAdg = new Map<string, number[]>();
    animals.forEach((a) => { const g = adgOf(wBy.get(a.id)); if (g != null) { if (!groupAdg.has(a.group_code)) groupAdg.set(a.group_code, []); groupAdg.get(a.group_code)!.push(g); } });

    return animals.map((a) => {
      const reasons: Reason[] = []; const missing: string[] = []; const ood: string[] = []; const inputs: Row = {};
      let z = WEIGHTS.intercept; let quality = QUALITY.history;
      const vs = vBy.get(a.id) || [];
      const ofKind = (k: string) => vs.filter((v) => v.kind === k);
      // Body temperature: latest reading in the last 48 h.
      const temps = ofKind('body_temperature').filter((v) => t1 - Date.parse(v.measured_at) <= 2 * DAY);
      const [lo, hi] = NORMAL_TEMP[a.species] || NORMAL_TEMP.Other;
      if (temps.length) {
        const t = Number(temps[temps.length - 1].value); inputs.body_temperature = t; inputs.normal_temperature = [lo, hi];
        if (t < 30 || t > 45) ood.push(`Body temperature ${t} °C is physiologically implausible: check the sensor or re-measure`);
        else {
          quality += QUALITY.temperature;
          if (t > hi) { const c = WEIGHTS.fever_per_c * (t - hi); z += c; reasons.push({ factor: 'fever', text: `Body temperature ${t} °C is ${round(t - hi, 1)} °C above the normal ${lo}–${hi} °C`, logit: round(c, 2) }); }
          if (t < lo) { const c = WEIGHTS.hypothermia_per_c * (lo - t); z += c; reasons.push({ factor: 'hypothermia', text: `Body temperature ${t} °C is ${round(lo - t, 1)} °C below normal`, logit: round(c, 2) }); }
        }
      } else missing.push('body temperature (last 48 h)');
      // Growth: ADG over 30 days against the group median.
      const adg = adgOf(wBy.get(a.id));
      if (adg != null) {
        quality += QUALITY.weight; inputs.adg_30d = round(adg, 3);
        const peers = groupAdg.get(a.group_code) || [];
        const expected = peers.length >= 3 ? median(peers) : 0; inputs.expected_adg = round(expected, 3);
        const deficit = Math.min(1.5, Math.max(0, expected - adg));
        if (deficit > 0.05) { const c = WEIGHTS.adg_deficit_per_kg * deficit; z += c; reasons.push({ factor: 'growth', text: `Gain ${round(adg, 2)} kg/d over 30 days vs ${round(expected, 2)} kg/d expected${peers.length >= 3 ? ' (group median)' : ''}`, logit: round(c, 2) }); }
      } else missing.push('weights spanning ≥ 7 days (last 30 days)');
      // Intake, activity, rumination: last 2 days against the 7 days before.
      const drop = (k: string, label: string, w: number, share: number) => {
        const xs = ofKind(k);
        const recent = xs.filter((v) => t1 - Date.parse(v.measured_at) <= 2 * DAY).map((v) => Number(v.value));
        const base = xs.filter((v) => { const d = t1 - Date.parse(v.measured_at); return d > 2 * DAY && d <= 9 * DAY; }).map((v) => Number(v.value));
        if (!recent.length || base.length < 3) { missing.push(`${label} (2 recent days and ≥ 3 earlier readings)`); return; }
        const mr = recent.reduce((s, x) => s + x, 0) / recent.length; const mb = base.reduce((s, x) => s + x, 0) / base.length;
        if (mb <= 0) { missing.push(`${label} baseline`); return; }
        quality += share; inputs[k] = { recent: round(mr, 2), baseline: round(mb, 2) };
        const f = Math.min(1, Math.max(0, 1 - mr / mb));
        if (f > 0.1) { const c = w * f; z += c; reasons.push({ factor: k, text: `${label} down ${Math.round(f * 100)} % (${round(mr, 1)} vs ${round(mb, 1)})`, logit: round(c, 2) }); }
      };
      drop('intake', 'Feed intake', WEIGHTS.intake_drop, QUALITY.intake);
      drop('activity', 'Activity', WEIGHTS.activity_drop, QUALITY.activity);
      drop('rumination', 'Rumination', WEIGHTS.rumination_drop, QUALITY.rumination);
      const nCases = Math.min(3, caseBy.get(a.id) || 0); inputs.recent_cases = nCases;
      if (nCases) { const c = WEIGHTS.recent_case * nCases; z += c; reasons.push({ factor: 'history', text: `${nCases} diagnosis/treatment record(s) in the last 30 days`, logit: round(c, 2) }); }
      if (a.birth_date && t1 - Date.parse(a.birth_date) < 90 * DAY) { z += WEIGHTS.young; reasons.push({ factor: 'age', text: 'Younger than 90 days', logit: WEIGHTS.young }); }

      quality = round(Math.min(1, quality), 2);
      const half = 0.4 + 3 * (1 - quality);
      const risk = sigmoid(z);
      // Age and case history alone are context, not new evidence of illness.
      const signal = reasons.some((r) => r.factor !== 'age' && r.factor !== 'history' && r.logit >= 0.5);
      let decision: Assessment['decision'];
      if (ood.length) decision = 'abstain';
      else if (quality < ABSTAIN_QUALITY) decision = signal ? 'abstain' : quality <= QUALITY.history ? 'no_data' : 'no_alert';
      else decision = risk >= ALERT_RISK ? 'alert' : 'no_alert';
      reasons.sort((x, y) => y.logit - x.logit);
      return {
        animal_id: a.id, reg_id: a.reg_id, model_version: MODEL_VERSION, model_note: MODEL_NOTE, as_of: asOf,
        risk: round(risk), risk_low: round(sigmoid(z - half)), risk_high: round(sigmoid(z + half)), data_quality: quality,
        decision, reasons, missing, out_of_distribution: ood, inputs
      };
    });
  }

  async function assess(ref: unknown, asOf?: string) {
    const a = await animalRef(ref);
    return (await assessAll([a], asOf || now()))[0];
  }

  /** Screens live animals; stores alerts and abstentions (each supersedes the animal's open one). */
  async function scan(b: Row, user: string) {
    const asOf = b.as_of ? String(b.as_of) : now();
    if (isNaN(Date.parse(asOf))) throw httpErr(400, 'as_of must be a date-time');
    const where = ["status = 'active'", 'is_pedigree_only = 0']; const p: Param[] = [];
    if (b.group_code) { where.push('group_code = ?'); p.push(String(b.group_code)); }
    if (b.unit_code) { where.push('unit_code = ?'); p.push(String(b.unit_code)); }
    const animals = await db.all(`SELECT id, reg_id, species, group_code, birth_date FROM mes_animals WHERE ${where.join(' AND ')}`, p);
    const res = await assessAll(animals, asOf);
    const out = { scanned: res.length, alerts: 0, abstained: 0, no_alert: 0, no_data: 0, model_version: MODEL_VERSION, as_of: asOf };
    await db.tx(async (h) => {
      for (const r of res) {
        if (r.decision === 'no_alert') { out.no_alert++; continue; }
        if (r.decision === 'no_data') { out.no_data++; continue; }
        if (r.decision === 'alert') out.alerts++; else out.abstained++;
        await h.run("UPDATE mes_health_alerts SET status = 'superseded' WHERE animal_id = ? AND status = 'open'", [r.animal_id]);
        await h.run(`INSERT INTO mes_health_alerts (animal_id, model_version, generated_at, risk, risk_low, risk_high, data_quality, decision, status, reasons, inputs)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [r.animal_id, r.model_version, asOf, r.risk, r.risk_low, r.risk_high, r.data_quality, r.decision, 'open',
          JSON.stringify({ reasons: r.reasons, out_of_distribution: r.out_of_distribution }), JSON.stringify({ inputs: r.inputs, missing: r.missing })]);
      }
    });
    await audit({ module: 'MES', action: 'health.scan', username: user, detail: out });
    return out;
  }

  const parseAlert = (r: Row) => {
    const rs = JSON.parse(r.reasons); const ins = JSON.parse(r.inputs);
    return Object.assign({}, r, { reasons: rs.reasons, out_of_distribution: rs.out_of_distribution, inputs: ins.inputs, missing: ins.missing, model_note: r.model_version === MODEL_VERSION ? MODEL_NOTE : null });
  };
  async function listAlerts(status?: string) {
    const rows = status
      ? await db.all('SELECT h.*, a.reg_id, a.group_code FROM mes_health_alerts h JOIN mes_animals a ON a.id = h.animal_id WHERE h.status = ? ORDER BY h.risk DESC, h.id DESC LIMIT 500', [status])
      : await db.all('SELECT h.*, a.reg_id, a.group_code FROM mes_health_alerts h JOIN mes_animals a ON a.id = h.animal_id ORDER BY h.id DESC LIMIT 500');
    return rows.map(parseAlert);
  }
  async function getAlert(id: number) {
    const r = await db.get('SELECT h.*, a.reg_id, a.group_code FROM mes_health_alerts h JOIN mes_animals a ON a.id = h.animal_id WHERE h.id = ?', [id]);
    if (!r) throw httpErr(404, 'Alert not found');
    return parseAlert(r);
  }

  /** AT-07: a veterinarian confirms (optionally recording a diagnosis) or dismisses each alert. */
  async function reviewAlert(id: number, b: Row, user: SessionUser) {
    if (!isVet(user)) throw httpErr(403, 'Only a veterinarian (veterinary specialty) can act on health alerts');
    const al = await getAlert(id);
    if (al.status !== 'open') throw httpErr(400, `Alert is ${al.status}`);
    if (!['confirm', 'dismiss'].includes(b.decision)) throw httpErr(400, 'decision must be confirm or dismiss');
    if (b.decision === 'dismiss' && !b.note) throw httpErr(400, 'A reason is required to dismiss');
    let recordId: number | null = null;
    if (b.decision === 'confirm' && (b.disease || b.diagnosis)) {
      const rec = await addRecord({ record_type: 'diagnosis', animal: al.animal_id, event_date: today(), disease: b.disease, diagnosis: b.diagnosis, detail: { from_alert: id, model_version: al.model_version, risk: al.risk } }, user) as Row;
      recordId = rec.id;
    }
    await db.run('UPDATE mes_health_alerts SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ?, health_record_id = ? WHERE id = ?',
      [b.decision === 'confirm' ? 'confirmed' : 'dismissed', user.username, now(), b.note || null, recordId, id]);
    await audit({ module: 'MES', level: 'INFO', action: `health.alert_${b.decision}`, username: user.username, entity: 'animal', entityId: al.reg_id, detail: { alert: id, risk: al.risk, decision: al.decision, note: b.note } });
    return getAlert(id);
  }

  // ------------------------------------------------------------------ overview
  async function withdrawalOf(animalId: number) {
    return db.get('SELECT medicine, withdrawal_until, code FROM mes_health_records WHERE animal_id = ? AND withdrawal_until IS NOT NULL AND withdrawal_until > ? ORDER BY withdrawal_until DESC LIMIT 1', [animalId, today()]);
  }
  async function animalHealth(ref: unknown) {
    const a = await animalRef(ref);
    const since = new Date(Date.now() - 60 * DAY).toISOString();
    return {
      animal: { id: a.id, reg_id: a.reg_id, species: a.species, sex: a.sex, status: a.status, group_code: a.group_code, birth_date: a.birth_date },
      withdrawal: await withdrawalOf(a.id),
      quarantine: await db.get("SELECT * FROM mes_quarantines WHERE animal_id = ? AND status = 'open'", [a.id]),
      records: (await db.all('SELECT * FROM mes_health_records WHERE animal_id = ? ORDER BY event_date DESC, id DESC', [a.id])).map((r) => Object.assign(r, { detail: r.detail ? JSON.parse(r.detail) : null })),
      vitals: await db.all('SELECT kind, value, unit, measured_at, source FROM mes_vital_signs WHERE animal_id = ? AND measured_at >= ? ORDER BY measured_at', [a.id, since]),
      alerts: (await db.all('SELECT * FROM mes_health_alerts WHERE animal_id = ? ORDER BY id DESC LIMIT 20', [a.id])).map(parseAlert),
      assessment: a.status === 'active' ? (await assessAll([a], now()))[0] : null
    };
  }

  async function summary() {
    const c = async (sql: string, p: Param[] = []) => Number((await db.get(sql, p))!.c);
    const since = addDays(today(), -30);
    return {
      pending_approval: await c("SELECT COUNT(*) AS c FROM mes_health_records WHERE status = 'pending'"),
      open_alerts: await c("SELECT COUNT(*) AS c FROM mes_health_alerts WHERE status = 'open' AND decision = 'alert'"),
      open_abstentions: await c("SELECT COUNT(*) AS c FROM mes_health_alerts WHERE status = 'open' AND decision = 'abstain'"),
      open_quarantines: await c("SELECT COUNT(*) AS c FROM mes_quarantines WHERE status = 'open'"),
      in_withdrawal: await c('SELECT COUNT(DISTINCT h.animal_id) AS c FROM mes_health_records h JOIN mes_animals a ON a.id = h.animal_id WHERE a.status = \'active\' AND h.withdrawal_until > ?', [today()]),
      deaths_30d: await c("SELECT COUNT(*) AS c FROM mes_health_records WHERE record_type = 'mortality' AND event_date >= ?", [since]),
      by_type_30d: await db.all('SELECT record_type, COUNT(*) AS n FROM mes_health_records WHERE event_date >= ? GROUP BY record_type ORDER BY record_type', [since]),
      monthly: await db.all("SELECT substr(event_date, 1, 7) AS month, record_type, COUNT(*) AS n FROM mes_health_records WHERE event_date >= ? GROUP BY substr(event_date, 1, 7), record_type ORDER BY month", [addDays(today(), -365)]),
      campaigns: await db.all("SELECT campaign, medicine, group_code, MIN(event_date) AS event_date, COUNT(*) AS animals FROM mes_health_records WHERE campaign IS NOT NULL GROUP BY campaign, medicine, group_code ORDER BY event_date DESC LIMIT 20")
    };
  }

  const meta = () => ({ record_types: RECORD_TYPES, needs_vet: NEEDS_VET, vital_kinds: VITAL_KINDS, normal_temperature: NORMAL_TEMP, model: { version: MODEL_VERSION, note: MODEL_NOTE, weights: WEIGHTS, quality_shares: QUALITY, abstain_below_quality: ABSTAIN_QUALITY, alert_at_risk: ALERT_RISK } });

  return { meta, summary, addRecord, getRecord, listRecords, reviewRecord, startQuarantine, releaseQuarantine, listQuarantines, addVital, assess, scan, listAlerts, getAlert, reviewAlert, animalHealth };
}
export type HealthService = ReturnType<typeof createHealthService>;
