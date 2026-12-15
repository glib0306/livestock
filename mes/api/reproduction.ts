// Reproduction records (MES-03): mating and repeat mating, pregnancy checks, births and
// litters, weaning, candidate promotion, sire/dam utilization and frozen semen use.
//   * AI services draw one dose from the named semen batch (refused when it is empty)
//   * a mating may cite an approved mating plan; it must then match the plan's main or
//     auxiliary sire for that dam (BRD-03)
//   * live offspring are registered through the normal MES registration (IDs, pedigree,
//     inbreeding, duplicate checks); birth weights become phenotypes for evaluation
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import { now, today, httpErr, requireFields, isDate } from '../../server/src/core/util';
import type { MesService, RegisterInput } from './service';
import type { GeneticsService } from './genetics';
import { PedigreeCalc, PedNode } from './pedigree-core';

/** Typical gestation length in days (used for expected due dates and plausibility checks). */
export const GESTATION: Record<string, number> = { Cattle: 283, Sheep: 147, Goat: 150, Pig: 114 };
/** Default birth weight (kg) when none is recorded, for the 200-day weaning adjustment (cattle). */
const DEFAULT_BW: Record<string, number> = { Cattle: 35, Sheep: 4.5, Goat: 3.5, Pig: 1.4 };
const DAY = 86400000;
const days = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / DAY);
const addDays = (d: string, n: number) => new Date(Date.parse(d.slice(0, 10)) + n * DAY).toISOString().slice(0, 10);
const round = (v: number, d = 2) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };

export function createReproductionService({ db, audit, mes, genetics }: { db: DomainDb; audit: AuditFn; mes: MesService; genetics: GeneticsService }) {
  async function animalRef(ref: unknown, role = 'animal'): Promise<Row> {
    if (ref === null || ref === undefined || ref === '') throw httpErr(400, `${role} is required`);
    const a = /^\d+$/.test(String(ref)) && Number(ref) < 1e9
      ? await db.get('SELECT a.*, g.group_type FROM mes_animals a LEFT JOIN mes_groups g ON g.code = a.group_code WHERE a.id = ?', [Number(ref)])
      : await db.get('SELECT a.*, g.group_type FROM mes_animals a LEFT JOIN mes_groups g ON g.code = a.group_code WHERE a.reg_id = ?', [String(ref).trim()]);
    if (!a) throw httpErr(404, `${role} ${ref} not found`);
    return a;
  }
  const dateIn = (v: unknown, field: string): string => {
    const d = v ? String(v) : today();
    if (!isDate(d)) throw httpErr(400, `${field} must be YYYY-MM-DD`);
    if (d > today()) throw httpErr(400, `${field} is in the future`);
    return d;
  };

  // ------------------------------------------------------------------ matings
  async function addMating(b: Row, user: string) {
    requireFields(b, ['dam', 'sire']);
    const date = dateIn(b.mating_date, 'mating_date');
    const method = b.method || 'natural';
    if (!['natural', 'ai'].includes(method)) throw httpErr(400, 'method must be natural or ai');
    const dam = await animalRef(b.dam, 'Dam'); const sire = await animalRef(b.sire, 'Sire');
    if (dam.sex !== 'F') throw httpErr(400, `${dam.reg_id} is not female`);
    if (sire.sex !== 'M') throw httpErr(400, `${sire.reg_id} is not male`);
    if (dam.species !== sire.species) throw httpErr(400, `Species differ: ${dam.species} dam, ${sire.species} sire`);
    if (dam.status !== 'active' || dam.is_pedigree_only) throw httpErr(400, `Dam ${dam.reg_id} is not a live animal (${dam.status})`);
    if (dam.birth_date && date <= dam.birth_date) throw httpErr(400, 'mating_date is not after the dam\'s birth date');
    if (method === 'natural' && (sire.status !== 'active' || sire.is_pedigree_only)) throw httpErr(400, `Sire ${sire.reg_id} is ${sire.status}; use AI with stored semen`);
    if (await db.get("SELECT id FROM mes_matings WHERE dam_id = ? AND status = 'pregnant'", [dam.id])) throw httpErr(409, `${dam.reg_id} is recorded as pregnant; record the birth or a negative check first`);
    const warnings: string[] = [];

    // Approved plan: the pair must be one the plan allows.
    let scenarioId: number | null = null;
    if (b.scenario_id) {
      const sc = await db.get('SELECT id, code, status FROM mes_mating_scenarios WHERE id = ?', [Number(b.scenario_id)]);
      if (!sc) throw httpErr(400, 'Mating plan not found');
      if (sc.status !== 'approved') throw httpErr(400, `Mating plan ${sc.code} is ${sc.status}, not approved`);
      const asg = await db.all('SELECT sire_id, role FROM mes_mating_assignments WHERE scenario_id = ? AND dam_id = ?', [sc.id, dam.id]);
      if (!asg.length) throw httpErr(400, `${dam.reg_id} is not in plan ${sc.code}`);
      if (!asg.some((x) => x.sire_id === sire.id)) throw httpErr(400, `Plan ${sc.code} assigns ${dam.reg_id} to another sire`);
      if (asg.find((x) => x.sire_id === sire.id)!.role === 'auxiliary') warnings.push('Auxiliary sire used');
      scenarioId = sc.id;
    } else if (dam.group_type !== 'Seed Female') warnings.push(`${dam.reg_id} is not in a Seed Female group`);

    // Offspring inbreeding (the plan enforces the limit; a recorded mating already happened).
    const ped = new PedigreeCalc((await db.all("SELECT id, sire_id, dam_id FROM mes_animals WHERE status <> 'merged'")).map((r): PedNode => ({ id: r.id, sire_id: r.sire_id || null, dam_id: r.dam_id || null })));
    const f = ped.kinship(sire.id, dam.id);
    if (f >= 0.0625) warnings.push(`Expected offspring inbreeding ${round(f * 100, 2)} % (≥ 6.25 %)`);

    // Repeat service: the previous service of this cycle was not (yet) confirmed pregnant.
    const prev = await db.get("SELECT service_no, mating_date FROM mes_matings WHERE dam_id = ? AND status IN ('open','not_pregnant') AND mating_date <= ? ORDER BY mating_date DESC, id DESC LIMIT 1", [dam.id, date]);
    const lastBirth = await db.get('SELECT MAX(birth_date) AS d FROM mes_births WHERE dam_id = ?', [dam.id]);
    const sameCycle = prev && days(prev.mating_date, date) <= 120 && (!lastBirth || !lastBirth.d || lastBirth.d < prev.mating_date);
    const serviceNo = sameCycle ? Number(prev.service_no) + 1 : 1;

    const gest = GESTATION[dam.species];
    const id = await db.tx(async (h) => {
      let stockId: number | null = null;
      if (method === 'ai') {
        const st = b.semen_batch
          ? await h.get('SELECT * FROM mes_semen_stock WHERE sire_id = ? AND batch = ?', [sire.id, String(b.semen_batch)])
          : await h.get('SELECT * FROM mes_semen_stock WHERE sire_id = ? AND doses > 0 ORDER BY collected_at, id LIMIT 1', [sire.id]);
        if (!st) throw httpErr(400, `No semen batch ${b.semen_batch || ''} in stock for ${sire.reg_id}`.replace('  ', ' '));
        if (Number(st.doses) < 1) throw httpErr(400, `Semen batch ${st.batch} of ${sire.reg_id} is empty`);
        await h.run('UPDATE mes_semen_stock SET doses = doses - 1 WHERE id = ?', [st.id]);
        stockId = st.id;
      }
      // A new service of the same cycle means the earlier open service did not take.
      if (sameCycle) await h.run("UPDATE mes_matings SET status = 'not_pregnant' WHERE dam_id = ? AND status = 'open' AND mating_date <= ?", [dam.id, date]);
      const n = Number((await h.get('SELECT COALESCE(MAX(id), 0) AS c FROM mes_matings'))!.c) + 1;
      return (await h.run(`INSERT INTO mes_matings (code, dam_id, sire_id, mating_date, method, semen_stock_id, scenario_id, service_no, offspring_f, expected_due, status, technician, note, username, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [`MT-${date.replace(/-/g, '')}-${String(n).padStart(5, '0')}`, dam.id, sire.id, date, method, stockId, scenarioId, serviceNo, round(f, 6),
        gest ? addDays(date, gest) : null, 'open', b.technician || null, b.note || null, user, now()])).lastId!;
    });
    await audit({ module: 'MES', action: serviceNo > 1 ? 'repro.repeat_mating' : 'repro.mating', username: user, entity: 'animal', entityId: dam.reg_id, detail: { sire: sire.reg_id, method, service_no: serviceNo, warnings } });
    return Object.assign(await getMating(id), { warnings });
  }

  async function getMating(id: number) {
    const m = await db.get(`SELECT m.*, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id, st.batch AS semen_batch FROM mes_matings m JOIN mes_animals d ON d.id = m.dam_id
      JOIN mes_animals s ON s.id = m.sire_id LEFT JOIN mes_semen_stock st ON st.id = m.semen_stock_id WHERE m.id = ?`, [id]);
    if (!m) throw httpErr(404, 'Mating not found');
    const checks = await db.all('SELECT * FROM mes_pregnancy_checks WHERE mating_id = ? ORDER BY check_date', [id]);
    return Object.assign(m, { checks });
  }

  async function listMatings(q: Row) {
    const where: string[] = []; const p: Param[] = [];
    if (q.status) { where.push('m.status = ?'); p.push(String(q.status)); }
    if (q.dam) { const a = await animalRef(q.dam); where.push('m.dam_id = ?'); p.push(a.id); }
    if (q.sire) { const a = await animalRef(q.sire); where.push('m.sire_id = ?'); p.push(a.id); }
    if (q.from) { where.push('m.mating_date >= ?'); p.push(String(q.from)); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return db.all(`SELECT m.*, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id FROM mes_matings m JOIN mes_animals d ON d.id = m.dam_id JOIN mes_animals s ON s.id = m.sire_id ${w}
      ORDER BY m.mating_date DESC, m.id DESC LIMIT 500`, p);
  }

  async function addCheck(matingId: number, b: Row, user: string) {
    requireFields(b, ['result']);
    if (!['pregnant', 'open', 'uncertain'].includes(b.result)) throw httpErr(400, 'result must be pregnant, open or uncertain');
    const m = await getMating(matingId);
    const date = dateIn(b.check_date, 'check_date');
    if (date < m.mating_date) throw httpErr(400, 'check_date is before the mating');
    if (['calved', 'aborted'].includes(m.status)) throw httpErr(400, `Mating is already ${m.status}`);
    const status = b.result === 'pregnant' ? 'pregnant' : b.result === 'open' ? 'not_pregnant' : m.status;
    await db.tx(async (h) => {
      if (b.result === 'pregnant' && (await h.get("SELECT id FROM mes_matings WHERE dam_id = ? AND status = 'pregnant' AND id <> ?", [m.dam_id, m.id]))) throw httpErr(409, 'Another mating of this dam is already recorded as pregnant');
      await h.run('INSERT INTO mes_pregnancy_checks (mating_id, check_date, result, method, note, username, created_at) VALUES (?,?,?,?,?,?,?)', [m.id, date, b.result, b.method || null, b.note || null, user, now()]);
      await h.run('UPDATE mes_matings SET status = ? WHERE id = ?', [status, m.id]);
    });
    await audit({ module: 'MES', action: 'repro.pregnancy_check', username: user, entity: 'animal', entityId: m.dam_reg_id, detail: { mating: m.code, result: b.result } });
    return getMating(m.id);
  }

  // ------------------------------------------------------------------ births
  interface Offspring { individual_no: string; sex: string; birth_weight?: number | string | null; rfid?: string | null; name?: string | null; stillborn?: boolean }
  async function addBirth(b: Row, user: string) {
    requireFields(b, ['dam', 'outcome']);
    const outcome = String(b.outcome);
    if (!['birth', 'abortion'].includes(outcome)) throw httpErr(400, 'outcome must be birth or abortion');
    const date = dateIn(b.birth_date, 'birth_date');
    const dam = await animalRef(b.dam, 'Dam');
    if (dam.sex !== 'F' || dam.is_pedigree_only) throw httpErr(400, `${dam.reg_id} is not a live female`);
    if (dam.status !== 'active') throw httpErr(400, `Dam ${dam.reg_id} is ${dam.status}`);
    const gest = GESTATION[dam.species];
    // The mating: given, or the dam's latest pregnant/open service within a plausible window.
    let m: Row | null = null;
    if (b.mating_id) {
      m = await getMating(Number(b.mating_id));
      if (m.dam_id !== dam.id) throw httpErr(400, 'That mating belongs to another dam');
    } else {
      m = await db.get("SELECT * FROM mes_matings WHERE dam_id = ? AND status IN ('pregnant','open') AND mating_date < ? ORDER BY (status = 'pregnant') DESC, mating_date DESC LIMIT 1", [dam.id, date]);
    }
    if (m && ['calved', 'aborted'].includes(m.status)) throw httpErr(400, 'That mating already has an outcome');
    const sireId: number | null = m ? m.sire_id : b.sire ? (await animalRef(b.sire, 'Sire')).id : null;
    const warnings: string[] = [];
    const gDays = m ? days(m.mating_date, date) : null;
    if (m && gDays! < 0) throw httpErr(400, 'birth_date is before the mating');
    if (outcome === 'birth' && gest && gDays != null && (gDays < gest * 0.85 || gDays > gest * 1.1)) warnings.push(`Gestation of ${gDays} days is outside the usual range for ${dam.species} (~${gest} days): check the sire`);
    if (!m) warnings.push('No mating on record: sire taken from the input');

    const offspring: Offspring[] = outcome === 'birth' ? (Array.isArray(b.offspring) ? b.offspring : []) : [];
    if (outcome === 'birth' && !offspring.length) throw httpErr(400, 'List the offspring (live and stillborn)');
    const unit = b.unit_code || dam.unit_code;
    const group = b.group_code || 'PG-YG-001';
    const g = await db.get('SELECT code FROM mes_groups WHERE code = ?', [group]);
    if (!g) throw httpErr(400, `Unknown group ${group}`);
    // Validate every calf before anything is written.
    const seen = new Set<string>();
    for (const o of offspring) {
      if (!o.individual_no || !/^[A-Za-z0-9-]{1,32}$/.test(o.individual_no)) throw httpErr(400, 'Each offspring needs an individual number (1-32 letters, digits or hyphens)');
      if (seen.has(o.individual_no)) throw httpErr(400, `Individual number ${o.individual_no} is listed twice`); seen.add(o.individual_no);
      if (!['M', 'F'].includes(o.sex)) throw httpErr(400, `Offspring ${o.individual_no}: sex must be M or F`);
      if (o.birth_weight != null && o.birth_weight !== '' && !(Number(o.birth_weight) > 0 && Number(o.birth_weight) < 90)) throw httpErr(400, `Offspring ${o.individual_no}: implausible birth weight`);
    }
    const live = offspring.filter((o) => !o.stillborn);
    const ease = b.calving_ease == null || b.calving_ease === '' ? null : Number(b.calving_ease);
    if (ease != null && !(Number.isInteger(ease) && ease >= 1 && ease <= 5)) throw httpErr(400, 'calving_ease is a score from 1 (unassisted) to 5 (caesarean)');

    const registered: Row[] = [];
    for (const o of live) {
      const r = await mes.register({ unit_code: unit, individual_no: o.individual_no, species: dam.species, breed: b.breed || dam.breed, strain: dam.strain, sex: o.sex,
        birth_date: date, entry_date: date, reg_date: date, sire_id: sireId, dam_id: dam.id, group_code: group, rfid: o.rfid || null, name: o.name || null } as RegisterInput, user);
      registered.push({ id: r.animal!.id, reg_id: r.animal!.reg_id, sex: o.sex, birth_weight: o.birth_weight == null || o.birth_weight === '' ? null : Number(o.birth_weight), duplicates: r.duplicates.length });
      if (o.birth_weight != null && o.birth_weight !== '') await genetics.addPhenotype({ animal: r.animal!.id, trait: 'birth_weight', value: Number(o.birth_weight), measured_at: date, note: 'recorded at birth' }, user);
    }
    const stillborn = offspring.filter((o) => o.stillborn).map((o) => ({ individual_no: o.individual_no, sex: o.sex, birth_weight: o.birth_weight == null ? null : Number(o.birth_weight), stillborn: true }));
    const id = await db.tx(async (h) => {
      const bid = (await h.run(`INSERT INTO mes_births (mating_id, dam_id, sire_id, birth_date, outcome, litter_size, live_born, calving_ease, gestation_days, offspring, note, username, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [m ? m.id : null, dam.id, sireId, date, outcome, offspring.length, live.length, ease, gDays, JSON.stringify(registered.concat(stillborn)), b.note || null, user, now()])).lastId!;
      if (m) await h.run('UPDATE mes_matings SET status = ? WHERE id = ?', [outcome === 'birth' ? 'calved' : 'aborted', m.id]);
      return bid;
    });
    await audit({ module: 'MES', level: outcome === 'birth' && live.length === offspring.length ? 'INFO' : 'WARN', action: `repro.${outcome}`, username: user, entity: 'animal', entityId: dam.reg_id,
      detail: { litter: offspring.length, live: live.length, offspring: registered.map((r) => r.reg_id), warnings } });
    return Object.assign(await getBirth(id), { warnings });
  }

  async function getBirth(id: number) {
    const r = await db.get('SELECT b.*, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id FROM mes_births b JOIN mes_animals d ON d.id = b.dam_id LEFT JOIN mes_animals s ON s.id = b.sire_id WHERE b.id = ?', [id]);
    if (!r) throw httpErr(404, 'Birth record not found');
    return Object.assign(r, { offspring: r.offspring ? JSON.parse(r.offspring) : [] });
  }
  async function listBirths() {
    return (await db.all('SELECT b.*, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id FROM mes_births b JOIN mes_animals d ON d.id = b.dam_id LEFT JOIN mes_animals s ON s.id = b.sire_id ORDER BY b.birth_date DESC, b.id DESC LIMIT 500'))
      .map((r) => Object.assign(r, { offspring: r.offspring ? JSON.parse(r.offspring) : [] }));
  }

  // ------------------------------------------------------------------ weaning and promotion
  async function wean(b: Row, user: string) {
    requireFields(b, ['animal', 'weight_kg']);
    const a = await animalRef(b.animal);
    if (a.status !== 'active' || a.is_pedigree_only) throw httpErr(400, `${a.reg_id} is not a live animal`);
    if (!a.birth_date) throw httpErr(400, `${a.reg_id} has no birth date; weaning age cannot be computed`);
    const date = dateIn(b.wean_date, 'wean_date');
    const age = days(a.birth_date, date);
    if (age < 1) throw httpErr(400, 'wean_date must be after birth');
    const kg = Number(b.weight_kg);
    if (!(kg > 0 && kg < 1000)) throw httpErr(400, 'weight_kg must be between 0 and 1000');
    if (await db.get('SELECT id FROM mes_weanings WHERE animal_id = ?', [a.id])) throw httpErr(409, `${a.reg_id} is already weaned`);
    // BIF 200-day adjusted weaning weight (cattle): BW + (WW − BW) / age × 200, for ages 160–250 d.
    let adjusted: number | null = null;
    if (a.species === 'Cattle' && age >= 160 && age <= 250) {
      const bwRow = await db.get("SELECT value FROM mes_animal_phenotypes WHERE animal_id = ? AND trait = 'birth_weight' ORDER BY id DESC LIMIT 1", [a.id]);
      const bw = bwRow ? Number(bwRow.value) : DEFAULT_BW.Cattle;
      adjusted = round(bw + (kg - bw) / age * 200, 1);
    }
    await mes.addManualWeight(a.id, { weight_kg: kg, measured_at: `${date}T12:00:00.000Z` }, user);
    if (adjusted != null) await genetics.addPhenotype({ animal: a.id, trait: 'weaning_weight', value: adjusted, measured_at: date, note: `200-day adjusted from ${kg} kg at ${age} days` }, user);
    if (b.to_group && b.to_group !== a.group_code) await mes.applyEvent(a.id, { event_type: 'transfer', to_group: b.to_group, event_date: date }, user);
    await db.run('INSERT INTO mes_weanings (animal_id, wean_date, weight_kg, age_days, adjusted_200d, to_group, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [a.id, date, kg, age, adjusted, b.to_group || null, user, now()]);
    await audit({ module: 'MES', action: 'repro.wean', username: user, entity: 'animal', entityId: a.reg_id, detail: { kg, age, adjusted } });
    return db.get('SELECT w.*, a.reg_id FROM mes_weanings w JOIN mes_animals a ON a.id = w.animal_id WHERE w.animal_id = ?', [a.id]);
  }

  /** Promote a young animal to a Candidate (or seed) group: a group transfer with checks. */
  async function promote(b: Row, user: string) {
    requireFields(b, ['animal', 'to_group']);
    const a = await animalRef(b.animal);
    const g = await db.get('SELECT * FROM mes_groups WHERE code = ?', [b.to_group]);
    if (!g) throw httpErr(400, 'Unknown group');
    if (!['Candidate', 'Seed Female', 'Seed Male'].includes(g.group_type)) throw httpErr(400, 'Promotion is to a Candidate, Seed Female or Seed Male group');
    if (!(await db.get('SELECT id FROM mes_weanings WHERE animal_id = ?', [a.id])) && a.group_type === 'Young') throw httpErr(400, `${a.reg_id} has not been weaned`);
    await mes.applyEvent(a.id, { event_type: 'transfer', to_group: g.code, event_date: dateIn(b.date, 'date'), reason: b.reason || `Promoted to ${g.group_type}` }, user);
    return animalRef(a.id);
  }

  // ------------------------------------------------------------------ reports
  async function utilization(q: Row) {
    const since = q.from && isDate(q.from) ? String(q.from) : addDays(today(), -730);
    const sires = await db.all(`SELECT s.id, s.reg_id, s.status, COUNT(m.id) AS services, SUM(CASE WHEN m.method = 'ai' THEN 1 ELSE 0 END) AS ai_services,
        SUM(CASE WHEN m.status IN ('pregnant','calved','aborted') THEN 1 ELSE 0 END) AS conceptions,
        SUM(CASE WHEN m.status IN ('pregnant','calved','aborted','not_pregnant') THEN 1 ELSE 0 END) AS diagnosed
      FROM mes_matings m JOIN mes_animals s ON s.id = m.sire_id WHERE m.mating_date >= ? GROUP BY s.id, s.reg_id, s.status ORDER BY services DESC`, [since]);
    const offspringBySire = new Map((await db.all('SELECT sire_id, SUM(live_born) AS n FROM mes_births WHERE birth_date >= ? GROUP BY sire_id', [since])).map((r): [number, number] => [r.sire_id, Number(r.n)]));
    const dams = await db.all(`SELECT d.id, d.reg_id, COUNT(m.id) AS services, SUM(CASE WHEN m.status IN ('pregnant','calved','aborted') THEN 1 ELSE 0 END) AS conceptions
      FROM mes_matings m JOIN mes_animals d ON d.id = m.dam_id WHERE m.mating_date >= ? GROUP BY d.id, d.reg_id ORDER BY d.reg_id`, [since]);
    const births = await db.all('SELECT dam_id, birth_date, live_born, litter_size FROM mes_births ORDER BY dam_id, birth_date');
    const byDam = new Map<number, Row[]>(); births.forEach((x) => { if (!byDam.has(x.dam_id)) byDam.set(x.dam_id, []); byDam.get(x.dam_id)!.push(x); });
    return {
      since,
      sires: sires.map((s) => ({ reg_id: s.reg_id, status: s.status, services: Number(s.services), ai_services: Number(s.ai_services), diagnosed: Number(s.diagnosed), conceptions: Number(s.conceptions),
        conception_rate: Number(s.diagnosed) ? round(Number(s.conceptions) / Number(s.diagnosed), 3) : null, live_offspring: offspringBySire.get(s.id) || 0 })),
      dams: dams.map((d) => {
        const bs = byDam.get(d.id) || [];
        const intervals = bs.slice(1).map((x, i) => days(bs[i].birth_date, x.birth_date));
        return { reg_id: d.reg_id, services: Number(d.services), conceptions: Number(d.conceptions), services_per_conception: Number(d.conceptions) ? round(Number(d.services) / Number(d.conceptions), 2) : null,
          births: bs.length, live_born: bs.reduce((s, x) => s + Number(x.live_born), 0), last_birth: bs.length ? bs[bs.length - 1].birth_date : null,
          mean_interval_days: intervals.length ? Math.round(intervals.reduce((s, x) => s + x, 0) / intervals.length) : null };
      })
    };
  }

  async function summary() {
    const c = async (sql: string, p: Param[] = []) => Number((await db.get(sql, p))!.c);
    const yr = addDays(today(), -365);
    const diagnosed = await c("SELECT COUNT(*) AS c FROM mes_matings WHERE mating_date >= ? AND status IN ('pregnant','calved','aborted','not_pregnant')", [yr]);
    const conceived = await c("SELECT COUNT(*) AS c FROM mes_matings WHERE mating_date >= ? AND status IN ('pregnant','calved','aborted')", [yr]);
    return {
      matings_12m: await c('SELECT COUNT(*) AS c FROM mes_matings WHERE mating_date >= ?', [yr]),
      repeat_services_12m: await c('SELECT COUNT(*) AS c FROM mes_matings WHERE mating_date >= ? AND service_no > 1', [yr]),
      awaiting_check: await c("SELECT COUNT(*) AS c FROM mes_matings WHERE status = 'open'"),
      pregnant: await c("SELECT COUNT(*) AS c FROM mes_matings WHERE status = 'pregnant'"),
      conception_rate_12m: diagnosed ? round(conceived / diagnosed, 3) : null,
      births_12m: await c("SELECT COUNT(*) AS c FROM mes_births WHERE birth_date >= ? AND outcome = 'birth'", [yr]),
      live_born_12m: Number((await db.get('SELECT COALESCE(SUM(live_born), 0) AS c FROM mes_births WHERE birth_date >= ?', [yr]))!.c),
      abortions_12m: await c("SELECT COUNT(*) AS c FROM mes_births WHERE birth_date >= ? AND outcome = 'abortion'", [yr]),
      due_soon: await db.all(`SELECT m.id, m.code, m.expected_due, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id FROM mes_matings m JOIN mes_animals d ON d.id = m.dam_id JOIN mes_animals s ON s.id = m.sire_id
        WHERE m.status = 'pregnant' AND m.expected_due IS NOT NULL AND m.expected_due <= ? ORDER BY m.expected_due LIMIT 50`, [addDays(today(), 30)]),
      to_wean: await db.all(`SELECT a.id, a.reg_id, a.birth_date, a.group_code FROM mes_animals a JOIN mes_groups g ON g.code = a.group_code
        WHERE g.group_type = 'Young' AND a.status = 'active' AND a.birth_date <= ? AND a.id NOT IN (SELECT animal_id FROM mes_weanings) ORDER BY a.birth_date LIMIT 50`, [addDays(today(), -180)]),
      births_by_month: await db.all("SELECT substr(birth_date, 1, 7) AS month, SUM(live_born) AS live, SUM(litter_size - live_born) AS lost FROM mes_births WHERE birth_date >= ? GROUP BY substr(birth_date, 1, 7) ORDER BY month", [yr])
    };
  }

  const meta = () => ({ gestation_days: GESTATION, methods: ['natural', 'ai'], check_results: ['pregnant', 'open', 'uncertain'], outcomes: ['birth', 'abortion'], calving_ease: '1 unassisted … 5 caesarean' });

  return { meta, summary, addMating, getMating, listMatings, addCheck, addBirth, getBirth, listBirths, wean, promote, utilization };
}
export type ReproductionService = ReturnType<typeof createReproductionService>;
