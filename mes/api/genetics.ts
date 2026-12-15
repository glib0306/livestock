// Genetic evaluation (MES-07; SRS §7 GEN-01, GEN-04).
//   * phenotype records per trait with a contemporary group; ADG derived from weighings
//   * pedigree BLUP animal model (blup.ts) per trait; each run stores its variance
//     parameters, a SHA-256 fingerprint of the data set and its validation, and becomes the
//     trait's current evaluation (the previous one is archived, never overwritten)
//   * forward validation: the youngest 20 % of recorded animals are masked, re-predicted
//     from relatives only, and compared with the whole-data run (LR method)
//   * selection indices I = Σ wₜ·EBVₜ with ranking
//   * genetic defect status and frozen semen stock (used by mating plans)
import type { DomainDb, Row, Param, Queryable } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import { now, httpErr, requireFields, isDate, sha256, canonical, paging } from '../../server/src/core/util';
import { solveBlup, corrSlope, BlupAnimal, BlupRecord, BlupSolution } from './blup';

export interface TraitDef { code: string; name: string; unit: string; h2: number; min: number; max: number; higher_is_better: boolean }
export const TRAITS: TraitDef[] = [
  { code: 'birth_weight', name: 'Birth weight', unit: 'kg', h2: 0.35, min: 1, max: 90, higher_is_better: false },
  { code: 'weaning_weight', name: '200-day weaning weight', unit: 'kg', h2: 0.25, min: 10, max: 450, higher_is_better: true },
  { code: 'yearling_weight', name: '400-day weight', unit: 'kg', h2: 0.35, min: 30, max: 900, higher_is_better: true },
  { code: 'adg', name: 'Average daily gain', unit: 'kg/d', h2: 0.3, min: 0, max: 3, higher_is_better: true },
  { code: 'scrotal_circ', name: 'Scrotal circumference', unit: 'cm', h2: 0.4, min: 10, max: 55, higher_is_better: true },
  { code: 'carcass_weight', name: 'Carcass weight', unit: 'kg', h2: 0.4, min: 10, max: 650, higher_is_better: true },
  { code: 'marbling', name: 'Marbling score', unit: 'score', h2: 0.45, min: 0, max: 12, higher_is_better: true }
];
export const DEFECT_STATUS = ['clear', 'carrier', 'affected'] as const;
const traitOf = (code: unknown): TraitDef => {
  const t = TRAITS.find((x) => x.code === code);
  if (!t) throw httpErr(400, `Unknown trait; use one of ${TRAITS.map((x) => x.code).join(', ')}`);
  return t;
};
const round = (v: number, d = 4) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };
const num = (v: unknown, field: string, min = -Infinity, max = Infinity): number => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !isFinite(n)) throw httpErr(400, `${field} must be a number`);
  if (n < min || n > max) throw httpErr(400, `${field} must be between ${min} and ${max}`);
  return n;
};
const fin = (v: number, d = 4) => (isFinite(v) ? round(v, d) : null);
/** Records needed before forward validation is attempted. */
export const MIN_VALIDATION_RECORDS = 20;

export function createGeneticsService({ db, audit }: { db: DomainDb; audit: AuditFn }) {
  async function animalRef(ref: unknown, h: Queryable = db): Promise<Row> {
    if (ref === null || ref === undefined || ref === '') throw httpErr(400, 'animal is required');
    const a = /^\d+$/.test(String(ref)) && Number(ref) < 1e9
      ? await h.get('SELECT * FROM mes_animals WHERE id = ?', [Number(ref)])
      : await h.get('SELECT * FROM mes_animals WHERE reg_id = ?', [String(ref).trim()]);
    if (!a) throw httpErr(404, `Animal ${ref} not found`);
    if (a.status === 'merged') throw httpErr(400, `Animal ${a.reg_id} was merged into another record`);
    return a;
  }

  // ------------------------------------------------------------------ phenotypes
  const defaultGroup = (a: Row, date: string) => `${a.group_code || 'NONE'}|${date.slice(0, 4)}`;

  async function addPhenotype(b: Row, user: string) {
    requireFields(b, ['animal', 'trait', 'value', 'measured_at']);
    const t = traitOf(b.trait);
    if (!isDate(b.measured_at)) throw httpErr(400, 'measured_at must be YYYY-MM-DD');
    const value = num(b.value, `${t.name} (${t.unit})`, t.min, t.max);
    const a = await animalRef(b.animal);
    if (a.is_pedigree_only) throw httpErr(400, 'Pedigree-only animals cannot have performance records');
    if (a.birth_date && b.measured_at < a.birth_date) throw httpErr(400, 'measured_at is before the birth date');
    const cg = String(b.contemporary_group || defaultGroup(a, b.measured_at)).trim().slice(0, 120);
    const id = (await db.run('INSERT INTO mes_animal_phenotypes (animal_id, trait, value, measured_at, contemporary_group, source, note, username, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [a.id, t.code, value, b.measured_at, cg, 'manual', b.note || null, user, now()])).lastId;
    await audit({ module: 'MES', action: 'phenotype.add', username: user, entity: 'animal', entityId: a.reg_id, detail: { trait: t.code, value, cg } });
    return db.get('SELECT * FROM mes_animal_phenotypes WHERE id = ?', [id]);
  }

  async function deletePhenotype(id: number, user: string) {
    const p = await db.get('SELECT p.*, a.reg_id FROM mes_animal_phenotypes p JOIN mes_animals a ON a.id = p.animal_id WHERE p.id = ?', [id]);
    if (!p) throw httpErr(404, 'Phenotype not found');
    await db.run('DELETE FROM mes_animal_phenotypes WHERE id = ?', [id]);
    await audit({ module: 'MES', level: 'WARN', action: 'phenotype.delete', username: user, entity: 'animal', entityId: p.reg_id, detail: { trait: p.trait, value: p.value, measured_at: p.measured_at } });
    return { ok: true };
  }

  async function listPhenotypes(q: Row) {
    const where: string[] = []; const params: Param[] = [];
    if (q.trait) { where.push('p.trait = ?'); params.push(String(q.trait)); }
    if (q.animal) { const a = await animalRef(q.animal); where.push('p.animal_id = ?'); params.push(a.id); }
    if (q.source) { where.push('p.source = ?'); params.push(String(q.source)); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { size, page, offset } = paging(q);
    const total = Number((await db.get(`SELECT COUNT(*) AS c FROM mes_animal_phenotypes p ${w}`, params))!.c);
    const rows = await db.all(`SELECT p.*, a.reg_id, a.sex, a.group_code FROM mes_animal_phenotypes p JOIN mes_animals a ON a.id = p.animal_id ${w}
      ORDER BY p.measured_at DESC, p.id DESC LIMIT ${size} OFFSET ${offset}`, params);
    return { total, page, pageSize: size, rows };
  }

  /** ADG = least-squares slope of weight on days, per animal, over a window of weighings. */
  async function deriveAdg(b: Row, user: string) {
    const from = b.from ? String(b.from) : '0000-01-01'; const to = b.to ? String(b.to) : '9999-12-31';
    if ((b.from && !isDate(b.from)) || (b.to && !isDate(b.to))) throw httpErr(400, 'from and to must be YYYY-MM-DD');
    const minDays = b.min_days == null ? 28 : num(b.min_days, 'min_days', 1, 3650);
    const rows = await db.all(`SELECT w.animal_id, w.weight_kg, w.measured_at, a.reg_id, a.group_code FROM mes_weights w JOIN mes_animals a ON a.id = w.animal_id
      WHERE a.is_pedigree_only = 0 AND a.status <> 'merged' AND substr(w.measured_at, 1, 10) >= ? AND substr(w.measured_at, 1, 10) <= ? ORDER BY w.animal_id, w.measured_at`, [from, to]);
    const by = new Map<number, Row[]>();
    rows.forEach((r) => { if (!by.has(r.animal_id)) by.set(r.animal_id, []); by.get(r.animal_id)!.push(r); });
    const derived: Row[] = []; const skipped: Row[] = [];
    const t = traitOf('adg');
    await db.tx(async (h) => {
      for (const [animalId, ws] of by) {
        const reg = ws[0].reg_id;
        if (ws.length < 2) { skipped.push({ reg_id: reg, reason: 'only one weighing' }); continue; }
        const t0 = Date.parse(ws[0].measured_at);
        const days = ws.map((w) => (Date.parse(w.measured_at) - t0) / 86400000);
        const span = days[days.length - 1];
        if (span < minDays) { skipped.push({ reg_id: reg, reason: `weighings span ${Math.round(span)} days (< ${minDays})` }); continue; }
        const { slope } = corrSlope(days, ws.map((w) => Number(w.weight_kg)));
        const adg = ws.length === 2 ? (ws[1].weight_kg - ws[0].weight_kg) / span : slope;
        if (!isFinite(adg) || adg < t.min || adg > t.max) { skipped.push({ reg_id: reg, reason: `ADG ${isFinite(adg) ? adg.toFixed(3) : '?'} kg/d is outside ${t.min}–${t.max}` }); continue; }
        const last = String(ws[ws.length - 1].measured_at).slice(0, 10);
        await h.run("DELETE FROM mes_animal_phenotypes WHERE animal_id = ? AND trait = 'adg' AND source = 'weights'", [animalId]);
        await h.run('INSERT INTO mes_animal_phenotypes (animal_id, trait, value, measured_at, contemporary_group, source, note, username, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
          [animalId, 'adg', round(adg, 4), last, defaultGroup(ws[ws.length - 1], last), 'weights', `${ws.length} weighings over ${Math.round(span)} days`, user, now()]);
        derived.push({ reg_id: reg, adg: round(adg, 4), weighings: ws.length, days: Math.round(span) });
      }
    });
    await audit({ module: 'MES', action: 'phenotype.derive_adg', username: user, detail: { from, to, derived: derived.length, skipped: skipped.length } });
    return { derived: derived.length, skipped, rows: derived };
  }

  // ------------------------------------------------------------------ evaluation
  async function loadPedigree(): Promise<Map<number, BlupAnimal & { birth_date: string | null }>> {
    const rows = await db.all("SELECT id, sire_id, dam_id, birth_date FROM mes_animals WHERE status <> 'merged'");
    return new Map(rows.map((r): [number, BlupAnimal & { birth_date: string | null }] => [r.id, { id: r.id, sire_id: r.sire_id || null, dam_id: r.dam_id || null, birth_date: r.birth_date || null }]));
  }

  async function evaluate(b: Row, user: string) {
    requireFields(b, ['trait']);
    const t = traitOf(b.trait);
    const h2 = b.heritability == null || b.heritability === '' ? t.h2 : num(b.heritability, 'heritability', 0.01, 0.99);
    // One record per animal: the latest (the model has no permanent-environment effect).
    const phen = await db.all('SELECT animal_id, value, contemporary_group, measured_at FROM mes_animal_phenotypes WHERE trait = ? ORDER BY measured_at DESC, id DESC', [t.code]);
    const seen = new Set<number>(); const records: BlupRecord[] = [];
    for (const p of phen) if (!seen.has(p.animal_id)) { seen.add(p.animal_id); records.push({ animal_id: p.animal_id, group: p.contemporary_group, value: Number(p.value) }); }
    const ped = await loadPedigree();
    const usable = records.filter((r) => ped.has(r.animal_id));
    if (usable.length < 2) throw httpErr(400, `At least 2 animals need ${t.name} records (found ${usable.length})`);
    usable.sort((x, y) => x.animal_id - y.animal_id);

    let sol: BlupSolution;
    try { sol = solveBlup(ped, usable, { heritability: h2 }); } catch (e) { throw httpErr(400, `Evaluation failed: ${(e as Error).message}`); }

    // Forward validation (Legarra & Reverter LR method): mask the youngest 20 %.
    let validation: Row | null = null;
    if (b.validate !== false && usable.length >= MIN_VALIDATION_RECORDS) {
      const byAge = usable.slice().sort((x, y) => {
        const bx = ped.get(x.animal_id)!.birth_date || ''; const by = ped.get(y.animal_id)!.birth_date || '';
        return bx === by ? y.animal_id - x.animal_id : by < bx ? -1 : 1;
      });
      const nVal = Math.max(3, Math.ceil(usable.length * 0.2));
      const masked = new Set(byAge.slice(0, nVal).map((r) => r.animal_id));
      const training = usable.filter((r) => !masked.has(r.animal_id));
      const partial = solveBlup(ped, training, { heritability: h2, exactLimit: 0, include: Array.from(masked) });
      const vRecs = usable.filter((r) => masked.has(r.animal_id));
      const pE = vRecs.map((r) => (partial.ebv.get(r.animal_id) || { ebv: 0 }).ebv);
      const wE = vRecs.map((r) => sol.ebv.get(r.animal_id)!.ebv);
      const yAdj = vRecs.map((r) => r.value - (sol.groups.get(r.group) || 0));
      const pw = corrSlope(pE, wE); const py = corrSlope(pE, yAdj);
      const slope = fin(pw.slope, 3);
      const warnings: string[] = [];
      if (slope != null && (slope < 0.8 || slope > 1.2)) warnings.push(`Dispersion slope ${slope} is outside 0.8–1.2: EBVs of young animals may be over- or under-dispersed`);
      if (!(py.r > 0)) warnings.push(`No predictive ability in validation (r = ${fin(py.r, 3)}): too few or poorly connected records for reliable young-animal EBVs`);
      if (pw.r < 0.3) warnings.push('Young animals are poorly connected to the recorded population; their EBVs rest mostly on parent averages');
      validation = {
        method: 'LR forward validation (youngest 20 % masked)', n_training: training.length, n_validation: vRecs.length,
        slope_whole_on_partial: slope, corr_partial_whole: fin(pw.r, 3),
        predictive_ability: fin(py.r, 3), accuracy_estimate: py.r > 0 ? fin(Math.min(1, py.r / Math.sqrt(h2)), 3) : null,
        warnings
      };
    }

    const pedOfModel = Array.from(sol.ebv.keys()).sort((x, y) => x - y).map((id) => { const a = ped.get(id)!; return [id, a.sire_id, a.dam_id]; });
    const dataset = sha256(canonical({ trait: t.code, heritability: h2, records: usable.map((r) => [r.animal_id, r.group, r.value]), pedigree: pedOfModel }));
    const ebvs = Array.from(sol.ebv.values()).map((e) => e.ebv);
    const mean = ebvs.reduce((s, x) => s + x, 0) / ebvs.length;
    const sd = Math.sqrt(ebvs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, ebvs.length - 1));
    const rels = Array.from(sol.ebv.values()).map((e) => e.reliability);
    const prev = await db.get("SELECT id, dataset_sha256 FROM mes_genetic_evaluations WHERE trait = ? AND status = 'current'", [t.code]);
    const summary = {
      mean_ebv: round(mean, 4), sd_ebv: round(sd, 4), min_ebv: round(Math.min(...ebvs), 4), max_ebv: round(Math.max(...ebvs), 4),
      mean_reliability: round(rels.reduce((s, x) => s + x, 0) / rels.length, 4), iterations: sol.iterations,
      groups: Array.from(sol.groups.entries()).map(([g, v]) => ({ group: g, mean: round(v, 4), n: usable.filter((r) => r.group === g).length })),
      unit: t.unit, same_data_as_previous: !!prev && prev.dataset_sha256 === dataset, replaces: prev ? prev.id : null,
      records_without_animal: records.length - usable.length
    };
    const id = await db.tx(async (h) => {
      await h.run("UPDATE mes_genetic_evaluations SET status = 'archived' WHERE trait = ? AND status = 'current'", [t.code]);
      const eid = (await h.run(`INSERT INTO mes_genetic_evaluations (trait, model, heritability, phenotypic_variance, n_records, n_animals, n_groups, dataset_sha256, reliability_method, validation, summary, status, username, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [t.code, 'pedigree-BLUP animal model (y = CG + a + e)', h2, round(sol.phenotypic_variance, 6), usable.length, sol.n_animals, sol.groups.size,
        dataset, sol.reliability_method, validation ? JSON.stringify(validation) : null, JSON.stringify(summary), 'current', user, now()])).lastId!;
      for (const [aid, e] of sol.ebv) {
        await h.run('INSERT INTO mes_breeding_values (evaluation_id, animal_id, trait, ebv, reliability, n_records, n_progeny) VALUES (?,?,?,?,?,?,?)',
          [eid, aid, t.code, round(e.ebv, 5), round(e.reliability, 4), e.records, e.progeny]);
      }
      return eid;
    });
    await audit({ module: 'MES', action: 'genetics.evaluate', username: user, entity: 'evaluation', entityId: id, detail: { trait: t.code, h2, records: usable.length, animals: sol.n_animals, dataset } });
    return getEvaluation(id);
  }

  const parseEval = (r: Row) => Object.assign({}, r, { validation: r.validation ? JSON.parse(r.validation) : null, summary: r.summary ? JSON.parse(r.summary) : null });

  async function getEvaluation(id: number) {
    const r = await db.get('SELECT * FROM mes_genetic_evaluations WHERE id = ?', [id]);
    if (!r) throw httpErr(404, 'Evaluation not found');
    const top = await db.all(`SELECT b.animal_id, a.reg_id, a.sex, a.status, a.group_code, b.ebv, b.reliability, b.n_records, b.n_progeny
      FROM mes_breeding_values b JOIN mes_animals a ON a.id = b.animal_id WHERE b.evaluation_id = ? ORDER BY b.ebv ${traitOf(r.trait).higher_is_better ? 'DESC' : 'ASC'} LIMIT 20`, [id]);
    return Object.assign(parseEval(r), { top });
  }
  async function listEvaluations(trait?: string) {
    const rows = trait
      ? await db.all('SELECT * FROM mes_genetic_evaluations WHERE trait = ? ORDER BY id DESC LIMIT 200', [trait])
      : await db.all('SELECT * FROM mes_genetic_evaluations ORDER BY id DESC LIMIT 200');
    return rows.map(parseEval);
  }

  async function breedingValues(q: Row) {
    const t = traitOf(q.trait);
    const ev = q.evaluation_id
      ? await db.get('SELECT * FROM mes_genetic_evaluations WHERE id = ? AND trait = ?', [Number(q.evaluation_id), t.code])
      : await db.get("SELECT * FROM mes_genetic_evaluations WHERE trait = ? AND status = 'current'", [t.code]);
    if (!ev) return { evaluation: null, total: 0, page: 1, pageSize: 0, rows: [] };
    const where = ['b.evaluation_id = ?']; const params: Param[] = [ev.id];
    if (q.sex) { where.push('a.sex = ?'); params.push(String(q.sex)); }
    if (q.live === '1' || q.live === true) where.push("a.status = 'active' AND a.is_pedigree_only = 0");
    if (q.search) { where.push('a.reg_id LIKE ?'); params.push(`%${q.search}%`); }
    const { size, page, offset } = paging(q);
    const w = where.join(' AND ');
    const total = Number((await db.get(`SELECT COUNT(*) AS c FROM mes_breeding_values b JOIN mes_animals a ON a.id = b.animal_id WHERE ${w}`, params))!.c);
    const rows = await db.all(`SELECT b.animal_id, a.reg_id, a.sex, a.status, a.group_code, a.birth_date, b.ebv, b.reliability, b.n_records, b.n_progeny
      FROM mes_breeding_values b JOIN mes_animals a ON a.id = b.animal_id WHERE ${w} ORDER BY b.ebv ${t.higher_is_better ? 'DESC' : 'ASC'}, a.reg_id LIMIT ${size} OFFSET ${offset}`, params);
    return { evaluation: parseEval(ev), total, page, pageSize: size, rows };
  }

  /** Current EBVs for the given animals and traits: Map<animal_id, Map<trait, {ebv, reliability}>>. */
  async function currentEbvs(traits: string[]): Promise<Map<number, Map<string, { ebv: number; reliability: number }>>> {
    const out = new Map<number, Map<string, { ebv: number; reliability: number }>>();
    if (!traits.length) return out;
    const rows = await db.all(`SELECT b.animal_id, b.trait, b.ebv, b.reliability FROM mes_breeding_values b JOIN mes_genetic_evaluations e ON e.id = b.evaluation_id
      WHERE e.status = 'current' AND b.trait IN (${traits.map(() => '?').join(',')})`, traits);
    rows.forEach((r) => {
      if (!out.has(r.animal_id)) out.set(r.animal_id, new Map());
      out.get(r.animal_id)!.set(r.trait, { ebv: Number(r.ebv), reliability: Number(r.reliability) });
    });
    return out;
  }

  // ------------------------------------------------------------------ selection indices
  const parseIndex = (r: Row) => Object.assign({}, r, { weights: JSON.parse(r.weights) as Record<string, number> });

  async function saveIndex(id: number | null, b: Row, user: string) {
    const existing = id ? await getIndex(id) : null;
    const v = Object.assign({}, existing || {}, b);
    requireFields(v, ['code', 'name', 'species', 'weights']);
    if (!v.weights || typeof v.weights !== 'object') throw httpErr(400, 'weights must map trait codes to economic weights');
    const weights: Record<string, number> = {};
    for (const [k, w] of Object.entries(v.weights as Record<string, unknown>)) {
      traitOf(k);
      const n = num(w, `weight for ${k}`, -1e6, 1e6);
      if (n !== 0) weights[k] = n;
    }
    if (!Object.keys(weights).length) throw httpErr(400, 'An index needs at least one non-zero weight');
    const code = String(v.code).trim().toUpperCase();
    const dupe = await db.get('SELECT id FROM mes_selection_indices WHERE code = ?', [code]);
    if (dupe && dupe.id !== id) throw httpErr(409, `Index code ${code} already exists`);
    const status = v.status === 'inactive' ? 'inactive' : 'active';
    if (existing) {
      await db.run('UPDATE mes_selection_indices SET code = ?, name = ?, species = ?, weights = ?, objective = ?, status = ? WHERE id = ?',
        [code, v.name, v.species, JSON.stringify(weights), v.objective || null, status, id]);
    } else {
      id = (await db.run('INSERT INTO mes_selection_indices (code, name, species, weights, objective, status, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [code, v.name, v.species, JSON.stringify(weights), v.objective || null, status, user, now()])).lastId;
    }
    await audit({ module: 'MES', action: existing ? 'index.update' : 'index.create', username: user, entity: 'index', entityId: code, detail: { weights } });
    return getIndex(id!);
  }
  async function getIndex(id: number) {
    const r = await db.get('SELECT * FROM mes_selection_indices WHERE id = ?', [id]);
    if (!r) throw httpErr(404, 'Selection index not found');
    return parseIndex(r);
  }
  async function listIndices() { return (await db.all('SELECT * FROM mes_selection_indices ORDER BY code')).map(parseIndex); }

  /** Index values for animals: I = Σ wₜ·EBVₜ (a missing EBV counts as the base, 0, and is flagged). */
  async function indexValues(index: { weights: Record<string, number> }, animalIds?: number[]) {
    const traits = Object.keys(index.weights);
    const ebv = await currentEbvs(traits);
    const ids = animalIds || Array.from(ebv.keys());
    const wSum = traits.reduce((s, k) => s + Math.abs(index.weights[k]), 0) || 1;
    const out = new Map<number, { index: number; reliability: number; missing: string[]; components: Record<string, number | null> }>();
    for (const id of ids) {
      const m = ebv.get(id); let I = 0; let rel = 0; const missing: string[] = []; const components: Record<string, number | null> = {};
      for (const k of traits) {
        const e = m && m.get(k);
        if (!e) { missing.push(k); components[k] = null; continue; }
        I += index.weights[k] * e.ebv; rel += Math.abs(index.weights[k]) * e.reliability; components[k] = round(e.ebv, 4);
      }
      out.set(id, { index: round(I, 4), reliability: round(rel / wSum, 3), missing, components });
    }
    return out;
  }

  async function rankIndex(id: number, q: Row) {
    const ix = await getIndex(id);
    const where = ['species = ?']; const params: Param[] = [ix.species];
    if (q.live !== '0') where.push("status = 'active' AND is_pedigree_only = 0");
    if (q.sex) { where.push('sex = ?'); params.push(String(q.sex)); }
    const animals = await db.all(`SELECT id, reg_id, sex, group_code, birth_date, status FROM mes_animals WHERE ${where.join(' AND ')}`, params);
    const vals = await indexValues(ix, animals.map((a) => a.id));
    const rows = animals.filter((a) => vals.get(a.id)!.missing.length < Object.keys(ix.weights).length)
      .map((a) => Object.assign({}, a, vals.get(a.id)))
      .sort((x, y) => y.index - x.index || (x.reg_id < y.reg_id ? -1 : 1));
    const limit = q.limit ? Math.min(1000, Math.max(1, Number(q.limit))) : 100;
    return { index: ix, total: rows.length, rows: rows.slice(0, limit).map((r, i) => Object.assign({ rank: i + 1 }, r)) };
  }

  // ------------------------------------------------------------------ defects and semen
  async function setDefect(b: Row, user: string) {
    requireFields(b, ['animal', 'defect', 'status']);
    if (!(DEFECT_STATUS as readonly string[]).includes(b.status)) throw httpErr(400, `status must be one of ${DEFECT_STATUS.join(', ')}`);
    if (b.tested_at && !isDate(b.tested_at)) throw httpErr(400, 'tested_at must be YYYY-MM-DD');
    const a = await animalRef(b.animal);
    const defect = String(b.defect).trim().toUpperCase().slice(0, 60);
    if (!defect) throw httpErr(400, 'defect is required');
    const ex = await db.get('SELECT id FROM mes_genetic_defects WHERE animal_id = ? AND defect = ?', [a.id, defect]);
    if (ex) await db.run('UPDATE mes_genetic_defects SET status = ?, tested_at = ?, username = ? WHERE id = ?', [b.status, b.tested_at || null, user, ex.id]);
    else await db.run('INSERT INTO mes_genetic_defects (animal_id, defect, status, tested_at, username, created_at) VALUES (?,?,?,?,?,?)', [a.id, defect, b.status, b.tested_at || null, user, now()]);
    await audit({ module: 'MES', level: b.status === 'clear' ? 'INFO' : 'WARN', action: 'genetics.defect', username: user, entity: 'animal', entityId: a.reg_id, detail: { defect, status: b.status } });
    return db.get('SELECT d.*, a.reg_id FROM mes_genetic_defects d JOIN mes_animals a ON a.id = d.animal_id WHERE d.animal_id = ? AND d.defect = ?', [a.id, defect]);
  }
  async function listDefects() {
    return db.all('SELECT d.*, a.reg_id, a.sex, a.status AS animal_status FROM mes_genetic_defects d JOIN mes_animals a ON a.id = d.animal_id ORDER BY d.defect, a.reg_id');
  }

  async function addSemen(b: Row, user: string) {
    requireFields(b, ['sire', 'batch', 'doses']);
    const s = await animalRef(b.sire);
    if (s.sex !== 'M') throw httpErr(400, 'Semen stock must belong to a male');
    const doses = Math.round(num(b.doses, 'doses', 0, 1e6));
    const cost = b.cost_per_dose == null || b.cost_per_dose === '' ? 0 : num(b.cost_per_dose, 'cost_per_dose', 0);
    if (b.collected_at && !isDate(b.collected_at)) throw httpErr(400, 'collected_at must be YYYY-MM-DD');
    const batch = String(b.batch).trim().slice(0, 60);
    const ex = await db.get('SELECT id FROM mes_semen_stock WHERE sire_id = ? AND batch = ?', [s.id, batch]);
    if (ex) await db.run('UPDATE mes_semen_stock SET doses = ?, cost_per_dose = ?, storage = ?, collected_at = ?, username = ? WHERE id = ?', [doses, cost, b.storage || null, b.collected_at || null, user, ex.id]);
    else await db.run('INSERT INTO mes_semen_stock (sire_id, batch, doses, cost_per_dose, storage, collected_at, username, created_at) VALUES (?,?,?,?,?,?,?,?)', [s.id, batch, doses, cost, b.storage || null, b.collected_at || null, user, now()]);
    await audit({ module: 'MES', action: 'genetics.semen', username: user, entity: 'animal', entityId: s.reg_id, detail: { batch, doses, cost } });
    return db.get('SELECT m.*, a.reg_id FROM mes_semen_stock m JOIN mes_animals a ON a.id = m.sire_id WHERE m.sire_id = ? AND m.batch = ?', [s.id, batch]);
  }
  async function listSemen() {
    return db.all('SELECT m.*, a.reg_id, a.status AS sire_status, a.species FROM mes_semen_stock m JOIN mes_animals a ON a.id = m.sire_id ORDER BY a.reg_id, m.batch');
  }

  // ------------------------------------------------------------------ overview
  async function animalGenetics(ref: unknown) {
    const a = await animalRef(ref);
    const ebvs = await db.all(`SELECT b.trait, b.ebv, b.reliability, b.n_records, b.n_progeny, e.id AS evaluation_id, e.created_at
      FROM mes_breeding_values b JOIN mes_genetic_evaluations e ON e.id = b.evaluation_id WHERE b.animal_id = ? AND e.status = 'current' ORDER BY b.trait`, [a.id]);
    const phenotypes = await db.all('SELECT * FROM mes_animal_phenotypes WHERE animal_id = ? ORDER BY measured_at DESC', [a.id]);
    const defects = await db.all('SELECT defect, status, tested_at FROM mes_genetic_defects WHERE animal_id = ? ORDER BY defect', [a.id]);
    const semen = await db.all('SELECT batch, doses, cost_per_dose, storage FROM mes_semen_stock WHERE sire_id = ?', [a.id]);
    const indices: Row[] = [];
    for (const ix of (await listIndices()).filter((x) => x.species === a.species && x.status === 'active')) {
      const v = (await indexValues(ix, [a.id])).get(a.id)!;
      indices.push({ code: ix.code, name: ix.name, index: v.index, reliability: v.reliability, missing: v.missing });
    }
    return { animal: { id: a.id, reg_id: a.reg_id, sex: a.sex, species: a.species, status: a.status, inbreeding_f: a.inbreeding_f }, ebvs, phenotypes, defects, semen, indices };
  }

  async function summary() {
    const c = async (sql: string, p: Param[] = []) => Number((await db.get(sql, p))!.c);
    const current = await db.all("SELECT id, trait, n_records, n_animals, heritability, reliability_method, created_at, summary, validation FROM mes_genetic_evaluations WHERE status = 'current' ORDER BY trait");
    return {
      phenotypes: await c('SELECT COUNT(*) AS c FROM mes_animal_phenotypes'),
      evaluations: await c('SELECT COUNT(*) AS c FROM mes_genetic_evaluations'),
      indices: await c("SELECT COUNT(*) AS c FROM mes_selection_indices WHERE status = 'active'"),
      carriers: await c("SELECT COUNT(*) AS c FROM mes_genetic_defects WHERE status <> 'clear'"),
      semen_doses: Number((await db.get('SELECT COALESCE(SUM(doses), 0) AS c FROM mes_semen_stock'))!.c),
      current: current.map(parseEval),
      phenotype_counts: await db.all('SELECT trait, COUNT(*) AS n FROM mes_animal_phenotypes GROUP BY trait ORDER BY trait')
    };
  }

  const meta = () => ({ traits: TRAITS, defect_status: DEFECT_STATUS, min_validation_records: MIN_VALIDATION_RECORDS });

  return {
    meta, summary, animalRef,
    addPhenotype, deletePhenotype, listPhenotypes, deriveAdg,
    evaluate, getEvaluation, listEvaluations, breedingValues, currentEbvs,
    saveIndex, getIndex, listIndices, indexValues, rankIndex,
    setDefect, listDefects, addSemen, listSemen, animalGenetics
  };
}
export type GeneticsService = ReturnType<typeof createGeneticsService>;
