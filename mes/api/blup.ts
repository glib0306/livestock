// Pedigree BLUP animal model (GEN-01 baseline and fallback).
//
//   y = Xb + Za + e,  a ~ N(0, A·σa²),  e ~ N(0, I·σe²),  λ = σe²/σa² = (1 − h²)/h²
//   Mixed model equations:  [X'X  X'Z; Z'X  Z'Z + λA⁻¹] [b; a] = [X'y; Z'y]
//
// b holds one effect per contemporary group (animals managed and measured together).
// A⁻¹ is built directly with Henderson's rules, accounting for parental inbreeding
// (Quaas 1976). The system is solved by preconditioned conjugate gradients.
// Reliability = 1 − λ·C^aa_ii, from the exact inverse when the system is small enough,
// otherwise from a standard approximation (recorded with the result).
import { PedigreeCalc, PedNode } from './pedigree-core';

export interface BlupAnimal { id: number; sire_id: number | null; dam_id: number | null }
export interface BlupRecord { animal_id: number; group: string; value: number }
export interface BlupOptions {
  heritability: number; exactLimit?: number; tolerance?: number; maxIter?: number;
  /** Extra animals to predict without records (e.g. masked validation animals). */
  include?: number[];
}
export interface BlupSolution {
  ebv: Map<number, { ebv: number; reliability: number; records: number; progeny: number }>;
  groups: Map<string, number>;
  phenotypic_variance: number;
  reliability_method: 'exact' | 'approximate';
  iterations: number;
  n_animals: number;
}

type SparseRow = Map<number, number>;
const add = (m: SparseRow[], i: number, j: number, v: number) => { m[i].set(j, (m[i].get(j) || 0) + v); };

export function solveBlup(all: Map<number, BlupAnimal>, records: BlupRecord[], opts: BlupOptions): BlupSolution {
  const h2 = opts.heritability;
  if (!(h2 > 0 && h2 < 1)) throw new Error('Heritability must be between 0 and 1 (exclusive)');
  if (!records.length) throw new Error('No phenotype records');
  const lambda = (1 - h2) / h2;

  // Animals in the model: recorded animals and all their known ancestors.
  const inModel = new Set<number>();
  const stack = records.map((r) => r.animal_id).concat(opts.include || []);
  while (stack.length) {
    const id = stack.pop()!;
    if (inModel.has(id) || !all.has(id)) continue;
    inModel.add(id);
    const a = all.get(id)!;
    if (a.sire_id) stack.push(a.sire_id);
    if (a.dam_id) stack.push(a.dam_id);
  }
  const ids = Array.from(inModel).sort((x, y) => x - y);
  const aIndex = new Map(ids.map((id, i) => [id, i]));
  const groupNames = Array.from(new Set(records.map((r) => r.group))).sort();
  const gIndex = new Map(groupNames.map((g, i) => [g, i]));
  const nG = groupNames.length; const nA = ids.length; const N = nG + nA;

  const nodes: PedNode[] = ids.map((id) => {
    const a = all.get(id)!;
    return { id, sire_id: a.sire_id && inModel.has(a.sire_id) ? a.sire_id : null, dam_id: a.dam_id && inModel.has(a.dam_id) ? a.dam_id : null };
  });
  const ped = new PedigreeCalc(nodes);
  const F = (id: number | null | undefined) => (id == null ? 0 : ped.inbreeding(id));

  // Left-hand side (symmetric, stored in full) and right-hand side.
  const M: SparseRow[] = Array.from({ length: N }, () => new Map());
  const rhs = new Array(N).fill(0);
  const nRec = new Array(nA).fill(0);
  for (const r of records) {
    const g = gIndex.get(r.group)!; const a = nG + aIndex.get(r.animal_id)!;
    add(M, g, g, 1); add(M, g, a, 1); add(M, a, g, 1); add(M, a, a, 1);
    rhs[g] += r.value; rhs[a] += r.value;
    nRec[a - nG]++;
  }
  // λ·A⁻¹ by Henderson's rules with inbreeding.
  const progeny = new Array(nA).fill(0);
  for (const n of nodes) {
    const i = aIndex.get(n.id)!;
    const s = n.sire_id != null ? aIndex.get(n.sire_id)! : -1;
    const d = n.dam_id != null ? aIndex.get(n.dam_id)! : -1;
    let delta: number;
    if (s >= 0 && d >= 0) delta = 1 / (0.5 - 0.25 * (F(n.sire_id) + F(n.dam_id)));
    else if (s >= 0) delta = 1 / (0.75 - 0.25 * F(n.sire_id));
    else if (d >= 0) delta = 1 / (0.75 - 0.25 * F(n.dam_id));
    else delta = 1;
    const k = [i, s, d];
    const w = [1, -0.5, -0.5];
    for (let p = 0; p < 3; p++) {
      if (k[p] < 0) continue;
      for (let q = 0; q < 3; q++) {
        if (k[q] < 0) continue;
        add(M, nG + k[p], nG + k[q], lambda * delta * w[p] * w[q]);
      }
    }
    if (s >= 0) progeny[s]++;
    if (d >= 0) progeny[d]++;
  }

  // Preconditioned conjugate gradients (Jacobi preconditioner).
  const rows = M.map((m) => Array.from(m.entries()));
  const mul = (x: number[]) => rows.map((r) => r.reduce((acc, [j, v]) => acc + v * x[j], 0));
  const diag = M.map((m, i) => m.get(i) || 1);
  const x = new Array(N).fill(0);
  let r = rhs.slice();
  let z = r.map((v, i) => v / diag[i]);
  let p = z.slice();
  let rz = r.reduce((acc, v, i) => acc + v * z[i], 0);
  const norm0 = Math.sqrt(rhs.reduce((acc, v) => acc + v * v, 0)) || 1;
  const tol = opts.tolerance || 1e-10; const maxIter = opts.maxIter || Math.max(1000, 5 * N);
  let it = 0;
  for (; it < maxIter; it++) {
    const Ap = mul(p);
    const alpha = rz / p.reduce((acc, v, i) => acc + v * Ap[i], 0);
    for (let i = 0; i < N; i++) { x[i] += alpha * p[i]; r[i] -= alpha * Ap[i]; }
    if (Math.sqrt(r.reduce((acc, v) => acc + v * v, 0)) / norm0 < tol) { it++; break; }
    z = r.map((v, i) => v / diag[i]);
    const rzNew = r.reduce((acc, v, i) => acc + v * z[i], 0);
    const beta = rzNew / rz; rz = rzNew;
    for (let i = 0; i < N; i++) p[i] = z[i] + beta * p[i];
  }
  r = []; // free

  // Reliabilities.
  let method: 'exact' | 'approximate' = 'approximate';
  const rel = new Array(nA).fill(0);
  if (N <= (opts.exactLimit == null ? 2000 : opts.exactLimit)) {
    method = 'exact';
    const cInvDiag = inverseDiagonal(M, N);
    for (let i = 0; i < nA; i++) rel[i] = clamp01(1 - lambda * cInvDiag[nG + i]);
  } else {
    // Large systems: combine the textbook reliabilities of own records (repeatability
    // taken as h²) and of a progeny test, discounted for estimating the contemporary
    // group from few records. Labelled 'approximate'; it tends to overstate reliability.
    const k = (4 - h2) / h2;
    const cgSize = new Map<string, number>();
    for (const rec of records) cgSize.set(rec.group, (cgSize.get(rec.group) || 0) + 1);
    const cgFactor = new Array(nA).fill(1);
    for (const rec of records) { const i = aIndex.get(rec.animal_id)!; cgFactor[i] = Math.min(cgFactor[i], 1 - 1 / cgSize.get(rec.group)!); }
    for (let i = 0; i < nA; i++) {
      const n = nRec[i]; const pr = progeny[i];
      const own = n ? ((n * h2) / (1 + (n - 1) * h2)) * cgFactor[i] : 0;
      const prog = pr ? pr / (pr + k) : 0;
      rel[i] = clamp01(1 - (1 - own) * (1 - prog));
    }
  }

  const values = records.map((x2) => x2.value);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const vp = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(values.length - 1, 1);
  const ebv = new Map<number, { ebv: number; reliability: number; records: number; progeny: number }>();
  ids.forEach((id, i) => ebv.set(id, { ebv: x[nG + i], reliability: rel[i], records: nRec[i], progeny: progeny[i] }));
  const groups = new Map(groupNames.map((g, i) => [g, x[i]]));
  return { ebv, groups, phenotypic_variance: vp, reliability_method: method, iterations: it, n_animals: nA };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Diagonal of the inverse of a symmetric positive-definite matrix via dense Cholesky. */
function inverseDiagonal(M: SparseRow[], N: number): number[] {
  const L: Float64Array[] = Array.from({ length: N }, () => new Float64Array(N));
  for (let i = 0; i < N; i++) for (const [j, v] of M[i]) L[i][j] = v;
  for (let j = 0; j < N; j++) {
    const Lj = L[j];
    let s = Lj[j];
    for (let k = 0; k < j; k++) s -= Lj[k] * Lj[k];
    if (s <= 0) throw new Error('Mixed model equations are not positive definite');
    const d = Math.sqrt(s); Lj[j] = d;
    for (let i = j + 1; i < N; i++) {
      const Li = L[i];
      let t = Li[j];
      for (let k = 0; k < j; k++) t -= Li[k] * Lj[k];
      Li[j] = t / d;
    }
    for (let k = j + 1; k < N; k++) Lj[k] = 0; // keep only the lower triangle
  }
  // inv(M) = inv(L)' inv(L); diag = column sums of squares of inv(L).
  const out = new Array(N).fill(0);
  const col = new Float64Array(N);
  for (let c = 0; c < N; c++) {
    col.fill(0);
    for (let i = c; i < N; i++) {
      let s = i === c ? 1 : 0;
      const Li = L[i];
      for (let k = c; k < i; k++) s -= Li[k] * col[k];
      col[i] = s / Li[i];
    }
    let acc = 0;
    for (let i = c; i < N; i++) acc += col[i] * col[i];
    out[c] = acc;
  }
  return out;
}

/** Pearson correlation and regression slope of y on x. */
export function corrSlope(x: number[], y: number[]): { r: number; slope: number; n: number } {
  const n = x.length;
  if (n < 3) return { r: NaN, slope: NaN, n };
  const mx = x.reduce((a, b) => a + b, 0) / n; const my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0; let sxx = 0; let syy = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
  return { r: sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN, slope: sxx ? sxy / sxx : NaN, n };
}
