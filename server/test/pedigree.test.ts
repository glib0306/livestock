import assert from 'assert';
import { PedigreeCalc, createsCycle, descendants } from '../../mes/api/pedigree-core';
import type { Suite } from './run';

const near = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-9, `expected ${b}, got ${a}`);
const A = (id: number, sire?: number | null, dam?: number | null) => ({ id, sire_id: sire || null, dam_id: dam || null });

const suite: Suite = {
  tests: [
    { name: 'unrelated parents give F = 0', fn: () => { const c = new PedigreeCalc([A(1), A(2), A(3, 1, 2)]); near(c.inbreeding(3), 0); } },
    { name: 'self kinship of non-inbred animal = 0.5', fn: () => { const c = new PedigreeCalc([A(1)]); near(c.kinship(1, 1), 0.5); } },
    {
      name: 'full-sib mating gives F = 0.25',
      fn: () => {
        const c = new PedigreeCalc([A(1), A(2), A(3, 1, 2), A(4, 1, 2), A(5, 3, 4)]);
        near(c.kinship(3, 4), 0.25); near(c.inbreeding(5), 0.25);
      }
    },
    {
      name: 'half-sib mating gives F = 0.125',
      fn: () => { const c = new PedigreeCalc([A(1), A(2), A(9), A(3, 1, 2), A(4, 1, 9), A(5, 3, 4)]); near(c.inbreeding(5), 0.125); }
    },
    {
      name: 'parent-offspring mating gives F = 0.25',
      fn: () => { const c = new PedigreeCalc([A(1), A(2), A(3, 1, 2), A(4, 1, 3)]); near(c.inbreeding(4), 0.25); }
    },
    {
      name: 'first-cousin mating gives F = 0.0625',
      fn: () => {
        // 1x2 -> 3,4 (full sibs); 3x5 -> 7; 4x6 -> 8; 7x8 -> 9
        const c = new PedigreeCalc([A(1), A(2), A(3, 1, 2), A(4, 1, 2), A(5), A(6), A(7, 3, 5), A(8, 6, 4), A(9, 7, 8)]);
        near(c.inbreeding(9), 0.0625);
      }
    },
    {
      name: 'half-sib mating through an inbred common ancestor: F = (1/8)(1 + F_A)',
      fn: () => {
        // A (id 5) is itself from a full-sib mating, F_A = 0.25 -> offspring F = 0.125 * 1.25
        const c = new PedigreeCalc([A(1), A(2), A(3, 1, 2), A(4, 1, 2), A(5, 3, 4), A(6), A(7), A(8, 5, 6), A(10, 5, 7), A(11, 8, 10)]);
        near(c.inbreeding(5), 0.25); near(c.inbreeding(11), 0.125 * 1.25);
      }
    },
    {
      name: 'deep pedigree beyond four generations is traversed',
      fn: () => {
        // Common ancestor 6 generations back on both sides.
        const rows = [A(1)]; let s = 1; let d = 1; let id = 1;
        for (let g = 0; g < 6; g++) { rows.push(A(++id, s)); s = id; rows.push(A(++id, null, d)); d = id; }
        // s and d lines both descend from 1 (s via sires, d via dams); make the final pair parents of x.
        rows.push(A(++id, s, d));
        const c = new PedigreeCalc(rows);
        near(c.inbreeding(id), Math.pow(0.5, 6 + 6 + 1));
        assert.strictEqual(c.commonAncestors(s, d)[0].id, 1);
      }
    },
    {
      name: 'cycle detection rejects ancestor-as-offspring and self-parenting',
      fn: () => {
        const rows = [A(1), A(2, 1), A(3, 2)];
        assert.strictEqual(createsCycle(rows, 1, 3), true);
        assert.strictEqual(createsCycle(rows, 2, 2), true);
        assert.strictEqual(createsCycle(rows, 3, 1), false);
        assert.throws(() => new PedigreeCalc([A(1, 2), A(2, 1)]).generation(1), /cycle/);
      }
    },
    {
      name: 'descendants finds all generations',
      fn: () => { const d = descendants([A(1), A(2, 1), A(3, 2), A(4), A(5, 4, 3)], 1); assert.deepStrictEqual(Array.from(d).sort(), [2, 3, 5]); }
    }
  ]
};
export default suite;
