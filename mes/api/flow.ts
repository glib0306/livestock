// Exact capacitated assignment by min-cost flow (successive shortest paths with
// Johnson potentials and an O(V²) Dijkstra). Used for mating plans: each dam gets at
// most one sire, each sire at most its capacity; the plan first maximises the number of
// dams served, then the total score. Transportation problems have integral optima, so
// this is the same optimum an LP/MILP would give, but it scales to whole herds.

export interface AssignmentEdge { left: number; right: number; score: number }
export interface AssignmentResult { pairs: { left: number; right: number; score: number }[]; total: number }

interface Edge { to: number; cap: number; cost: number; rev: number; id: number }

export function maxScoreAssignment(nLeft: number, rightCapacity: number[], edges: AssignmentEdge[]): AssignmentResult {
  const nRight = rightCapacity.length;
  const S = 0; const T = 1 + nLeft + nRight; const V = T + 1;
  const g: Edge[][] = Array.from({ length: V }, () => []);
  const addEdge = (u: number, v: number, cap: number, cost: number, id = -1) => {
    g[u].push({ to: v, cap, cost, rev: g[v].length, id });
    g[v].push({ to: u, cap: 0, cost: -cost, rev: g[u].length - 1, id: -1 });
  };
  // Serving one more dam must outweigh any score change an augmenting path can cause.
  // A path alternates at most nLeft forward and nLeft−1 backward dam→sire edges, so its
  // score change is below 2·nLeft·max|score|; BIG exceeds that.
  const maxAbs = edges.reduce((m, e) => Math.max(m, Math.abs(e.score)), 0);
  const BIG = 2 * Math.max(1, nLeft) * maxAbs + 1;
  for (let i = 0; i < nLeft; i++) addEdge(S, 1 + i, 1, 0);
  edges.forEach((e, k) => addEdge(1 + e.left, 1 + nLeft + e.right, 1, -(BIG + e.score), k));
  for (let j = 0; j < nRight; j++) if (rightCapacity[j] > 0) addEdge(1 + nLeft + j, T, rightCapacity[j], 0);

  // Initial potentials: the graph is a DAG (S → left → right → T), so one pass suffices.
  const pot = new Array(V).fill(0);
  for (const e of edges) {
    const v = 1 + nLeft + e.right;
    pot[v] = Math.min(pot[v], -(BIG + e.score));
  }
  for (let j = 0; j < nRight; j++) pot[T] = Math.min(pot[T], pot[1 + nLeft + j]);

  const dist = new Array(V); const prevNode = new Array(V); const prevEdge = new Array(V); const done = new Array(V);
  for (;;) {
    dist.fill(Infinity); done.fill(false); dist[S] = 0;
    for (;;) {
      let u = -1; let best = Infinity;
      for (let i = 0; i < V; i++) if (!done[i] && dist[i] < best) { best = dist[i]; u = i; }
      if (u < 0) break;
      done[u] = true;
      const gu = g[u];
      for (let k = 0; k < gu.length; k++) {
        const e = gu[k];
        if (e.cap <= 0) continue;
        const nd = dist[u] + e.cost + pot[u] - pot[e.to];
        if (nd < dist[e.to] - 1e-12) { dist[e.to] = nd; prevNode[e.to] = u; prevEdge[e.to] = k; }
      }
    }
    if (dist[T] === Infinity) break;
    for (let i = 0; i < V; i++) if (dist[i] < Infinity) pot[i] += dist[i];
    // Real path cost (sum of edge costs) = pot[T] − pot[S]; stop once augmenting no longer pays.
    if (pot[T] - pot[S] >= 0) break;
    for (let v = T; v !== S; v = prevNode[v]) {
      const e = g[prevNode[v]][prevEdge[v]];
      e.cap -= 1; g[v][e.rev].cap += 1;
    }
  }
  const pairs: AssignmentResult['pairs'] = [];
  for (let i = 0; i < nLeft; i++) {
    for (const e of g[1 + i]) {
      if (e.id >= 0 && e.cap === 0) pairs.push({ left: i, right: edges[e.id].right, score: edges[e.id].score });
    }
  }
  return { pairs, total: pairs.reduce((s, p) => s + p.score, 0) };
}
