// Nutrient requirement standards (NUT-01). Each standard is versioned; results record
// the standard code so every prescription can be traced to the equations used.
//
// Implemented: growing and finishing beef cattle, using the NRC (2000) / NASEM (2016)
// beef cattle equations, simplified to the inputs a farm records:
//   SBW   = 0.96 · BW                                    shrunk body weight
//   NEm   = 0.077 · SBW^0.75                             Mcal/d (× 1.15 for intact males)
//   EQSBW = SBW · SRW / FSBW, SRW = 478 kg               equivalent shrunk BW
//   RE    = 0.0635 · (0.891·EQSBW)^0.75 · (0.956·SWG)^1.097   NEg, Mcal/d
//   DMI   = SBW^0.75 · (0.2435·NEm_d − 0.0466·NEm_d² − 0.1128) / NEm_d   (growing calves)
//   NEg_d = 0.877·NEm_d − 0.41                           diet NEg from diet NEm
//   MP    = 3.8·SBW^0.75 + NPg / eff,  NPg = SWG·(268 − 29.4·RE/SWG),
//           eff = 0.834 − 0.00114·EQSBW (≥ 0.492)         g/d
//   Ca    = (15.4·SBW/1000 + 0.071·NPg) / 0.50           g/d
//   P     = (16·SBW/1000 + 0.039·NPg) / 0.68             g/d
// The diet NEm concentration is solved so that maintenance plus gain energy fits in the
// predicted intake. Crude protein is derived from MP assuming MP ≈ 0.67 · CP.
// Results are requirements for an average animal of the group; they are inputs to
// formulation and must be reviewed by a nutrition specialist (NUT-04).

export interface Nutrient { code: string; name: string; unit: string }
/** Composition codes stored per ingredient (dry-matter basis unless the unit says otherwise). */
export const NUTRIENTS: Nutrient[] = [
  { code: 'NEm', name: 'Net energy for maintenance', unit: 'Mcal/kg' },
  { code: 'NEg', name: 'Net energy for gain', unit: 'Mcal/kg' },
  { code: 'CP', name: 'Crude protein', unit: '%' },
  { code: 'RUP', name: 'Rumen-undegradable protein', unit: '% CP' },
  { code: 'NDF', name: 'Neutral detergent fibre', unit: '%' },
  { code: 'ADF', name: 'Acid detergent fibre', unit: '%' },
  { code: 'EE', name: 'Ether extract (fat)', unit: '%' },
  { code: 'Ca', name: 'Calcium', unit: '%' },
  { code: 'P', name: 'Phosphorus', unit: '%' },
  { code: 'NPN', name: 'Non-protein N as CP equivalent', unit: '%' }
];
export const NUTRIENT_CODES = NUTRIENTS.map((n) => n.code);

export interface StandardInfo { code: string; species: string; name: string; inputs: { key: string; label: string; unit: string; min: number; max: number; default?: number }[] }

export const STANDARDS: StandardInfo[] = [
  {
    code: 'NASEM-BEEF-2016/growing-v1',
    species: 'Cattle',
    name: 'Beef cattle, growing and finishing (NRC 2000 / NASEM 2016 equations, simplified)',
    inputs: [
      { key: 'body_weight_kg', label: 'Average body weight', unit: 'kg', min: 80, max: 900 },
      { key: 'adg_kg', label: 'Target average daily gain', unit: 'kg/d', min: 0, max: 2.5, default: 1.2 },
      { key: 'final_weight_kg', label: 'Expected final (finished) weight', unit: 'kg', min: 300, max: 1000, default: 600 },
      { key: 'intact_male', label: 'Intact males (1 = yes)', unit: '0/1', min: 0, max: 1, default: 0 }
    ]
  },
  {
    code: 'MANUAL/v1',
    species: '*',
    name: 'Manual requirement (entered by a nutrition specialist for species without an implemented standard)',
    inputs: [
      { key: 'dmi_kg', label: 'Dry-matter intake', unit: 'kg/d', min: 0.05, max: 40 },
      { key: 'NEm_min', label: 'Minimum NEm', unit: 'Mcal/kg DM', min: 0, max: 4, default: 0 },
      { key: 'NEg_min', label: 'Minimum NEg', unit: 'Mcal/kg DM', min: 0, max: 3, default: 0 },
      { key: 'CP_min', label: 'Minimum crude protein', unit: '% DM', min: 0, max: 60, default: 0 },
      { key: 'Ca_min', label: 'Minimum calcium', unit: '% DM', min: 0, max: 5, default: 0 },
      { key: 'P_min', label: 'Minimum phosphorus', unit: '% DM', min: 0, max: 3, default: 0 }
    ]
  }
];

/** Diet concentration bounds produced by a requirement: lower/upper per nutrient code. */
export interface Bounds { [nutrient: string]: { min?: number; max?: number } }
export interface RequirementResult {
  standard: string;
  dmi_kg: number;
  daily: Record<string, number>;   // absolute daily needs (Mcal/d, g/d)
  bounds: Bounds;                  // diet concentration limits on a DM basis
  notes: string[];
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function calculate(standard: string, inputs: Record<string, number>): RequirementResult {
  const def = STANDARDS.find((s) => s.code === standard);
  if (!def) throw new Error(`Unknown standard ${standard}`);
  const v: Record<string, number> = {};
  for (const i of def.inputs) {
    const raw = inputs[i.key] == null || (inputs[i.key] as unknown) === '' ? i.default : Number(inputs[i.key]);
    if (raw == null || !isFinite(raw)) throw new Error(`${i.label} is required`);
    if (raw < i.min || raw > i.max) throw new Error(`${i.label} must be between ${i.min} and ${i.max} ${i.unit}`);
    v[i.key] = raw;
  }
  if (standard === 'MANUAL/v1') {
    return {
      standard, dmi_kg: v.dmi_kg, daily: {},
      bounds: { NEm: { min: v.NEm_min }, NEg: { min: v.NEg_min }, CP: { min: v.CP_min }, Ca: { min: v.Ca_min }, P: { min: v.P_min } },
      notes: ['Manual requirement: values entered by the user, not calculated.']
    };
  }
  return beefGrowing(v.body_weight_kg, v.adg_kg, v.final_weight_kg, v.intact_male >= 0.5);
}

function beefGrowing(bw: number, adg: number, finalBw: number, bull: boolean): RequirementResult {
  if (finalBw <= bw) throw new Error('Final weight must exceed the current weight');
  const sbw = 0.96 * bw;
  const swg = 0.96 * adg;
  const m75 = Math.pow(sbw, 0.75);
  const nemReq = 0.077 * m75 * (bull ? 1.15 : 1);
  const eqsbw = sbw * 478 / (0.96 * finalBw);
  const re = swg > 0 ? 0.0635 * Math.pow(0.891 * eqsbw, 0.75) * Math.pow(0.956 * swg, 1.097) : 0;
  const dmiAt = (nemD: number) => m75 * (0.2435 * nemD - 0.0466 * nemD * nemD - 0.1128) / nemD;
  const negOf = (nemD: number) => 0.877 * nemD - 0.41;
  // Feed needed at diet energy density nemD: maintenance + gain, compared with intake.
  const gap = (nemD: number) => nemReq / nemD + (re > 0 ? re / negOf(nemD) : 0) - dmiAt(nemD);
  const notes: string[] = [];
  let lo = 1.0; let hi = 2.4; let nemD = hi;
  if (gap(hi) > 0) notes.push('Target gain cannot be met even at 2.4 Mcal/kg NEm: lower the target ADG.');
  else if (gap(lo) <= 0) nemD = lo;
  else {
    for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; if (gap(mid) > 0) lo = mid; else hi = mid; }
    nemD = hi;
  }
  const dmi = dmiAt(nemD);
  const rOverG = swg > 0 ? re / swg : 0;
  const npg = swg > 0 ? Math.max(swg * (268 - 29.4 * rOverG), 0) : 0;
  const eff = Math.max(0.834 - 0.00114 * eqsbw, 0.492);
  const mp = 3.8 * m75 + npg / eff;
  const cp = mp / 0.67;
  const ca = (15.4 * sbw / 1000 + 0.071 * npg) / 0.5;
  const p = (16 * sbw / 1000 + 0.039 * npg) / 0.68;
  notes.push('Crude protein derived from metabolizable protein assuming MP = 0.67 × CP.');
  notes.push('Fibre (NDF), fat (EE) and NPN limits are set per formulation, not by this standard.');
  return {
    standard: 'NASEM-BEEF-2016/growing-v1',
    dmi_kg: r3(dmi),
    daily: { NEm_Mcal: r3(nemReq), NEg_Mcal: r3(re), MP_g: r3(mp), CP_g: r3(cp), Ca_g: r3(ca), P_g: r3(p), SBW_kg: r3(sbw), EQSBW_kg: r3(eqsbw) },
    bounds: {
      NEm: { min: r3(nemD) },
      NEg: { min: r3(Math.max(negOf(nemD), 0)) },
      CP: { min: r3(cp / 1000 / dmi * 100) },
      Ca: { min: r3(ca / 1000 / dmi * 100) },
      P: { min: r3(p / 1000 / dmi * 100) }
    },
    notes
  };
}
