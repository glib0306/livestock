// Mating optimization (SRS §7 BRD-01..04; AT-05).
//
// Hard constraints (a pair that breaks one is never proposed):
//   * same species; the dam is a live female in a Seed Female group
//   * the sire is a live male in a Seed Male group (natural service, capacity per sire),
//     or any male with frozen semen in stock (AI, capacity = doses), e.g. a culled sire
//   * offspring inbreeding F = kinship(sire, dam) ≤ the limit
//   * the parents never share a recessive defect where neither is tested clear
//   * a sire is used at most its capacity; a dam gets exactly one main sire
// Among feasible pairs the plan serves as many dams as possible, then maximises the total
// score (normalised weighted sum of offspring merit, low inbreeding and low cost) with an
// exact min-cost-flow assignment (flow.ts). The result is re-checked against every hard
// constraint before it is stored. Each served dam also gets an auxiliary (backup) sire.
// A plan becomes usable only after a breeding specialist other than the planner approves.
import type { DomainDb, Row } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { SessionUser } from '../../server/src/core/auth';
import { hasSpecialty } from '../../server/src/core/auth';
import { now, today, httpErr, requireFields } from '../../server/src/core/util';
import { PedigreeCalc, PedNode } from './pedigree-core';
import { maxScoreAssignment, AssignmentEdge } from './flow';
import type { GeneticsService } from './genetics';
import { TRAITS } from './genetics';

export interface MatingInput {
  name?: string;
  species: string;
  dams?: (string | number)[];
  dam_group?: string;
  sires?: (string | number)[];
  index_id?: number | null;
  trait?: string | null;
  max_offspring_f?: number;
  sire_capacity?: number;
  capacities?: Record<string, number>;
  weights?: { genetic?: number; inbreeding?: number; cost?: number };
}
interface Candidate { id: number; reg_id: string; sex: string; species: string; status: string; is_pedigree_only: number; group_type: string | null }
interface SireCand extends Candidate { mode: 'natural' | 'semen'; capacity: number; dose_cost: number; doses: number }
interface Pair { d: number; s: number; f: number; merit: number; cost: number; score: number }

const round = (v: number, d = 4) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };
export const DEFAULT_MAX_F = 0.0625;
export const DEFAULT_SIRE_CAPACITY = 25;
const MAX_DAMS = 3000;

export function createMatingService({ db, audit, genetics }: { db: DomainDb; audit: AuditFn; genetics: GeneticsService }) {
  const animalSql = `SELECT a.id, a.reg_id, a.sex, a.species, a.status, a.is_pedigree_only, a.sire_id, a.dam_id, g.group_type
    FROM mes_animals a LEFT JOIN mes_groups g ON g.code = a.group_code`;

  async function resolveList(refs: (string | number)[]): Promise<{ found: Row[]; missing: string[] }> {
    const found: Row[] = []; const missing: string[] = [];
    for (const ref of refs) {
      const r = /^\d+$/.test(String(ref)) && Number(ref) < 1e9
        ? await db.get(`${animalSql} WHERE a.id = ?`, [Number(ref)])
        : await db.get(`${animalSql} WHERE a.reg_id = ?`, [String(ref).trim()]);
      if (r) found.push(r); else missing.push(String(ref));
    }
    return { found, missing };
  }

  const damProblem = (a: Row, species: string): string | null => {
    if (a.species !== species) return `species is ${a.species}`;
    if (a.sex !== 'F') return 'not a female';
    if (a.is_pedigree_only) return 'pedigree-only record';
    if (a.status !== 'active') return `status is ${a.status}`;
    if (a.group_type !== 'Seed Female') return 'not in a Seed Female group';
    return null;
  };

  async function plan(input: MatingInput, user: string) {
    requireFields(input as unknown as Row, ['species']);
    const species = String(input.species);
    const maxF = input.max_offspring_f == null ? DEFAULT_MAX_F : Number(input.max_offspring_f);
    if (!(maxF >= 0 && maxF <= 0.5)) throw httpErr(400, 'max_offspring_f must be between 0 and 0.5');
    const defCap = input.sire_capacity == null ? DEFAULT_SIRE_CAPACITY : Math.round(Number(input.sire_capacity));
    if (!(defCap >= 1 && defCap <= 10000)) throw httpErr(400, 'sire_capacity must be between 1 and 10000');
    const w0 = Object.assign({ genetic: 0.6, inbreeding: 0.3, cost: 0.1 }, input.weights || {});
    for (const [k, v] of Object.entries(w0)) if (!(Number(v) >= 0)) throw httpErr(400, `weight ${k} must be ≥ 0`);
    const wSum = Number(w0.genetic) + Number(w0.inbreeding) + Number(w0.cost);
    if (!(wSum > 0)) throw httpErr(400, 'At least one score weight must be positive');
    const weights = { genetic: Number(w0.genetic) / wSum, inbreeding: Number(w0.inbreeding) / wSum, cost: Number(w0.cost) / wSum };

    // ---- merit source
    let meritOf: (id: number) => number | null = () => null;
    let meritLabel = 'none';
    if (input.index_id) {
      const ix = await genetics.getIndex(Number(input.index_id));
      if (ix.species !== species) throw httpErr(400, `Index ${ix.code} is for ${ix.species}`);
      const vals = await genetics.indexValues(ix);
      meritOf = (id) => { const v = vals.get(id); return v && v.missing.length < Object.keys(ix.weights).length ? v.index : null; };
      meritLabel = `index ${ix.code}`;
    } else if (input.trait) {
      const t = TRAITS.find((x) => x.code === input.trait);
      if (!t) throw httpErr(400, 'Unknown trait');
      const e = await genetics.currentEbvs([t.code]);
      if (!e.size) throw httpErr(400, `There is no current evaluation for ${t.name}`);
      meritOf = (id) => { const v = e.get(id) && e.get(id)!.get(t.code); return v ? (t.higher_is_better ? v.ebv : -v.ebv) : null; };
      meritLabel = `EBV ${t.code}${t.higher_is_better ? '' : ' (lower is better)'}`;
    }

    // ---- dams
    const excludedDams: Row[] = []; let damRows: Row[];
    if (input.dams && input.dams.length) {
      const r = await resolveList(input.dams);
      r.missing.forEach((m) => excludedDams.push({ reg_id: m, reason: 'not found' }));
      damRows = r.found;
    } else if (input.dam_group) {
      damRows = await db.all(`${animalSql} WHERE a.group_code = ? AND a.status = 'active' AND a.is_pedigree_only = 0`, [input.dam_group]);
      if (!damRows.length) throw httpErr(400, `Group ${input.dam_group} has no live animals`);
    } else {
      damRows = await db.all(`${animalSql} WHERE a.species = ? AND a.sex = 'F' AND a.status = 'active' AND a.is_pedigree_only = 0 AND g.group_type = 'Seed Female'`, [species]);
    }
    const dams: Candidate[] = [];
    const seenD = new Set<number>();
    for (const a of damRows) {
      if (seenD.has(a.id)) continue; seenD.add(a.id);
      const p = damProblem(a, species);
      if (p) excludedDams.push({ reg_id: a.reg_id, reason: p }); else dams.push(a as Candidate);
    }
    if (!dams.length) throw httpErr(400, 'No eligible dams (live females in a Seed Female group of this species)', { excluded: excludedDams });
    if (dams.length > MAX_DAMS) throw httpErr(400, `At most ${MAX_DAMS} dams per plan; split the herd by group`);

    // ---- sires
    const semen = await db.all('SELECT sire_id, SUM(doses) AS doses, MIN(cost_per_dose) AS cost FROM mes_semen_stock WHERE doses > 0 GROUP BY sire_id');
    const semenBy = new Map(semen.map((s): [number, Row] => [s.sire_id, s]));
    let sireRows: Row[];
    const excludedSires: Row[] = [];
    if (input.sires && input.sires.length) {
      const r = await resolveList(input.sires);
      r.missing.forEach((m) => excludedSires.push({ reg_id: m, reason: 'not found' }));
      sireRows = r.found;
    } else {
      sireRows = await db.all(`${animalSql} WHERE a.species = ? AND a.sex = 'M' AND a.status <> 'merged' AND ((a.status = 'active' AND a.is_pedigree_only = 0 AND g.group_type = 'Seed Male')
        OR a.id IN (SELECT sire_id FROM mes_semen_stock WHERE doses > 0))`, [species]);
    }
    const sires: SireCand[] = []; const seenS = new Set<number>();
    for (const a of sireRows) {
      if (seenS.has(a.id)) continue; seenS.add(a.id);
      const cap = input.capacities && input.capacities[a.reg_id] != null ? Math.round(Number(input.capacities[a.reg_id])) : defCap;
      const st = semenBy.get(a.id);
      let reason: string | null = null; let mode: 'natural' | 'semen' | null = null;
      if (a.species !== species) reason = `species is ${a.species}`;
      else if (a.sex !== 'M') reason = 'not a male';
      else if (a.status === 'active' && !a.is_pedigree_only && a.group_type === 'Seed Male') mode = 'natural';
      else if (st && Number(st.doses) > 0 && a.status !== 'merged') mode = 'semen';
      else reason = a.status !== 'active' ? `status is ${a.status} and no semen in stock` : 'not in a Seed Male group and no semen in stock';
      if (!reason && !(cap >= 0)) reason = 'invalid capacity';
      if (reason || !mode) { excludedSires.push({ reg_id: a.reg_id, reason }); continue; }
      const capacity = mode === 'semen' ? Math.min(cap, Number(st!.doses)) : cap;
      sires.push(Object.assign({}, a as Candidate, { mode, capacity, doses: st ? Number(st.doses) : 0, dose_cost: mode === 'semen' ? Number(st!.cost) || 0 : 0 }));
    }
    if (!sires.length) throw httpErr(400, 'No eligible sires (Seed Male group, or semen in stock)', { excluded: excludedSires });

    // ---- pedigree and defects
    const pedRows = await db.all("SELECT id, sire_id, dam_id FROM mes_animals WHERE status <> 'merged'");
    const ped = new PedigreeCalc(pedRows.map((r): PedNode => ({ id: r.id, sire_id: r.sire_id || null, dam_id: r.dam_id || null })));
    const defects = await db.all("SELECT animal_id, defect, status FROM mes_genetic_defects WHERE status <> 'clear'");
    const risky = new Map<number, Set<string>>();
    defects.forEach((d) => { if (!risky.has(d.animal_id)) risky.set(d.animal_id, new Set()); risky.get(d.animal_id)!.add(d.defect); });
    const sharedDefect = (a: number, b: number): string | null => {
      const x = risky.get(a); const y = risky.get(b);
      if (!x || !y) return null;
      for (const d of x) if (y.has(d)) return d;
      return null;
    };

    // ---- feasible pairs
    const forbidden = { inbreeding: 0, defect: 0 };
    const pairs: Pair[] = [];
    const damHasFeasible = new Array(dams.length).fill(false);
    const damBlock: string[][] = dams.map(() => []);
    dams.forEach((d, i) => {
      sires.forEach((s, j) => {
        const f = ped.kinship(s.id, d.id);
        if (f > maxF + 1e-12) { forbidden.inbreeding++; damBlock[i].push('inbreeding'); return; }
        if (sharedDefect(s.id, d.id)) { forbidden.defect++; damBlock[i].push('defect'); return; }
        const ms = meritOf(s.id); const md = meritOf(d.id);
        const merit = ((ms == null ? 0 : ms) + (md == null ? 0 : md)) / 2;
        pairs.push({ d: i, s: j, f, merit, cost: s.dose_cost, score: 0 });
        damHasFeasible[i] = true;
      });
    });
    const range = (xs: number[]) => (xs.length ? { lo: Math.min(...xs), hi: Math.max(...xs) } : { lo: 0, hi: 0 });
    const mR = range(pairs.map((p) => p.merit)); const cR = range(pairs.map((p) => p.cost));
    pairs.forEach((p) => {
      const g = mR.hi > mR.lo ? (p.merit - mR.lo) / (mR.hi - mR.lo) : 1;
      const fi = maxF > 0 ? 1 - p.f / maxF : 1;
      const c = cR.hi > cR.lo ? 1 - (p.cost - cR.lo) / (cR.hi - cR.lo) : 1;
      p.score = round(100 * (weights.genetic * g + weights.inbreeding * fi + weights.cost * c), 6);
    });

    // ---- optimal assignment
    const edges: AssignmentEdge[] = pairs.map((p) => ({ left: p.d, right: p.s, score: p.score }));
    const sol = maxScoreAssignment(dams.length, sires.map((s) => s.capacity), edges);
    const pairOf = new Map(pairs.map((p): [string, Pair] => [`${p.d}|${p.s}`, p]));
    const main = sol.pairs.map((a) => pairOf.get(`${a.left}|${a.right}`)!);
    const servedDam = new Set(main.map((p) => p.d));
    const aux: Pair[] = [];
    for (const m of main) {
      let best: Pair | null = null;
      for (const p of pairs) if (p.d === m.d && p.s !== m.s && (!best || p.score > best.score)) best = p;
      if (best) aux.push(best);
    }
    const unassigned = dams.map((d, i) => ({ d, i })).filter((x) => !servedDam.has(x.i)).map(({ d, i }) => ({
      reg_id: d.reg_id,
      reason: damHasFeasible[i] ? 'all compatible sires are at capacity'
        : `no compatible sire (${Array.from(new Set(damBlock[i])).map((b) => (b === 'inbreeding' ? `offspring F > ${maxF}` : 'shared recessive defect')).join(', ') || 'none available'})`
    }));

    // ---- independent re-check of every hard constraint (AT-05)
    const load = new Array(sires.length).fill(0);
    const violations: string[] = [];
    const damSeen = new Set<number>();
    for (const p of main) {
      const d = dams[p.d]; const s = sires[p.s];
      load[p.s]++;
      if (damSeen.has(p.d)) violations.push(`${d.reg_id} has two main sires`);
      damSeen.add(p.d);
      if (d.species !== species || s.species !== species) violations.push(`${d.reg_id} × ${s.reg_id}: species`);
      if (damProblem(d, species)) violations.push(`${d.reg_id}: dam not eligible`);
      if (ped.kinship(s.id, d.id) > maxF + 1e-12) violations.push(`${d.reg_id} × ${s.reg_id}: offspring F above limit`);
      if (sharedDefect(s.id, d.id)) violations.push(`${d.reg_id} × ${s.reg_id}: shared defect`);
    }
    sires.forEach((s, j) => { if (load[j] > s.capacity) violations.push(`${s.reg_id} used ${load[j]} times (capacity ${s.capacity})`); });
    if (violations.length) throw httpErr(500, 'Mating plan failed verification; not stored', { violations });
    const checks = [
      { item: 'Every pair is the same species', result: 'passed' },
      { item: 'Dams are live females in Seed Female groups', result: 'passed' },
      { item: 'Sires are Seed Male or have semen in stock', result: 'passed' },
      { item: `Offspring inbreeding ≤ ${maxF}`, result: 'passed' },
      { item: 'No shared recessive defect', result: 'passed' },
      { item: 'Sire capacity and semen doses respected', result: 'passed' },
      { item: 'Each dam has at most one main sire', result: 'passed' },
      { item: 'Dams served', result: unassigned.length ? 'warning' : 'passed', note: `${main.length} of ${dams.length}` }
    ];
    const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
    const stats = {
      dams: dams.length, sires: sires.length, assigned: main.length, unassigned: unassigned.length,
      pairs_considered: dams.length * sires.length, pairs_feasible: pairs.length, forbidden,
      mean_offspring_f: round(mean(main.map((p) => p.f)), 5), max_offspring_f: round(Math.max(0, ...main.map((p) => p.f)), 5),
      mean_expected_merit: round(mean(main.map((p) => p.merit)), 4), total_semen_cost: round(main.reduce((s, p) => s + p.cost, 0), 2),
      total_score: round(sol.total, 3), mean_score: round(mean(main.map((p) => p.score)), 3)
    };
    const sireLoad = sires.map((s, j) => ({ reg_id: s.reg_id, mode: s.mode, capacity: s.capacity, used: load[j], doses: s.doses, merit: meritOf(s.id) }));
    const params = { species, max_offspring_f: maxF, sire_capacity: defCap, capacities: input.capacities || {}, weights, merit: meritLabel, index_id: input.index_id || null, trait: input.trait || null, dams: input.dams || null, dam_group: input.dam_group || null, sires: input.sires || null };
    const result = { stats, checks, unassigned, excluded: { dams: excludedDams, sires: excludedSires }, sire_load: sireLoad, solver: 'min-cost-flow/flow.ts (exact)' };

    const n = Number((await db.get('SELECT COUNT(*) AS c FROM mes_mating_scenarios'))!.c) + 1;
    const code = `MS-${today().replace(/-/g, '')}-${String(n).padStart(3, '0')}`;
    const name = String(input.name || `${species} mating plan`).slice(0, 120);
    const id = await db.tx(async (h) => {
      const sid = (await h.run('INSERT INTO mes_mating_scenarios (code, name, params, result, status, planned_by, created_at) VALUES (?,?,?,?,?,?,?)',
        [code, name, JSON.stringify(params), JSON.stringify(result), 'draft', user, now()])).lastId!;
      const ins = (p: Pair, role: string) => h.run('INSERT INTO mes_mating_assignments (scenario_id, dam_id, sire_id, role, use_semen, score, offspring_f, expected_index, cost) VALUES (?,?,?,?,?,?,?,?,?)',
        [sid, dams[p.d].id, sires[p.s].id, role, sires[p.s].mode === 'semen' ? 1 : 0, round(p.score, 4), round(p.f, 6), meritLabel === 'none' ? null : round(p.merit, 4), p.cost]);
      for (const p of main) await ins(p, 'main');
      for (const p of aux) await ins(p, 'auxiliary');
      return sid;
    });
    await audit({ module: 'MES', action: 'mating.plan', username: user, entity: 'mating', entityId: code, detail: { assigned: main.length, unassigned: unassigned.length, maxF } });
    return getScenario(id);
  }

  async function getScenario(id: number) {
    const s = await db.get('SELECT * FROM mes_mating_scenarios WHERE id = ?', [id]);
    if (!s) throw httpErr(404, 'Mating plan not found');
    const assignments = await db.all(`SELECT m.*, d.reg_id AS dam_reg_id, s.reg_id AS sire_reg_id FROM mes_mating_assignments m
      JOIN mes_animals d ON d.id = m.dam_id JOIN mes_animals s ON s.id = m.sire_id WHERE m.scenario_id = ? ORDER BY d.reg_id, m.role DESC`, [id]);
    return Object.assign({}, s, { params: JSON.parse(s.params), result: JSON.parse(s.result), assignments });
  }
  async function listScenarios() {
    const rows = await db.all('SELECT id, code, name, status, planned_by, reviewed_by, reviewed_at, created_at, result FROM mes_mating_scenarios ORDER BY id DESC LIMIT 200');
    return rows.map((r) => { const res = JSON.parse(r.result); delete r.result; return Object.assign(r, { stats: res.stats }); });
  }

  async function review(id: number, decision: string, note: string | undefined, user: SessionUser) {
    if (!['approve', 'reject'].includes(decision)) throw httpErr(400, 'decision must be approve or reject');
    if (!hasSpecialty(user, 'breeding')) throw httpErr(403, 'Only a user with the breeding specialty can review mating plans');
    const sc = await getScenario(id);
    if (sc.status !== 'draft') throw httpErr(400, `Mating plan is already ${sc.status}`);
    if (sc.planned_by === user.username) throw httpErr(403, 'A mating plan must be reviewed by someone other than its planner');
    if (decision === 'reject' && !note) throw httpErr(400, 'A reason is required to reject');
    if (decision === 'approve') {
      // The herd may have changed since planning: re-check animals and semen before approving.
      const problems: string[] = [];
      const main = sc.assignments.filter((a: Row) => a.role === 'main');
      const semenUse = new Map<number, number>();
      for (const a of main) {
        const d = await db.get(`${animalSql} WHERE a.id = ?`, [a.dam_id]);
        const p = d && damProblem(d, sc.params.species);
        if (!d || p) problems.push(`dam ${a.dam_reg_id}: ${p || 'missing'}`);
        if (a.use_semen) semenUse.set(a.sire_id, (semenUse.get(a.sire_id) || 0) + 1);
        else {
          const s = await db.get(`${animalSql} WHERE a.id = ?`, [a.sire_id]);
          if (!s || s.status !== 'active' || s.group_type !== 'Seed Male') problems.push(`sire ${a.sire_reg_id} is no longer an active Seed Male`);
        }
      }
      for (const [sid, n] of semenUse) {
        const st = await db.get('SELECT COALESCE(SUM(doses), 0) AS d FROM mes_semen_stock WHERE sire_id = ?', [sid]);
        if (Number(st!.d) < n) problems.push(`sire ${main.find((a: Row) => a.sire_id === sid)!.sire_reg_id}: ${n} doses needed, ${st!.d} in stock`);
      }
      if (problems.length) throw httpErr(409, 'The plan is out of date; re-plan before approving', { problems: Array.from(new Set(problems)) });
    }
    await db.run('UPDATE mes_mating_scenarios SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?',
      [decision === 'approve' ? 'approved' : 'rejected', user.username, now(), note || null, id]);
    await audit({ module: 'MES', level: decision === 'approve' ? 'INFO' : 'WARN', action: `mating.${decision}`, username: user.username, entity: 'mating', entityId: sc.code, detail: { note } });
    return getScenario(id);
  }

  return { plan, getScenario, listScenarios, review };
}
export type MatingService = ReturnType<typeof createMatingService>;
