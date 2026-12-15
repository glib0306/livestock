// Dense two-phase simplex for small linear programs (feed formulation, mating
// assignment). Pure TypeScript, no native code, deterministic (Bland's rule).
//
//   minimize    c·x
//   subject to  rows: lo_i ≤ a_i·x ≤ hi_i     (either bound may be ±Infinity; lo = hi is an equality)
//               lb_j ≤ x_j ≤ ub_j             (lb finite; ub may be Infinity)
//
// Hard constraints are never relaxed: an infeasible problem is reported as such
// (SRS NUT-03), together with the rows that remain violated at the phase-1 optimum.

export interface LpRow { name: string; coef: number[]; lo?: number; hi?: number }
export interface LpProblem { vars: string[]; cost: number[]; rows: LpRow[]; lb?: number[]; ub?: number[] }
export interface LpResult {
  status: 'optimal' | 'infeasible' | 'unbounded';
  x: number[];
  objective: number;
  /** Rows violated at the least-infeasible point (only when infeasible). */
  violated: { name: string; value: number; lo?: number; hi?: number; shortfall: number }[];
  iterations: number;
}

const EPS = 1e-9;

export function solveLp(p: LpProblem, maxIter = 20000): LpResult {
  const n = p.vars.length;
  const lb = p.lb ? p.lb.slice() : new Array(n).fill(0);
  const ub = p.ub ? p.ub.slice() : new Array(n).fill(Infinity);
  for (let j = 0; j < n; j++) {
    if (!isFinite(lb[j])) throw new Error(`Variable ${p.vars[j]} needs a finite lower bound`);
    if (ub[j] < lb[j] - EPS) return infeasibleBounds(p, lb, ub, j);
  }

  // Shift x = lb + y so every variable is y ≥ 0.
  type Con = { name: string; a: number[]; rhs: number; sense: 'le' | 'ge' | 'eq'; src: number };
  const cons: Con[] = [];
  p.rows.forEach((r, i) => {
    const shift = r.coef.reduce((s, v, j) => s + v * lb[j], 0);
    const lo = r.lo == null ? -Infinity : r.lo; const hi = r.hi == null ? Infinity : r.hi;
    if (lo > hi + EPS) throw new Error(`Row ${r.name}: lower bound exceeds upper bound`);
    if (isFinite(lo) && isFinite(hi) && Math.abs(hi - lo) <= EPS) cons.push({ name: r.name, a: r.coef.slice(), rhs: lo - shift, sense: 'eq', src: i });
    else {
      if (isFinite(lo)) cons.push({ name: r.name, a: r.coef.slice(), rhs: lo - shift, sense: 'ge', src: i });
      if (isFinite(hi)) cons.push({ name: r.name, a: r.coef.slice(), rhs: hi - shift, sense: 'le', src: i });
    }
  });
  for (let j = 0; j < n; j++) {
    if (isFinite(ub[j])) { const a = new Array(n).fill(0); a[j] = 1; cons.push({ name: `${p.vars[j]} (upper bound)`, a, rhs: ub[j] - lb[j], sense: 'le', src: -1 }); }
  }

  // Standard form: one slack per inequality, one artificial per row (after making rhs ≥ 0).
  const m = cons.length;
  const nSlack = cons.filter((c) => c.sense !== 'eq').length;
  const total = n + nSlack + m; // structural + slack + artificial
  const T: number[][] = [];
  const basis: number[] = [];
  let s = 0;
  cons.forEach((c, i) => {
    const row = new Array(total + 1).fill(0);
    for (let j = 0; j < n; j++) row[j] = c.a[j];
    if (c.sense !== 'eq') { row[n + s] = c.sense === 'le' ? 1 : -1; s++; }
    row[total] = c.rhs;
    if (row[total] < 0) for (let j = 0; j <= total; j++) row[j] = -row[j];
    row[n + nSlack + i] = 1;
    T.push(row); basis.push(n + nSlack + i);
  });

  let iterations = 0;
  const pivot = (r: number, col: number) => {
    const pr = T[r]; const pv = pr[col];
    for (let j = 0; j <= total; j++) pr[j] /= pv;
    for (let i = 0; i < m; i++) {
      if (i === r) continue;
      const f = T[i][col];
      if (Math.abs(f) > 0) { const ri = T[i]; for (let j = 0; j <= total; j++) ri[j] -= f * pr[j]; }
    }
    basis[r] = col;
  };
  // Minimise obj·x over the tableau; columns >= limit are barred from entering.
  const run = (obj: number[], limit: number): 'optimal' | 'unbounded' => {
    for (;;) {
      if (++iterations > maxIter) throw new Error('LP iteration limit reached');
      // reduced costs d_j = obj_j - obj_B · column_j
      let enter = -1;
      for (let j = 0; j < limit; j++) {
        if (basis.includes(j)) continue;
        let d = obj[j];
        for (let i = 0; i < m; i++) d -= obj[basis[i]] * T[i][j];
        if (d < -1e-10) { enter = j; break; } // Bland: first improving column
      }
      if (enter < 0) return 'optimal';
      let leave = -1; let best = Infinity;
      for (let i = 0; i < m; i++) {
        const a = T[i][enter];
        if (a > EPS) {
          const ratio = T[i][total] / a;
          if (ratio < best - 1e-12 || (Math.abs(ratio - best) <= 1e-12 && basis[i] < basis[leave])) { best = ratio; leave = i; }
        }
      }
      if (leave < 0) return 'unbounded';
      pivot(leave, enter);
    }
  };

  // Phase 1: minimise the sum of artificials.
  const ph1 = new Array(total).fill(0);
  for (let i = 0; i < m; i++) ph1[n + nSlack + i] = 1;
  run(ph1, total);
  const infeas = basis.reduce((acc, b, i) => acc + (b >= n + nSlack ? T[i][total] : 0), 0);
  const xOf = () => {
    const y = new Array(n).fill(0);
    basis.forEach((b, i) => { if (b < n) y[b] = T[i][total]; });
    return y.map((v, j) => lb[j] + (Math.abs(v) < 1e-12 ? 0 : v));
  };
  if (infeas > 1e-7) {
    const x = xOf();
    return { status: 'infeasible', x, objective: NaN, violated: violations(p, x, lb, ub), iterations };
  }
  // Drive remaining (zero-valued) artificials out of the basis where possible.
  for (let i = 0; i < m; i++) {
    if (basis[i] < n + nSlack) continue;
    const col = T[i].findIndex((v, j) => j < n + nSlack && Math.abs(v) > EPS);
    if (col >= 0) pivot(i, col);
  }
  // Phase 2: original objective; artificials may not re-enter.
  const ph2 = new Array(total).fill(0);
  for (let j = 0; j < n; j++) ph2[j] = p.cost[j];
  const st = run(ph2, n + nSlack);
  const x = xOf();
  if (st === 'unbounded') return { status: 'unbounded', x, objective: -Infinity, violated: [], iterations };
  return { status: 'optimal', x, objective: x.reduce((acc, v, j) => acc + v * p.cost[j], 0), violated: [], iterations };
}

function violations(p: LpProblem, x: number[], lb: number[], ub: number[]) {
  const out: LpResult['violated'] = [];
  for (const r of p.rows) {
    const v = r.coef.reduce((acc, c, j) => acc + c * x[j], 0);
    const lo = r.lo == null ? -Infinity : r.lo; const hi = r.hi == null ? Infinity : r.hi;
    const tol = 1e-7 * Math.max(1, Math.abs(v));
    if (v < lo - tol) out.push({ name: r.name, value: v, lo: r.lo, hi: r.hi, shortfall: lo - v });
    else if (v > hi + tol) out.push({ name: r.name, value: v, lo: r.lo, hi: r.hi, shortfall: v - hi });
  }
  x.forEach((v, j) => { if (v > ub[j] + 1e-7) out.push({ name: `${p.vars[j]} (upper bound)`, value: v, hi: ub[j], shortfall: v - ub[j] }); if (v < lb[j] - 1e-7) out.push({ name: `${p.vars[j]} (lower bound)`, value: v, lo: lb[j], shortfall: lb[j] - v }); });
  return out;
}

function infeasibleBounds(p: LpProblem, lb: number[], ub: number[], j: number): LpResult {
  return { status: 'infeasible', x: lb.slice(), objective: NaN, violated: [{ name: `${p.vars[j]} (bounds)`, value: lb[j], lo: lb[j], hi: ub[j], shortfall: lb[j] - ub[j] }], iterations: 0 };
}

/** Checks a candidate solution against every row and bound (used to prove AT-03). */
export function checkSolution(p: LpProblem, x: number[], tol = 1e-6): { ok: boolean; violated: LpResult['violated'] } {
  const lb = p.lb || new Array(p.vars.length).fill(0);
  const ub = p.ub || new Array(p.vars.length).fill(Infinity);
  const v = violations(p, x, lb.map((b) => b - tol), ub.map((b) => b + tol)).filter((e) => e.shortfall > tol * Math.max(1, Math.abs(e.value)));
  return { ok: v.length === 0, violated: v };
}
