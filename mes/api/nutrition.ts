// Precision nutrition (MES-05; SRS §7 NUT-01..04).
//   * ingredient library with dry-matter composition, price, availability and safety limits
//   * versioned requirement standards (nutrition-models.ts)
//   * least-cost formulation by linear programming (lp.ts); every solution is re-checked
//     against every hard constraint before it is stored (AT-03); infeasible problems are
//     reported with a diagnosis and never relaxed (NUT-03)
//   * prescriptions approved by a nutrition specialist other than the prescriber, with the
//     mixer (equipment) capacity enforced (NUT-04)
import type { EventEmitter } from 'events';
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { Settings } from '../../server/src/core/settings';
import type { SessionUser } from '../../server/src/core/auth';
import { hasSpecialty } from '../../server/src/core/auth';
import { now, today, httpErr, requireFields, isDate } from '../../server/src/core/util';
import { solveLp, checkSolution, LpProblem, LpRow } from './lp';
import { NUTRIENTS, NUTRIENT_CODES, STANDARDS, calculate, Bounds, RequirementResult } from './nutrition-models';

export const INGREDIENT_CATEGORIES = ['Concentrate', 'Protein', 'Roughage', 'Silage', 'By-product', 'Mineral', 'Premix', 'Additive'] as const;
const LIVE = "status = 'active' AND is_pedigree_only = 0";
const DEFAULT_MIXER_KG = 5000;

export interface Ingredient {
  id: number; code: string; name: string; category: string; dm_pct: number; price_per_kg: number;
  available_kg: number | null; min_inclusion_pct: number; max_inclusion_pct: number;
  composition: Record<string, number>; source: string | null; status: string; version: number;
  updated_by: string | null; created_at: string; updated_at: string;
}
export interface FormulationInput {
  name?: string;
  requirement_id?: number | null;
  /** Diet concentration limits on a DM basis; merged over the requirement's bounds (a user may tighten or add limits). */
  bounds?: Bounds;
  dmi_kg?: number;
  ingredient_ids: number[];
  /** Per-ingredient inclusion limits in % of DM; cannot loosen the ingredient's safety limits. */
  inclusion?: Record<string, { min?: number; max?: number }>;
  /** Planning horizon for availability checks. */
  head_count?: number;
  days?: number;
}
export interface FormulationLine { ingredient_id: number; code: string; name: string; pct_dm: number; pct_as_fed: number; kg_dm_per_head: number; kg_as_fed_per_head: number; cost_per_head: number }
export interface NutrientLine { code: string; name: string; unit: string; value: number; min?: number; max?: number; ok: boolean }

const round = (v: number, d = 4) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };
const num = (v: unknown, field: string, min = -Infinity, max = Infinity): number => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !isFinite(n)) throw httpErr(400, `${field} must be a number`);
  if (n < min || n > max) throw httpErr(400, `${field} must be between ${min} and ${max}`);
  return n;
};

export function createNutritionService({ db, audit, settings }: { db: DomainDb; audit: AuditFn; bus?: EventEmitter; settings: Settings }) {
  const toIngredient = (r: Row): Ingredient => Object.assign({}, r, { composition: JSON.parse(r.composition || '{}') }) as Ingredient;

  // ------------------------------------------------------------------ ingredients
  function cleanComposition(c: unknown): Record<string, number> {
    if (!c || typeof c !== 'object') throw httpErr(400, 'composition must be an object of nutrient values');
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
      if (!NUTRIENT_CODES.includes(k)) throw httpErr(400, `Unknown nutrient ${k}`);
      if (v === null || v === undefined || v === '') continue;
      const unit = NUTRIENTS.find((n) => n.code === k)!.unit;
      out[k] = num(v, `${k}`, 0, unit === '%' || unit === '% CP' ? 100 : 10);
    }
    return out;
  }
  function validateIngredient(b: Row, existing?: Ingredient): Row {
    const v = Object.assign({}, existing || {}, b);
    requireFields(v, ['code', 'name', 'category', 'dm_pct']);
    if (!(INGREDIENT_CATEGORIES as readonly string[]).includes(v.category)) throw httpErr(400, `category must be one of ${INGREDIENT_CATEGORIES.join(', ')}`);
    const dm = num(v.dm_pct, 'dm_pct', 1, 100);
    const price = num(v.price_per_kg == null ? 0 : v.price_per_kg, 'price_per_kg', 0);
    const minI = num(v.min_inclusion_pct == null ? 0 : v.min_inclusion_pct, 'min_inclusion_pct', 0, 100);
    const maxI = num(v.max_inclusion_pct == null ? 100 : v.max_inclusion_pct, 'max_inclusion_pct', 0, 100);
    if (minI > maxI) throw httpErr(400, 'min_inclusion_pct cannot exceed max_inclusion_pct');
    const avail = v.available_kg == null || v.available_kg === '' ? null : num(v.available_kg, 'available_kg', 0);
    return { code: String(v.code).trim(), name: String(v.name).trim(), category: v.category, dm_pct: dm, price_per_kg: price, available_kg: avail, min_inclusion_pct: minI, max_inclusion_pct: maxI, composition: cleanComposition(v.composition || {}), source: v.source || null, status: v.status === 'inactive' ? 'inactive' : 'active' };
  }

  async function listIngredients(q: { status?: string } = {}): Promise<Ingredient[]> {
    const rows = q.status === 'any' ? await db.all('SELECT * FROM mes_feed_ingredients ORDER BY category, name')
      : await db.all("SELECT * FROM mes_feed_ingredients WHERE status = 'active' ORDER BY category, name");
    return rows.map(toIngredient);
  }
  async function getIngredient(id: number): Promise<Ingredient> {
    const r = await db.get('SELECT * FROM mes_feed_ingredients WHERE id = ?', [id]);
    if (!r) throw httpErr(404, 'Ingredient not found');
    return toIngredient(r);
  }
  async function saveIngredient(id: number | null, body: Row, user: string): Promise<Ingredient> {
    const existing = id ? await getIngredient(id) : undefined;
    const v = validateIngredient(body, existing);
    const dup = await db.get('SELECT id FROM mes_feed_ingredients WHERE code = ?', [v.code]);
    if (dup && dup.id !== id) throw httpErr(409, `Ingredient code ${v.code} already exists`);
    const params: Param[] = [v.code, v.name, v.category, v.dm_pct, v.price_per_kg, v.available_kg, v.min_inclusion_pct, v.max_inclusion_pct, JSON.stringify(v.composition), v.source, v.status, user, now()];
    let newId = id;
    if (existing) {
      await db.run(`UPDATE mes_feed_ingredients SET code = ?, name = ?, category = ?, dm_pct = ?, price_per_kg = ?, available_kg = ?, min_inclusion_pct = ?, max_inclusion_pct = ?,
        composition = ?, source = ?, status = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ?`, params.concat([id]));
    } else {
      newId = (await db.run(`INSERT INTO mes_feed_ingredients (code, name, category, dm_pct, price_per_kg, available_kg, min_inclusion_pct, max_inclusion_pct, composition, source, status, updated_by, updated_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, params.concat([now()]))).lastId;
    }
    await audit({ module: 'MES', action: existing ? 'ingredient.update' : 'ingredient.create', username: user, entity: 'ingredient', entityId: v.code,
      detail: existing ? { before: { price_per_kg: existing.price_per_kg, max_inclusion_pct: existing.max_inclusion_pct, composition: existing.composition }, after: { price_per_kg: v.price_per_kg, max_inclusion_pct: v.max_inclusion_pct, composition: v.composition } } : v });
    return getIngredient(newId!);
  }

  // ------------------------------------------------------------------ requirements
  function preview(standard: string, inputs: Record<string, number>): RequirementResult {
    try { return calculate(standard, inputs); } catch (e) { throw httpErr(400, (e as Error).message); }
  }
  async function saveRequirement(b: Row, user: string) {
    requireFields(b, ['name', 'standard', 'target_type']);
    if (!['group', 'animal', 'custom'].includes(b.target_type)) throw httpErr(400, 'target_type must be group, animal or custom');
    const std = STANDARDS.find((s) => s.code === b.standard);
    if (!std) throw httpErr(400, 'Unknown standard');
    if (b.target_type === 'group' && !(await db.get('SELECT id FROM mes_groups WHERE code = ?', [b.target_code]))) throw httpErr(400, 'Unknown production group');
    if (b.target_type === 'animal' && !(await db.get('SELECT id FROM mes_animals WHERE reg_id = ?', [b.target_code]))) throw httpErr(400, 'Unknown animal registration ID');
    const result = preview(b.standard, b.inputs || {});
    const species = std.species === '*' ? (b.species || 'Other') : std.species;
    const id = (await db.run('INSERT INTO mes_nutrition_requirements (name, species, standard, target_type, target_code, inputs, results, username, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [String(b.name), species, b.standard, b.target_type, b.target_code || null, JSON.stringify(b.inputs || {}), JSON.stringify(result), user, now()])).lastId;
    await audit({ module: 'MES', action: 'nutrition.requirement', username: user, entity: 'requirement', entityId: id, detail: { standard: b.standard, target: b.target_code } });
    return getRequirement(id!);
  }
  async function getRequirement(id: number) {
    const r = await db.get('SELECT * FROM mes_nutrition_requirements WHERE id = ?', [id]);
    if (!r) throw httpErr(404, 'Requirement not found');
    return Object.assign({}, r, { inputs: JSON.parse(r.inputs), results: JSON.parse(r.results) as RequirementResult });
  }
  async function listRequirements() {
    return (await db.all('SELECT * FROM mes_nutrition_requirements ORDER BY id DESC LIMIT 200')).map((r) => Object.assign({}, r, { inputs: JSON.parse(r.inputs), results: JSON.parse(r.results) }));
  }

  // ------------------------------------------------------------------ formulation
  /** Builds the LP: variables are each ingredient's share of diet dry matter. */
  async function buildProblem(input: FormulationInput) {
    const ids = Array.from(new Set((input.ingredient_ids || []).map(Number))).filter((x) => x > 0);
    if (ids.length < 1) throw httpErr(400, 'Select at least one ingredient');
    const ings: Ingredient[] = [];
    for (const id of ids) {
      const g = await getIngredient(id);
      if (g.status !== 'active') throw httpErr(400, `Ingredient ${g.code} is inactive`);
      ings.push(g);
    }
    let req: Awaited<ReturnType<typeof getRequirement>> | null = null;
    if (input.requirement_id) req = await getRequirement(Number(input.requirement_id));
    const bounds: Bounds = {};
    const merge = (src: Bounds | undefined, tightenOnly: boolean) => {
      for (const [k, b] of Object.entries(src || {})) {
        if (!NUTRIENT_CODES.includes(k)) throw httpErr(400, `Unknown nutrient ${k}`);
        const cur = bounds[k] || {};
        const min = b.min == null || (b.min as unknown) === '' ? undefined : num(b.min, `${k} minimum`, 0);
        const max = b.max == null || (b.max as unknown) === '' ? undefined : num(b.max, `${k} maximum`, 0);
        // A user may add or tighten limits; requirement minimums cannot be lowered.
        bounds[k] = {
          min: min == null ? cur.min : tightenOnly && cur.min != null ? Math.max(cur.min, min) : min,
          max: max == null ? cur.max : cur.max != null ? Math.min(cur.max, max) : max
        };
      }
    };
    if (req) merge(req.results.bounds, false);
    merge(input.bounds, !!req);
    const dmi = input.dmi_kg != null && (input.dmi_kg as unknown) !== '' ? num(input.dmi_kg, 'dmi_kg', 0.05, 40) : req ? req.results.dmi_kg : null;
    if (!dmi) throw httpErr(400, 'Dry-matter intake is required (from a requirement or entered)');

    const rows: LpRow[] = [{ name: 'Total dry matter (100 %)', coef: ings.map(() => 1), lo: 1, hi: 1 }];
    const notes: string[] = [];
    for (const [k, b] of Object.entries(bounds)) {
      if (b.min == null && b.max == null) continue;
      const missing = ings.filter((g) => g.composition[k] == null);
      if (missing.length && b.max != null) throw httpErr(400, `${k} has an upper limit but no value for: ${missing.map((g) => g.code).join(', ')}. Enter the composition or remove the limit.`);
      if (missing.length) notes.push(`${k}: no value for ${missing.map((g) => g.code).join(', ')}; counted as 0 (conservative for a minimum).`);
      const n = NUTRIENTS.find((x) => x.code === k)!;
      rows.push({ name: `${n.name} (${k}, ${n.unit} DM)`, coef: ings.map((g) => g.composition[k] || 0), lo: b.min, hi: b.max });
    }
    const lb: number[] = []; const ub: number[] = [];
    for (const g of ings) {
      const o = (input.inclusion || {})[String(g.id)] || {};
      const lo = Math.max(g.min_inclusion_pct, o.min == null || (o.min as unknown) === '' ? 0 : num(o.min, `${g.code} minimum inclusion`, 0, 100));
      const hiUser = o.max == null || (o.max as unknown) === '' ? 100 : num(o.max, `${g.code} maximum inclusion`, 0, 100);
      if (hiUser > g.max_inclusion_pct && o.max != null) notes.push(`${g.code}: requested maximum ${hiUser} % reduced to the safety limit ${g.max_inclusion_pct} %.`);
      lb.push(lo / 100); ub.push(Math.min(g.max_inclusion_pct, hiUser) / 100);
    }
    // Availability over the planning horizon (kg DM available ÷ kg DM needed).
    const heads = input.head_count ? num(input.head_count, 'head_count', 1, 1e6) : 0;
    const days = input.days ? num(input.days, 'days', 1, 3650) : 0;
    if (heads && days) {
      const totalDm = dmi * heads * days;
      ings.forEach((g, j) => {
        if (g.available_kg == null) return;
        const coef = ings.map((_, i) => (i === j ? 1 : 0));
        rows.push({ name: `${g.code} stock (${g.available_kg} kg as fed)`, coef, hi: (g.available_kg * g.dm_pct / 100) / totalDm });
      });
    }
    const costDm = ings.map((g) => g.price_per_kg / (g.dm_pct / 100)); // price per kg DM
    const problem: LpProblem = { vars: ings.map((g) => g.code), cost: costDm, rows, lb, ub };
    return { problem, ings, bounds, dmi, req, notes, heads, days };
  }

  /** Each limit checked on its own against the total-DM row and inclusion limits. */
  function diagnose(problem: LpProblem) {
    const base = problem.rows.slice(0, 1);
    return problem.rows.slice(1).map((r) => {
      const lo = solveLp({ vars: problem.vars, cost: r.coef, rows: base, lb: problem.lb, ub: problem.ub });
      const hi = solveLp({ vars: problem.vars, cost: r.coef.map((c) => -c), rows: base, lb: problem.lb, ub: problem.ub });
      if (lo.status !== 'optimal' || hi.status !== 'optimal') return { name: r.name, achievable: null, required: { min: r.lo, max: r.hi }, conflict: true };
      const range = { min: round(lo.objective, 4), max: round(-hi.objective, 4) };
      const conflict = (r.lo != null && range.max < r.lo - 1e-9) || (r.hi != null && range.min > r.hi + 1e-9);
      return { name: r.name, achievable: range, required: { min: r.lo, max: r.hi }, conflict };
    });
  }

  async function formulate(input: FormulationInput, user: string) {
    const { problem, ings, bounds, dmi, req, notes, heads, days } = await buildProblem(input);
    const res = solveLp(problem);
    const name = String(input.name || (req ? `Ration for ${req.name}` : 'Ration')).slice(0, 120);
    const stored = { input, bounds, dmi_kg: dmi, problem, notes };
    if (res.status !== 'optimal') {
      const bsInclusion = ings.reduce((s, g, j) => ({ lo: s.lo + problem.lb![j], hi: s.hi + problem.ub![j] }), { lo: 0, hi: 0 });
      const diagnosis = {
        status: res.status,
        message: res.status === 'infeasible'
          ? 'No mix of the selected ingredients meets every hard constraint. Nothing was relaxed: add ingredients, adjust limits, or review the requirement.'
          : 'The problem is unbounded (check the ingredient prices).',
        inclusion_total_pct: { min: round(bsInclusion.lo * 100, 2), max: round(bsInclusion.hi * 100, 2) },
        constraints: diagnose(problem),
        least_infeasible_violations: res.violated
      };
      const id = (await db.run('INSERT INTO mes_feed_optimization_runs (name, requirement_id, status, problem, diagnosis, solver, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [name, req ? req.id : null, res.status, JSON.stringify(stored), JSON.stringify(diagnosis), 'simplex-2phase/lp.ts', user, now()])).lastId;
      await audit({ module: 'MES', level: 'WARN', action: 'nutrition.formulate', username: user, entity: 'formulation', entityId: id, detail: { status: res.status } });
      return getRun(id!);
    }
    // AT-03: independent re-check of the solution against every hard constraint.
    const check = checkSolution(problem, res.x);
    if (!check.ok) throw httpErr(500, 'Solver result failed verification; not stored', { violated: check.violated });
    const asFedTotal = res.x.reduce((s, x, j) => s + x / (ings[j].dm_pct / 100), 0);
    const lines: FormulationLine[] = ings.map((g, j) => {
      const x = res.x[j];
      const kgDm = x * dmi; const kgAf = kgDm / (g.dm_pct / 100);
      return { ingredient_id: g.id, code: g.code, name: g.name, pct_dm: round(x * 100, 3), pct_as_fed: round((x / (g.dm_pct / 100)) / asFedTotal * 100, 3), kg_dm_per_head: round(kgDm, 4), kg_as_fed_per_head: round(kgAf, 4), cost_per_head: round(kgAf * g.price_per_kg, 4) };
    }).filter((l) => l.pct_dm > 0.0005);
    const nutrients: NutrientLine[] = NUTRIENTS.filter((n) => ings.some((g) => g.composition[n.code] != null)).map((n) => {
      const value = res.x.reduce((s, x, j) => s + x * (ings[j].composition[n.code] || 0), 0);
      const b = bounds[n.code] || {};
      return { code: n.code, name: n.name, unit: n.unit, value: round(value, 4), min: b.min, max: b.max, ok: (b.min == null || value >= b.min - 1e-6) && (b.max == null || value <= b.max + 1e-6) };
    });
    const solution = {
      lines, nutrients, dmi_kg: dmi, as_fed_kg_per_head: round(dmi * asFedTotal, 4),
      cost_per_kg_dm: round(res.objective, 4), cost_per_head_day: round(res.objective * dmi, 4),
      dm_pct_of_mix: round(100 / asFedTotal, 3), verification: { ok: true, checked_rows: problem.rows.length, checked_bounds: problem.vars.length * 2 },
      horizon: heads && days ? { head_count: heads, days } : null, iterations: res.iterations
    };
    const id = (await db.run('INSERT INTO mes_feed_optimization_runs (name, requirement_id, status, problem, solution, cost_per_kg_dm, solver, username, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [name, req ? req.id : null, 'optimal', JSON.stringify(stored), JSON.stringify(solution), solution.cost_per_kg_dm, 'simplex-2phase/lp.ts', user, now()])).lastId;
    await audit({ module: 'MES', action: 'nutrition.formulate', username: user, entity: 'formulation', entityId: id, detail: { status: 'optimal', cost_per_kg_dm: solution.cost_per_kg_dm } });
    return getRun(id!);
  }

  async function getRun(id: number) {
    const r = await db.get('SELECT * FROM mes_feed_optimization_runs WHERE id = ?', [id]);
    if (!r) throw httpErr(404, 'Formulation not found');
    return Object.assign({}, r, { problem: JSON.parse(r.problem), solution: r.solution ? JSON.parse(r.solution) : null, diagnosis: r.diagnosis ? JSON.parse(r.diagnosis) : null });
  }
  async function listRuns() {
    return db.all('SELECT id, name, requirement_id, status, cost_per_kg_dm, username, created_at FROM mes_feed_optimization_runs ORDER BY id DESC LIMIT 200');
  }

  // ------------------------------------------------------------------ prescriptions
  async function createPrescription(b: Row, user: string) {
    requireFields(b, ['run_id', 'target_type', 'target_code', 'start_date']);
    if (!isDate(b.start_date)) throw httpErr(400, 'start_date must be YYYY-MM-DD');
    if (b.end_date && (!isDate(b.end_date) || b.end_date < b.start_date)) throw httpErr(400, 'end_date must be a date on or after start_date');
    const run = await getRun(Number(b.run_id));
    if (run.status !== 'optimal') throw httpErr(400, 'Only an optimal (feasible, verified) formulation can be prescribed');
    let heads: number;
    if (b.target_type === 'group') {
      if (!(await db.get('SELECT id FROM mes_groups WHERE code = ?', [b.target_code]))) throw httpErr(400, 'Unknown production group');
      const live = Number((await db.get(`SELECT COUNT(*) AS c FROM mes_animals WHERE ${LIVE} AND group_code = ?`, [b.target_code]))!.c);
      heads = b.head_count ? num(b.head_count, 'head_count', 1, 1e6) : live;
      if (!heads) throw httpErr(400, 'The group has no live animals; enter a head count');
    } else if (b.target_type === 'animal') {
      const a = await db.get(`SELECT id FROM mes_animals WHERE reg_id = ? AND ${LIVE}`, [b.target_code]);
      if (!a) throw httpErr(400, 'Unknown or inactive animal');
      heads = 1;
    } else throw httpErr(400, 'target_type must be group or animal');
    const batches = b.batches_per_day ? Math.round(num(b.batches_per_day, 'batches_per_day', 1, 24)) : 1;
    const mixer = b.mixer_capacity_kg ? num(b.mixer_capacity_kg, 'mixer_capacity_kg', 1, 1e6) : Number(settings.get('mixer_capacity_kg')) || DEFAULT_MIXER_KG;
    const batchKg = round(run.solution.as_fed_kg_per_head * heads / batches, 2);
    // NUT-04: equipment safety limit.
    if (batchKg > mixer) throw httpErr(400, `Batch of ${batchKg} kg exceeds the mixer capacity of ${mixer} kg: use at least ${Math.ceil(run.solution.as_fed_kg_per_head * heads / mixer)} batches per day`);
    const code = `RX-${today().replace(/-/g, '')}-${String(Number((await db.get('SELECT COUNT(*) AS c FROM mes_feed_prescriptions'))!.c) + 1).padStart(4, '0')}`;
    const id = (await db.run(`INSERT INTO mes_feed_prescriptions (code, run_id, target_type, target_code, head_count, dmi_kg_per_head, batches_per_day, batch_kg_as_fed, mixer_capacity_kg, start_date, end_date, status, prescribed_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [code, run.id, b.target_type, b.target_code, heads, run.solution.dmi_kg, batches, batchKg, mixer, b.start_date, b.end_date || null, 'draft', user, now()])).lastId;
    await audit({ module: 'MES', action: 'nutrition.prescribe', username: user, entity: 'prescription', entityId: code, detail: { run: run.id, target: b.target_code, heads, batchKg } });
    return getPrescription(id!);
  }
  async function getPrescription(id: number) {
    const p = await db.get('SELECT * FROM mes_feed_prescriptions WHERE id = ?', [id]);
    if (!p) throw httpErr(404, 'Prescription not found');
    return Object.assign({}, p, { run: await getRun(p.run_id) });
  }
  async function listPrescriptions(status?: string) {
    return status ? db.all('SELECT * FROM mes_feed_prescriptions WHERE status = ? ORDER BY id DESC', [status])
      : db.all('SELECT * FROM mes_feed_prescriptions ORDER BY id DESC LIMIT 200');
  }
  /** NUT-04: approval by a nutrition specialist who did not write the prescription. */
  async function review(id: number, decision: string, note: string | undefined, user: SessionUser) {
    if (!['approve', 'reject'].includes(decision)) throw httpErr(400, 'decision must be approve or reject');
    if (!hasSpecialty(user, 'nutrition')) throw httpErr(403, 'Only a user with the nutrition specialty can review prescriptions');
    const p = await getPrescription(id);
    if (p.status !== 'draft') throw httpErr(400, `Prescription is already ${p.status}`);
    if (p.prescribed_by === user.username) throw httpErr(403, 'A prescription must be reviewed by someone other than its author');
    if (decision === 'reject' && !note) throw httpErr(400, 'A reason is required to reject');
    await db.tx(async (h) => {
      if (decision === 'approve') {
        await h.run("UPDATE mes_feed_prescriptions SET status = 'superseded' WHERE status = 'approved' AND target_type = ? AND target_code = ?", [p.target_type, p.target_code]);
      }
      await h.run('UPDATE mes_feed_prescriptions SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?',
        [decision === 'approve' ? 'approved' : 'rejected', user.username, now(), note || null, id]);
    });
    await audit({ module: 'MES', level: decision === 'approve' ? 'INFO' : 'WARN', action: `nutrition.${decision}`, username: user.username, entity: 'prescription', entityId: p.code, detail: { note } });
    return getPrescription(id);
  }

  async function summary() {
    const count = async (sql: string) => Number((await db.get(sql))!.c);
    return {
      ingredients: await count("SELECT COUNT(*) AS c FROM mes_feed_ingredients WHERE status = 'active'"),
      requirements: await count('SELECT COUNT(*) AS c FROM mes_nutrition_requirements'),
      runs: await count('SELECT COUNT(*) AS c FROM mes_feed_optimization_runs'),
      infeasible_runs: await count("SELECT COUNT(*) AS c FROM mes_feed_optimization_runs WHERE status <> 'optimal'"),
      pending_review: await count("SELECT COUNT(*) AS c FROM mes_feed_prescriptions WHERE status = 'draft'"),
      approved: await count("SELECT COUNT(*) AS c FROM mes_feed_prescriptions WHERE status = 'approved'")
    };
  }

  const meta = () => ({ nutrients: NUTRIENTS, standards: STANDARDS, categories: INGREDIENT_CATEGORIES, mixer_capacity_kg: Number(settings.get('mixer_capacity_kg')) || DEFAULT_MIXER_KG });

  return { meta, summary, listIngredients, getIngredient, saveIngredient, preview, saveRequirement, getRequirement, listRequirements, formulate, getRun, listRuns, createPrescription, getPrescription, listPrescriptions, review };
}
export type NutritionService = ReturnType<typeof createNutritionService>;
