// Pedigree mathematics (MES-04, BRD-04). Pure functions over an in-memory map
//   id -> { id, sire_id, dam_id }
// so they can be unit-tested and run over the full verified ancestry, not only
// the four generations shown on screen.

export type AnimalId = number;

export interface PedNode {
  id: AnimalId;
  sire_id?: AnimalId | null;
  dam_id?: AnimalId | null;
}

export type PedigreeInput = Map<AnimalId, PedNode> | PedNode[];

export interface CommonAncestor {
  id: AnimalId;
  depthA: number;
  depthB: number;
  /** Filled in by the MES service for display. */
  reg_id?: string;
}

// Coefficient of coancestry (kinship) f(a,b) and inbreeding F(x) = f(sire, dam),
// by the recursive tabular method. Recursion always descends from the animal with
// the larger generation number, which can never be an ancestor of the other.
export class PedigreeCalc {
  readonly a: Map<AnimalId, PedNode>;
  private gen = new Map<AnimalId, number>();
  private fMemo = new Map<AnimalId, number>();
  private kMemo = new Map<string, number>();

  constructor(animals: PedigreeInput) {
    this.a = animals instanceof Map ? animals : new Map(animals.map((x): [AnimalId, PedNode] => [x.id, x]));
  }

  parents(id: AnimalId): [AnimalId | null, AnimalId | null] {
    const x = this.a.get(id);
    if (!x) return [null, null];
    return [
      x.sire_id != null && this.a.has(x.sire_id) ? x.sire_id : null,
      x.dam_id != null && this.a.has(x.dam_id) ? x.dam_id : null
    ];
  }

  generation(id: AnimalId | null | undefined): number {
    if (id == null) return -1;
    const known = this.gen.get(id);
    if (known !== undefined) return known;
    // Iterative post-order to avoid deep recursion on long pedigrees.
    const stack: AnimalId[] = [id];
    const visiting = new Set<AnimalId>();
    const genOf = (p: AnimalId | null): number => { const g = p == null ? undefined : this.gen.get(p); return g === undefined ? -1 : g; };
    while (stack.length) {
      const cur = stack[stack.length - 1];
      if (this.gen.has(cur)) { stack.pop(); continue; }
      const [s, d] = this.parents(cur);
      const pending = [s, d].filter((p): p is AnimalId => p != null && !this.gen.has(p));
      if (pending.length) {
        if (visiting.has(cur)) throw new Error(`Pedigree cycle detected at animal ${cur}`);
        visiting.add(cur);
        pending.forEach((p) => stack.push(p));
        continue;
      }
      stack.pop();
      visiting.delete(cur);
      this.gen.set(cur, 1 + Math.max(genOf(s), genOf(d)));
    }
    return this.gen.get(id) as number;
  }

  inbreeding(id: AnimalId | null | undefined): number {
    if (id == null || !this.a.has(id)) return 0;
    const memo = this.fMemo.get(id);
    if (memo !== undefined) return memo;
    const [s, d] = this.parents(id);
    const f = s == null || d == null ? 0 : this.kinship(s, d);
    this.fMemo.set(id, f);
    return f;
  }

  kinship(x: AnimalId | null | undefined, y: AnimalId | null | undefined): number {
    if (x == null || y == null || !this.a.has(x) || !this.a.has(y)) return 0;
    if (x === y) return 0.5 * (1 + this.inbreeding(x));
    const key = x < y ? `${x}|${y}` : `${y}|${x}`;
    const memo = this.kMemo.get(key);
    if (memo !== undefined) return memo;
    // Descend from the younger animal (larger generation number).
    let young = x; let other = y;
    if (this.generation(y) > this.generation(x)) { young = y; other = x; }
    const [s, d] = this.parents(young);
    const k = 0.5 * (this.kinship(s, other) + this.kinship(d, other));
    this.kMemo.set(key, k);
    return k;
  }

  // Inbreeding of a hypothetical offspring of sire x dam (pair check before mating).
  offspringInbreeding(sireId: AnimalId, damId: AnimalId): number { return this.kinship(sireId, damId); }

  // Shared ancestors of two animals with the number of generations to each.
  commonAncestors(x: AnimalId, y: AnimalId, maxDepth?: number | null): CommonAncestor[] {
    const ax = this.ancestors(x, maxDepth); const ay = this.ancestors(y, maxDepth);
    const out: CommonAncestor[] = [];
    for (const [id, dx] of ax) { const dy = ay.get(id); if (dy !== undefined) out.push({ id, depthA: dx, depthB: dy }); }
    return out.sort((p, q) => p.depthA + p.depthB - (q.depthA + q.depthB));
  }

  /** Ancestor id -> shortest number of generations back. */
  ancestors(id: AnimalId, maxDepth?: number | null): Map<AnimalId, number> {
    const seen = new Map<AnimalId, number>();
    const q: [AnimalId, number][] = [[id, 0]];
    while (q.length) {
      const [cur, depth] = q.shift() as [AnimalId, number];
      if (maxDepth != null && depth >= maxDepth) continue;
      for (const p of this.parents(cur)) {
        if (p != null && (!seen.has(p) || (seen.get(p) as number) > depth + 1)) { seen.set(p, depth + 1); q.push([p, depth + 1]); }
      }
    }
    return seen;
  }
}

// Would setting `parentId` as a parent of `childId` create a cycle?
// True when the child already appears among the proposed parent's ancestors (or is the parent).
export function createsCycle(animals: PedigreeCalc | PedigreeInput, childId: AnimalId, parentId: AnimalId | null | undefined): boolean {
  if (parentId == null) return false;
  if (childId === parentId) return true;
  const calc = animals instanceof PedigreeCalc ? animals : new PedigreeCalc(animals);
  return calc.ancestors(parentId).has(childId);
}

// All descendants of an animal (for recalculating F after a correction).
export function descendants(animals: PedigreeInput, id: AnimalId): Set<AnimalId> {
  const children = new Map<AnimalId, AnimalId[]>();
  const list: Iterable<PedNode> = animals instanceof Map ? animals.values() : animals;
  for (const x of list) {
    for (const p of [x.sire_id, x.dam_id]) {
      if (p != null) { let c = children.get(p); if (!c) { c = []; children.set(p, c); } c.push(x.id); }
    }
  }
  const out = new Set<AnimalId>(); const q: AnimalId[] = [id];
  while (q.length) for (const c of children.get(q.shift() as AnimalId) || []) if (!out.has(c)) { out.add(c); q.push(c); }
  return out;
}
