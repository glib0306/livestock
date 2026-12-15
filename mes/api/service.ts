// MES service: official production and scientific records (ARCH-01).
// Only this module touches the mes_ tables. ERP and CPS call the functions exported here.
import type { EventEmitter } from 'events';
import { now, today, httpErr, requireFields, oneOf, isDate, paging } from '../../server/src/core/util';
import type { DomainDb, Queryable, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { Settings } from '../../server/src/core/settings';
import { PedigreeCalc, createsCycle, descendants, PedNode, CommonAncestor } from './pedigree-core';

export const GROUP_TYPES = ['Seed Female', 'Seed Male', 'Candidate', 'Fattening', 'Nurturing', 'Young'] as const;
export type GroupType = typeof GROUP_TYPES[number];
const GROUP_PREFIX: Record<GroupType, string> = { 'Seed Female': 'SF', 'Seed Male': 'SM', Candidate: 'CD', Fattening: 'FT', Nurturing: 'NT', Young: 'YG' };
const EXIT_EVENTS = { cull: 'culled', death: 'dead', slaughter: 'slaughtered', sale: 'sold', cancel: 'cancelled' } as const;
type ExitEvent = keyof typeof EXIT_EVENTS;
type ExitStatus = typeof EXIT_EVENTS[ExitEvent];
/** Plain object lookup (undefined for event types that are not exits). */
const exitStatus = (eventType: string): ExitStatus | undefined => (EXIT_EVENTS as Record<string, ExitStatus | undefined>)[eventType];
export const SPECIES = ['Cattle', 'Sheep', 'Goat', 'Pig', 'Other'] as const;
export type Species = typeof SPECIES[number];
const LIVE = "status = 'active' AND is_pedigree_only = 0";

// ------------------------------------------------------------ input / output shapes
/** Ids arrive from JSON bodies or URL params, as numbers or numeric strings. */
export type IdLike = number | string;

export type UnitInput = { unit_code: string; name: string; species?: string | null };
export type GroupInput = { name: string; group_type: string; species?: string | null; breed?: string | null };
export type RegisterInput = {
  unit_code: string; individual_no: string; species: string; breed: string; sex: string;
  name?: string | null; strain?: string | null; birth_date?: string | null; entry_date?: string | null; reg_date?: string | null;
  rfid?: string | null; qr_code?: string | null; visual_id?: string | null; group_code?: string | null;
  sire_id?: IdLike | null; dam_id?: IdLike | null; external_reg_id?: string | null; is_pedigree_only?: boolean | number | string | null;
};
export type AnimalUpdateInput = {
  version?: IdLike | null; name?: string | null; strain?: string | null; rfid?: string | null; qr_code?: string | null;
  visual_id?: string | null; entry_date?: string | null;
};
export type AnimalEventInput = {
  event_type: string; event_date?: string | null; to_group?: string | null; buyer?: string | null; price?: number | string | null;
  cause?: string | null; reason?: string | null;
};
export type AnimalQuery = {
  q?: string; group?: string; sex?: string; breed?: string; unit?: string; status?: string; all?: string;
  pedigreeOnly?: string; page?: string | number; pageSize?: string | number;
};
export type PageQuery = { page?: string | number; pageSize?: string | number };
export type ParentCorrectionInput = { role: string; reason: string; parent_id?: IdLike | null };
export type ResolveDuplicateInput = { action: string; keep_id?: IdLike | null; note?: string | null };
export type ManualWeightInput = { weight_kg: number | string; measured_at?: string | null };
/** An acquisition event forwarded by CPS (one of its acquisition records, optionally with an operator-chosen animal_id). */
export interface CpsReading {
  event_uid: string;
  value_num: number;
  captured_at: string;
  device_code?: string | null;
  animal_rfid?: string | null;
  animal_id?: number | null;
}

export interface Paged<T> { total: number; page: number; pageSize: number; rows: T[] }
export type GroupRow = Row & { animals: number };
export interface DuplicateCandidate { id: number; reg_id: string; reason: string }
export interface RegisterResult { animal: Row | null; duplicates: DuplicateCandidate[] }
export interface AnimalDetail { animal: Row; sire: Row | null; dam: Row | null; events: Row[]; weights: Row[]; duplicate_flags: Row[] }
export interface InventoryRow {
  code: string; name: string; group_type: string; current: number; registered: number; transfer_in: number; transfer_out: number;
  culled: number; dead: number; slaughtered: number; sold: number; cancelled: number; net: number;
}
export interface PedigreeTreeNode {
  id: number; reg_id: string; sex: string; breed: string; strain: string | null; birth_date: string | null; status: string;
  is_pedigree_only: number; inbreeding_f: number | null;
  sire: PedigreeTreeNode | null | undefined; dam: PedigreeTreeNode | null | undefined;
}
export interface ValidationCheck { item: string; result: 'passed' | 'warning' | 'failed'; note: string }
export interface PedigreeView {
  tree: PedigreeTreeNode | null; generations: number; inbreeding_f: number; depth_known: number;
  common_ancestors: CommonAncestor[]; validation: ValidationCheck[]; corrections: Row[];
}
export interface KinshipResult { a: string; b: string; kinship: number; offspring_inbreeding?: number; common_ancestors: CommonAncestor[] }
export interface ResolveResult { ok: true; recalculated: number; offspring_reassigned: number }
export type CpsWeightResult =
  | { status: 'duplicate'; id: number }
  | { status: 'unmatched' }
  | { status: 'ambiguous' }
  | { status: 'recorded'; id: number | null; reg_id: string };
/** Tagged CPS readings other than weight that MES keeps as vital signs (VET-02). */
export const VITAL_KINDS: Record<string, { unit: string; min: number; max: number; cps: string }> = {
  body_temperature: { unit: '°C', min: 20, max: 50, cps: 'temperature' },
  activity: { unit: 'count/day', min: 0, max: 1e7, cps: 'activity' },
  intake: { unit: 'kg/day', min: 0, max: 200, cps: 'feed_amount' },
  rumination: { unit: 'min/day', min: 0, max: 1440, cps: '' }
};
export interface CpsVitalReading extends CpsReading { data_type: string; unit?: string | null }
export type CpsVitalResult =
  | { status: 'duplicate'; id: number }
  | { status: 'unmatched' } | { status: 'ambiguous' }
  | { status: 'invalid'; error: string }
  | { status: 'recorded'; id: number | null; reg_id: string; kind: string };
export interface WeightRow extends Row { previous_kg?: number; adg?: number | null }
export interface UnitBreakdownRow { group_type: GroupType; n: number }
export interface MesSummary {
  live: number; groups: GroupRow[]; byGroupType: Record<string, number>; bySpecies: Row[]; byUnit: Row[]; todayEvents: Row[];
  openDuplicates: number; pedigreeOnly: number; highInbreeding: number; recent: Row[]; monthly: Row[]; weightsToday: number;
}

export interface MesDeps { db: DomainDb; audit: AuditFn; bus: EventEmitter; settings: Settings }

export function createMesService({ db, audit, bus, settings }: MesDeps) {
  const emit = (topic: string, data: unknown): unknown => bus && bus.emit('broadcast', { topic, data });
  /** Value of the single-row `SELECT COUNT(*) AS c ...` queries. */
  const count = async (q: Queryable, sql: string, params?: Param[]): Promise<number> => ((await q.get(sql, params)) as Row).c;

  // ------------------------------------------------------------ setup
  async function ensureDefaultGroups(): Promise<void> {
    for (const t of GROUP_TYPES) {
      const code = `PG-${GROUP_PREFIX[t]}-001`;
      if (!(await db.get('SELECT id FROM mes_groups WHERE code = ?', [code]))) {
        await db.run('INSERT INTO mes_groups (code, name, group_type, species, status, created_at) VALUES (?,?,?,?,?,?)',
          [code, `${t} Group A`, t, null, 'active', now()]);
      }
    }
  }

  // ------------------------------------------------------------ production units
  const listUnits = (): Promise<Row[]> => db.all('SELECT * FROM mes_production_units ORDER BY unit_code');
  async function createUnit(b: UnitInput, user: string): Promise<Row | null> {
    requireFields(b, ['unit_code', 'name']);
    const pattern = new RegExp(settings.get('reg_unit_code_pattern') as string);
    if (!pattern.test(b.unit_code)) throw httpErr(400, `Unit code must match ${pattern} (licensed production unit identifier)`);
    if (await db.get('SELECT id FROM mes_production_units WHERE unit_code = ?', [b.unit_code])) throw httpErr(409, 'Unit code already exists');
    const r = await db.run('INSERT INTO mes_production_units (unit_code, name, species, status, created_at) VALUES (?,?,?,?,?)',
      [b.unit_code, b.name, b.species || null, 'active', now()]);
    await audit({ module: 'MES', action: 'unit.create', username: user, entity: 'production_unit', entityId: b.unit_code });
    return db.get('SELECT * FROM mes_production_units WHERE id = ?', [r.lastId]);
  }

  // ------------------------------------------------------------ groups
  async function listGroups(): Promise<GroupRow[]> {
    const groups = await db.all('SELECT * FROM mes_groups ORDER BY id');
    const counts = await db.all(`SELECT group_code, COUNT(*) AS n FROM mes_animals WHERE ${LIVE} GROUP BY group_code`);
    const m = new Map(counts.map((c): [unknown, number] => [c.group_code, c.n]));
    return groups.map((g) => Object.assign(g, { animals: m.get(g.code) || 0 }));
  }

  async function createGroup(b: GroupInput, user: string): Promise<Row | null> {
    requireFields(b, ['name', 'group_type']);
    const groupType = b.group_type;
    oneOf(groupType, GROUP_TYPES, 'group_type');
    const prefix = `PG-${GROUP_PREFIX[groupType]}-`;
    const last = await db.get('SELECT code FROM mes_groups WHERE code LIKE ? ORDER BY code DESC LIMIT 1', [prefix + '%']);
    const n = last ? parseInt(last.code.slice(prefix.length), 10) + 1 : 1;
    const code = prefix + String(n).padStart(3, '0');
    await db.run('INSERT INTO mes_groups (code, name, group_type, species, breed, status, created_at) VALUES (?,?,?,?,?,?,?)',
      [code, b.name, groupType, b.species || null, b.breed || null, 'active', now()]);
    await audit({ module: 'MES', action: 'group.create', username: user, entity: 'group', entityId: code });
    return db.get('SELECT * FROM mes_groups WHERE code = ?', [code]);
  }

  function checkGroupFit(group: Row | null, animal: Row): void {
    if (!group) throw httpErr(400, 'Unknown production group');
    if (group.status !== 'active') throw httpErr(400, `Group ${group.code} is not active`);
    if (group.group_type === 'Seed Female' && animal.sex !== 'F') throw httpErr(400, 'Only female animals can join a Seed Female group');
    if (group.group_type === 'Seed Male' && animal.sex !== 'M') throw httpErr(400, 'Only male animals can join a Seed Male group');
  }

  // ------------------------------------------------------------ registration (MES-01)
  // ID format: ProductionUnitID_RegistrationYear_Sequence, e.g. 025983460_15_32.
  async function nextRegId(t: Queryable, unitCode: string, year: number): Promise<{ regId: string; seq: number }> {
    const yy = year % 100;
    const row = await t.get('SELECT id, last_seq FROM mes_reg_sequences WHERE unit_code = ? AND reg_year = ?', [unitCode, year]);
    let seq: number;
    if (row) { seq = row.last_seq + 1; await t.run('UPDATE mes_reg_sequences SET last_seq = ? WHERE id = ?', [seq, row.id]); } else {
      seq = 1; await t.run('INSERT INTO mes_reg_sequences (unit_code, reg_year, last_seq) VALUES (?,?,?)', [unitCode, year, seq]);
    }
    return { regId: `${unitCode}_${String(yy).padStart(2, '0')}_${seq}`, seq };
  }

  async function loadParent(t: Queryable, id: IdLike | null | undefined, role: 'Sire' | 'Dam', child: Row): Promise<Row | null> {
    if (id == null || id === '') return null;
    const p = await t.get('SELECT * FROM mes_animals WHERE id = ?', [Number(id)]);
    if (!p) throw httpErr(400, `${role} ${id} is not a registered animal. Register the ancestor first (it may be pedigree-only).`);
    if (p.status === 'merged') throw httpErr(400, `${role} ${p.reg_id} was merged into another record; use that record instead.`);
    if (role === 'Sire' && p.sex !== 'M') throw httpErr(400, `Sire ${p.reg_id} is not male`);
    if (role === 'Dam' && p.sex !== 'F') throw httpErr(400, `Dam ${p.reg_id} is not female`);
    if (p.species !== child.species) throw httpErr(400, `${role} ${p.reg_id} is ${p.species}, offspring is ${child.species}`);
    if (p.birth_date && child.birth_date && p.birth_date >= child.birth_date) throw httpErr(400, `${role} ${p.reg_id} was not born before the offspring`);
    return p;
  }

  async function findDuplicates(t: Queryable, a: Row, selfId: number | null): Promise<DuplicateCandidate[]> {
    const out: DuplicateCandidate[] = [];
    const add = (rows: Row[], reason: string): void => rows.forEach((r) => { if (r.id !== selfId && !out.some((o) => o.id === r.id)) out.push({ id: r.id, reg_id: r.reg_id, reason }); });
    add(await t.all("SELECT id, reg_id FROM mes_animals WHERE unit_code = ? AND individual_no = ? AND status <> 'merged'", [a.unit_code, a.individual_no]), 'Same production unit and individual number');
    if (a.rfid) add(await t.all("SELECT id, reg_id FROM mes_animals WHERE rfid = ? AND status <> 'merged'", [a.rfid]), 'Same RFID tag');
    if (a.qr_code) add(await t.all("SELECT id, reg_id FROM mes_animals WHERE qr_code = ? AND status <> 'merged'", [a.qr_code]), 'Same QR code');
    if (a.sire_id && a.dam_id && a.birth_date) {
      add(await t.all("SELECT id, reg_id FROM mes_animals WHERE sire_id = ? AND dam_id = ? AND birth_date = ? AND sex = ? AND breed = ? AND status <> 'merged'",
        [a.sire_id, a.dam_id, a.birth_date, a.sex, a.breed]), 'Same parents, birth date, sex and breed');
    }
    return out;
  }

  async function register(b: RegisterInput, user: string): Promise<RegisterResult> {
    requireFields(b, ['unit_code', 'individual_no', 'species', 'breed', 'sex']);
    oneOf(b.sex, ['M', 'F'], 'sex');
    oneOf(b.species, SPECIES, 'species');
    if (!/^[A-Za-z0-9-]{1,32}$/.test(b.individual_no)) throw httpErr(400, 'Individual number: 1-32 letters, digits or hyphens');
    for (const f of ['birth_date', 'entry_date', 'reg_date'] as const) if (b[f] && !isDate(b[f])) throw httpErr(400, `${f} must be a valid YYYY-MM-DD date`);
    if (b.birth_date && b.birth_date > today()) throw httpErr(400, 'Birth date is in the future');
    if (b.birth_date && b.entry_date && b.entry_date < b.birth_date) throw httpErr(400, 'Entry date is before birth date');
    const pedigreeOnly = b.is_pedigree_only ? 1 : 0;

    const result = await db.tx(async (t) => {
      const unit = await t.get('SELECT * FROM mes_production_units WHERE unit_code = ?', [b.unit_code]);
      if (!unit) throw httpErr(400, `Production unit ${b.unit_code} is not registered`);
      let group: Row | null = null;
      if (!pedigreeOnly) {
        if (!b.group_code) throw httpErr(400, 'group_code is required for live animals');
        group = await t.get('SELECT * FROM mes_groups WHERE code = ?', [b.group_code]);
        checkGroupFit(group, b);
      }
      await loadParent(t, b.sire_id, 'Sire', b);
      await loadParent(t, b.dam_id, 'Dam', b);

      let regId: string; let seq: number; const year = Number((b.reg_date || today()).slice(0, 4));
      if (b.external_reg_id) {
        // Ancestors or animals registered elsewhere keep their original registration number.
        if (await t.get('SELECT id FROM mes_animals WHERE reg_id = ?', [b.external_reg_id])) throw httpErr(409, `Registration number ${b.external_reg_id} already exists`);
        regId = b.external_reg_id; seq = 0;
      } else ({ regId, seq } = await nextRegId(t, b.unit_code, year));

      const a = {
        unit_code: b.unit_code, individual_no: b.individual_no, species: b.species, breed: b.breed, sex: b.sex,
        rfid: b.rfid || null, qr_code: b.qr_code || null, sire_id: b.sire_id ? Number(b.sire_id) : null,
        dam_id: b.dam_id ? Number(b.dam_id) : null, birth_date: b.birth_date || null
      };
      const dups = await findDuplicates(t, a, null);
      const ts = now();
      const r = await t.run(`INSERT INTO mes_animals (reg_id, unit_code, reg_year, seq, individual_no, name, species, breed, strain, sex,
        birth_date, entry_date, sire_id, dam_id, rfid, qr_code, visual_id, group_code, status, is_pedigree_only, version, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [regId, b.unit_code, year, seq, b.individual_no, b.name || null, b.species, b.breed, b.strain || null, b.sex,
        a.birth_date, b.entry_date || null, a.sire_id, a.dam_id, a.rfid, a.qr_code, b.visual_id || null,
        group ? group.code : null, 'active', pedigreeOnly, 1, ts, ts]);
      const id = r.lastId as number;
      await t.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, to_group, detail, username, created_at) VALUES (?,?,?,?,?,?,?)',
        [id, 'register', b.reg_date || today(), group ? group.code : null, JSON.stringify({ pedigree_only: !!pedigreeOnly }), user, ts]);
      // Duplicates are flagged for human review, never merged or deleted automatically.
      for (const d of dups) {
        await t.run('INSERT INTO mes_duplicate_flags (animal_id, candidate_id, reason, status, created_at) VALUES (?,?,?,?,?)', [id, d.id, d.reason, 'open', ts]);
      }
      return { id, regId, dups };
    });

    await recalcInbreeding([result.id]);
    await audit({ module: 'MES', action: 'animal.register', username: user, entity: 'animal', entityId: result.regId,
      detail: result.dups.length ? { duplicate_flags: result.dups } : null, level: result.dups.length ? 'WARN' : 'INFO' });
    emit('mes.animal', { action: 'register', reg_id: result.regId });
    return { animal: await getAnimal(result.id), duplicates: result.dups };
  }

  // ------------------------------------------------------------ animals
  async function listAnimals(q: AnimalQuery): Promise<Paged<Row>> {
    const where: string[] = []; const p: Param[] = [];
    if (q.q) { where.push('(reg_id LIKE ? OR individual_no LIKE ? OR rfid LIKE ? OR name LIKE ?)'); const s = `%${q.q}%`; p.push(s, s, s, s); }
    if (q.group) { where.push('group_code = ?'); p.push(q.group); }
    if (q.sex) { where.push('sex = ?'); p.push(q.sex); }
    if (q.breed) { where.push('breed = ?'); p.push(q.breed); }
    if (q.unit) { where.push('unit_code = ?'); p.push(q.unit); }
    if (q.status) { where.push('status = ?'); p.push(q.status); } else if (!q.all) where.push("status <> 'merged'");
    if (q.pedigreeOnly === '1') where.push('is_pedigree_only = 1');
    else if (q.pedigreeOnly !== 'any') where.push('is_pedigree_only = 0');
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const pg = paging(q);
    const total = await count(db, `SELECT COUNT(*) AS c FROM mes_animals ${w}`, p);
    const rows = await db.all(`SELECT * FROM mes_animals ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, p.concat([pg.size, pg.offset]));
    return { total, page: pg.page, pageSize: pg.size, rows };
  }

  const getAnimal = (id: IdLike): Promise<Row | null> => db.get('SELECT * FROM mes_animals WHERE id = ?', [Number(id)]);
  const findByRegId = (regId: string): Promise<Row | null> => db.get('SELECT * FROM mes_animals WHERE reg_id = ?', [regId]);
  const findByRfid = (rfid: string): Promise<Row[]> => db.all("SELECT * FROM mes_animals WHERE rfid = ? AND status <> 'merged'", [rfid]);

  async function animalDetail(id: IdLike): Promise<AnimalDetail> {
    const a = await getAnimal(id);
    if (!a) throw httpErr(404, 'Animal not found');
    const [sire, dam, events, weights, flags] = await Promise.all([
      a.sire_id ? getAnimal(a.sire_id) : null, a.dam_id ? getAnimal(a.dam_id) : null,
      db.all('SELECT * FROM mes_animal_events WHERE animal_id = ? ORDER BY id DESC', [a.id]),
      db.all('SELECT * FROM mes_weights WHERE animal_id = ? ORDER BY measured_at DESC LIMIT 50', [a.id]),
      db.all('SELECT * FROM mes_duplicate_flags WHERE (animal_id = ? OR candidate_id = ?) ORDER BY id DESC', [a.id, a.id])
    ]);
    return { animal: a, sire, dam, events, weights, duplicate_flags: flags };
  }

  // Identity attributes only; parentage goes through correctParent, group through events.
  async function updateAnimal(id: IdLike, b: AnimalUpdateInput, user: string): Promise<Row | null> {
    const a = await getAnimal(id);
    if (!a) throw httpErr(404, 'Animal not found');
    if (b.version != null && Number(b.version) !== a.version) throw httpErr(409, 'Record was changed by someone else; reload and retry');
    const fields = ['name', 'strain', 'rfid', 'qr_code', 'visual_id', 'entry_date'] as const;
    const changes: Partial<Record<typeof fields[number], string | null>> = {};
    for (const f of fields) if (b[f] !== undefined && (b[f] || null) !== a[f]) changes[f] = b[f] || null;
    if (changes.entry_date && !isDate(changes.entry_date)) throw httpErr(400, 'entry_date must be YYYY-MM-DD');
    if (!Object.keys(changes).length) return a;
    const sets = Object.keys(changes).map((f) => `${f} = ?`).join(', ');
    await db.run(`UPDATE mes_animals SET ${sets}, version = version + 1, updated_at = ? WHERE id = ?`, (Object.values(changes) as Param[]).concat([now(), a.id]));
    const before: Row = {}; Object.keys(changes).forEach((k) => { before[k] = a[k]; });
    await db.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, detail, username, created_at) VALUES (?,?,?,?,?,?)',
      [a.id, 'update', today(), JSON.stringify({ before, after: changes }), user, now()]);
    await audit({ module: 'MES', action: 'animal.update', username: user, entity: 'animal', entityId: a.reg_id, detail: { before, after: changes } });
    if (changes.rfid || changes.qr_code) {
      const updated = await getAnimal(a.id);
      const dups = await findDuplicates(db, updated as Row, a.id);
      for (const d of dups) await db.run('INSERT INTO mes_duplicate_flags (animal_id, candidate_id, reason, status, created_at) VALUES (?,?,?,?,?)', [a.id, d.id, d.reason, 'open', now()]);
    }
    return getAnimal(a.id);
  }

  // ------------------------------------------------------------ group events (MES-02)
  async function applyEvent(id: IdLike, b: AnimalEventInput, user: string): Promise<Row | null> {
    requireFields(b, ['event_type']);
    oneOf(b.event_type, ['transfer'].concat(Object.keys(EXIT_EVENTS)), 'event_type');
    const date = b.event_date || today();
    if (!isDate(date)) throw httpErr(400, 'event_date must be YYYY-MM-DD');
    const out = await db.tx(async (t) => {
      const a = await t.get('SELECT * FROM mes_animals WHERE id = ?', [Number(id)]);
      if (!a) throw httpErr(404, 'Animal not found');
      if (a.status !== 'active') throw httpErr(400, `Animal is ${a.status}; no further group events allowed`);
      if (a.is_pedigree_only) throw httpErr(400, 'Pedigree-only ancestors are not part of live inventory');
      if (a.birth_date && date < a.birth_date) throw httpErr(400, 'Event date is before birth date');
      if (b.event_type === 'sale' || b.event_type === 'slaughter') {
        // Food safety: no sale or slaughter during a medicine withdrawal period or an open quarantine.
        const wd = await t.get("SELECT medicine, withdrawal_until FROM mes_health_records WHERE animal_id = ? AND withdrawal_until IS NOT NULL AND withdrawal_until > ? ORDER BY withdrawal_until DESC LIMIT 1", [a.id, date]);
        if (wd) throw httpErr(400, `${a.reg_id} is in a withdrawal period for ${wd.medicine || 'a medicine'} until ${wd.withdrawal_until}`);
        const q = await t.get("SELECT start_date FROM mes_quarantines WHERE animal_id = ? AND status = 'open'", [a.id]);
        if (q) throw httpErr(400, `${a.reg_id} is in quarantine since ${q.start_date}; release it first`);
      }
      const detail: Record<string, unknown> = {};
      if (b.event_type === 'transfer') {
        requireFields(b, ['to_group']);
        if (b.to_group === a.group_code) throw httpErr(400, 'Animal is already in that group');
        checkGroupFit(await t.get('SELECT * FROM mes_groups WHERE code = ?', [b.to_group]), a);
        await t.run('UPDATE mes_animals SET group_code = ?, version = version + 1, updated_at = ? WHERE id = ?', [b.to_group, now(), a.id]);
      } else {
        if (b.event_type === 'sale') { detail.buyer = b.buyer || null; detail.price = b.price != null ? Number(b.price) : null; }
        if (b.event_type === 'cull' || b.event_type === 'death') detail.cause = b.cause || null;
        if (b.event_type === 'cancel') { requireFields(b, ['reason']); }
        await t.run('UPDATE mes_animals SET status = ?, version = version + 1, updated_at = ? WHERE id = ?', [exitStatus(b.event_type), now(), a.id]);
      }
      if (b.reason) detail.reason = b.reason;
      await t.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, from_group, to_group, detail, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [a.id, b.event_type, date, a.group_code, b.event_type === 'transfer' ? b.to_group : null, JSON.stringify(detail), user, now()]);
      return a;
    });
    await audit({ module: 'MES', action: `animal.${b.event_type}`, username: user, entity: 'animal', entityId: out.reg_id, detail: b });
    emit('mes.animal', { action: b.event_type, reg_id: out.reg_id });
    return getAnimal(out.id);
  }

  // Per-group movement summary for a period (inventory reconciliation).
  async function inventory(from: string | undefined, to: string | undefined): Promise<InventoryRow[]> {
    if (!isDate(from) || !isDate(to)) throw httpErr(400, 'from and to must be YYYY-MM-DD');
    const groups = await listGroups();
    const ev = await db.all(`SELECT e.event_type, e.from_group, e.to_group FROM mes_animal_events e JOIN mes_animals a ON a.id = e.animal_id
      WHERE a.is_pedigree_only = 0 AND e.event_date >= ? AND e.event_date <= ?`, [from, to]);
    return groups.map((g) => {
      const r: InventoryRow = { code: g.code, name: g.name, group_type: g.group_type, current: g.animals, registered: 0, transfer_in: 0, transfer_out: 0, culled: 0, dead: 0, slaughtered: 0, sold: 0, cancelled: 0, net: 0 };
      for (const e of ev) {
        const exit = exitStatus(e.event_type);
        if (e.event_type === 'register' && e.to_group === g.code) r.registered++;
        else if (e.event_type === 'transfer') { if (e.to_group === g.code) r.transfer_in++; if (e.from_group === g.code) r.transfer_out++; } else if (exit && e.from_group === g.code) r[exit]++;
      }
      r.net = r.registered + r.transfer_in - r.transfer_out - r.culled - r.dead - r.slaughtered - r.sold - r.cancelled;
      return r;
    });
  }

  // ------------------------------------------------------------ pedigree (MES-04)
  const pedRows = (q: Queryable): Promise<PedNode[]> => q.all('SELECT id, sire_id, dam_id FROM mes_animals') as Promise<PedNode[]>;

  async function loadCalc(): Promise<PedigreeCalc> {
    return new PedigreeCalc(await pedRows(db));
  }

  async function recalcInbreeding(ids?: number[] | null): Promise<number> {
    const calc = await loadCalc();
    const targets = ids || Array.from(calc.a.keys());
    await db.tx(async (t) => {
      for (const id of targets) await t.run('UPDATE mes_animals SET inbreeding_f = ? WHERE id = ?', [round(calc.inbreeding(id)), id]);
    });
    return targets.length;
  }

  async function pedigree(id: IdLike, depth?: string | number | null): Promise<PedigreeView> {
    const root = await getAnimal(id);
    if (!root) throw httpErr(404, 'Animal not found');
    const gens = Math.min(Math.max(Number(depth) || 4, 2), 8);
    const calc = await loadCalc();
    const cache = new Map<number, Row | null>();
    const fetch = async (aid: number): Promise<Row | null> => { if (!cache.has(aid)) cache.set(aid, await getAnimal(aid)); return cache.get(aid) as Row | null; };
    const node = async (aid: number | null | undefined, g: number): Promise<PedigreeTreeNode | null> => {
      if (aid == null) return null;
      const a = await fetch(aid);
      if (!a) return null;
      return {
        id: a.id, reg_id: a.reg_id, sex: a.sex, breed: a.breed, strain: a.strain, birth_date: a.birth_date, status: a.status,
        is_pedigree_only: a.is_pedigree_only, inbreeding_f: a.inbreeding_f,
        sire: g < gens ? await node(a.sire_id, g + 1) : undefined,
        dam: g < gens ? await node(a.dam_id, g + 1) : undefined
      };
    };
    const tree = await node(root.id, 1);
    const sire = root.sire_id ? await fetch(root.sire_id) : null;
    const dam = root.dam_id ? await fetch(root.dam_id) : null;
    const common = sire && dam ? calc.commonAncestors(sire.id, dam.id).slice(0, 20) : [];
    for (const c of common) { const a = await fetch(c.id); c.reg_id = a ? a.reg_id : String(c.id); }
    return {
      tree, generations: gens, inbreeding_f: round(calc.inbreeding(root.id)), depth_known: calc.generation(root.id),
      common_ancestors: common, validation: await validate(root, sire, dam),
      corrections: await db.all('SELECT * FROM mes_pedigree_corrections WHERE animal_id = ? ORDER BY id DESC', [root.id])
    };
  }

  async function validate(a: Row, sire: Row | null, dam: Row | null): Promise<ValidationCheck[]> {
    const checks: ValidationCheck[] = [];
    const add = (item: string, ok: boolean, note?: string, warnOnly?: boolean): number => checks.push({ item, result: ok ? 'passed' : warnOnly ? 'warning' : 'failed', note: note || '' });
    add('Individual number format', /^[A-Za-z0-9-]{1,32}$/.test(a.individual_no));
    const dupReg = await count(db, 'SELECT COUNT(*) AS c FROM mes_animals WHERE reg_id = ?', [a.reg_id]);
    add('Registration number uniqueness', dupReg === 1);
    add('Birth date validity', !a.birth_date || (isDate(a.birth_date) && a.birth_date <= today()), a.birth_date ? '' : 'No birth date recorded', !a.birth_date);
    const roles: [string, Row | null, string][] = [['Father (sire)', sire, 'M'], ['Mother (dam)', dam, 'F']];
    for (const [role, p, sex] of roles) {
      if (!p) { add(`${role} registration`, false, 'Not recorded', true); continue; }
      const issues: string[] = [];
      if (p.sex !== sex) issues.push('wrong sex');
      if (p.species !== a.species) issues.push('different species');
      if (p.birth_date && a.birth_date && p.birth_date >= a.birth_date) issues.push('not born before offspring');
      if (p.status === 'merged') issues.push('merged record');
      add(`${role} registration & relationship`, !issues.length, issues.join(', '));
    }
    const parents = [sire, dam].filter((p): p is Row => Boolean(p));
    add('Breed consistency (individual / parents)', parents.every((p) => p.breed === a.breed), parents.some((p) => p.breed !== a.breed) ? 'Crossbred or inconsistent breed' : '', true);
    add('Strain consistency (individual / parents)', parents.every((p) => !p.strain || !a.strain || p.strain === a.strain), '', true);
    return checks;
  }

  // Parent correction: verified registered parent only; preserves dependent records, recalculates F.
  async function correctParent(id: IdLike, b: ParentCorrectionInput, user: string): Promise<{ animal: Row | null; recalculated: number }> {
    requireFields(b, ['role', 'reason']);
    oneOf(b.role, ['sire', 'dam'], 'role');
    const newId = b.parent_id ? Number(b.parent_id) : null;
    const res = await db.tx(async (t) => {
      const a = await t.get('SELECT * FROM mes_animals WHERE id = ?', [Number(id)]);
      if (!a) throw httpErr(404, 'Animal not found');
      if (newId != null) {
        await loadParent(t, newId, b.role === 'sire' ? 'Sire' : 'Dam', a);
        const rows = await pedRows(t);
        if (createsCycle(rows, a.id, newId)) throw httpErr(400, 'Rejected: this parent is a descendant of the animal (pedigree cycle)');
      }
      const col = b.role === 'sire' ? 'sire_id' : 'dam_id';
      const old = a[col];
      if (old === newId) throw httpErr(400, 'No change');
      await t.run(`UPDATE mes_animals SET ${col} = ?, version = version + 1, updated_at = ? WHERE id = ?`, [newId, now(), a.id]);
      await t.run('INSERT INTO mes_pedigree_corrections (animal_id, parent_role, old_parent_id, new_parent_id, reason, username, created_at) VALUES (?,?,?,?,?,?,?)',
        [a.id, b.role, old, newId, b.reason, user, now()]);
      await t.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, detail, username, created_at) VALUES (?,?,?,?,?,?)',
        [a.id, 'parent_correction', today(), JSON.stringify({ role: b.role, old, new: newId, reason: b.reason }), user, now()]);
      return { a, old };
    });
    const affected = await recalcAffected(res.a.id);
    await audit({ module: 'MES', action: 'pedigree.correct', username: user, entity: 'animal', entityId: res.a.reg_id, detail: { role: b.role, old: res.old, new: newId, reason: b.reason, recalculated: affected } });
    return { animal: await getAnimal(res.a.id), recalculated: affected };
  }

  async function recalcAffected(id: number): Promise<number> {
    const rows = await pedRows(db);
    const ids = [id].concat(Array.from(descendants(rows, id)));
    await recalcInbreeding(ids);
    return ids.length;
  }

  async function kinship(aId: IdLike, bId: IdLike): Promise<KinshipResult> {
    const [a, b] = await Promise.all([getAnimal(aId), getAnimal(bId)]);
    if (!a || !b) throw httpErr(404, 'Animal not found');
    const calc = await loadCalc();
    const k = calc.kinship(a.id, b.id);
    const res: { a: string; b: string; kinship: number; offspring_inbreeding?: number } = { a: a.reg_id, b: b.reg_id, kinship: round(k) };
    if (a.sex !== b.sex) res.offspring_inbreeding = round(k);
    return Object.assign(res, { common_ancestors: calc.commonAncestors(a.id, b.id).slice(0, 20) });
  }

  // ------------------------------------------------------------ duplicates (MES-01 / MES-04)
  async function listDuplicates(status?: string | null): Promise<Row[]> {
    const rows = await db.all('SELECT * FROM mes_duplicate_flags WHERE status = ? ORDER BY id DESC', [status || 'open']);
    for (const r of rows) { r.animal = await getAnimal(r.animal_id); r.candidate = await getAnimal(r.candidate_id); }
    return rows;
  }

  // Human decision only. "merge" reassigns offspring, events and weights to the kept record,
  // marks the other as merged (never physically deleted) and recalculates coefficients.
  async function resolveDuplicate(flagId: IdLike, b: ResolveDuplicateInput, user: string): Promise<ResolveResult> {
    oneOf(b.action, ['distinct', 'merge'], 'action');
    const res = await db.tx(async (t): Promise<{ flag: Row; keep?: Row; drop?: Row; reassigned?: number }> => {
      const f = await t.get('SELECT * FROM mes_duplicate_flags WHERE id = ?', [Number(flagId)]);
      if (!f) throw httpErr(404, 'Flag not found');
      if (f.status !== 'open') throw httpErr(400, 'Flag already resolved');
      if (b.action === 'distinct') {
        await t.run('UPDATE mes_duplicate_flags SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?', ['distinct', b.note || null, user, now(), f.id]);
        return { flag: f };
      }
      const keepId = Number(b.keep_id);
      if (![f.animal_id, f.candidate_id].includes(keepId)) throw httpErr(400, 'keep_id must be one of the two flagged animals');
      const dropId: number = keepId === f.animal_id ? f.candidate_id : f.animal_id;
      const keep = (await t.get('SELECT * FROM mes_animals WHERE id = ?', [keepId])) as Row;
      const drop = (await t.get('SELECT * FROM mes_animals WHERE id = ?', [dropId])) as Row;
      if (keep.sex !== drop.sex || keep.species !== drop.species) throw httpErr(400, 'Cannot merge animals of different sex or species');
      if (drop.status === 'merged' || keep.status === 'merged') throw httpErr(400, 'One of the records is already merged');
      // Reassign verified offspring first.
      const sOff = await t.run('UPDATE mes_animals SET sire_id = ?, version = version + 1, updated_at = ? WHERE sire_id = ?', [keepId, now(), dropId]);
      const dOff = await t.run('UPDATE mes_animals SET dam_id = ?, version = version + 1, updated_at = ? WHERE dam_id = ?', [keepId, now(), dropId]);
      const rows = await pedRows(t);
      for (const r of rows) if (r.id !== keepId && r.id !== dropId && (r.sire_id === keepId || r.dam_id === keepId) && createsCycle(rows, r.id, keepId)) throw httpErr(400, 'Merge would create a pedigree cycle');
      await t.run('UPDATE mes_animal_events SET animal_id = ? WHERE animal_id = ?', [keepId, dropId]);
      await t.run('UPDATE mes_weights SET animal_id = ? WHERE animal_id = ?', [keepId, dropId]);
      await t.run("UPDATE mes_animals SET status = 'merged', merged_into = ?, version = version + 1, updated_at = ? WHERE id = ?", [keepId, now(), dropId]);
      await t.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, detail, username, created_at) VALUES (?,?,?,?,?,?)',
        [keepId, 'merge', today(), JSON.stringify({ merged: drop.reg_id, offspring_reassigned: sOff.changes + dOff.changes, note: b.note || null }), user, now()]);
      await t.run('UPDATE mes_duplicate_flags SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?',
        ['merged', JSON.stringify({ kept: keep.reg_id, merged: drop.reg_id, note: b.note || null }), user, now(), f.id]);
      await t.run("UPDATE mes_duplicate_flags SET status = 'superseded', resolved_by = ?, resolved_at = ? WHERE status = 'open' AND (animal_id = ? OR candidate_id = ?)", [user, now(), dropId, dropId]);
      return { flag: f, keep, drop, reassigned: sOff.changes + dOff.changes };
    });
    let recalculated = 0;
    if (res.keep) recalculated = await recalcAffected(res.keep.id);
    await audit({ module: 'MES', action: `duplicate.${b.action}`, username: user, entity: 'duplicate_flag', entityId: flagId, level: b.action === 'merge' ? 'WARN' : 'INFO',
      detail: res.keep ? { kept: res.keep.reg_id, merged: (res.drop as Row).reg_id, offspring_reassigned: res.reassigned, recalculated } : { note: b.note || null } });
    return { ok: true, recalculated, offspring_reassigned: res.reassigned || 0 };
  }

  // ------------------------------------------------------------ weights (MES-07 official records)
  // Called by CPS forwarder. Idempotent on the CPS event uid (ARCH-04 replay safety).
  async function recordWeightFromCps(ev: CpsReading): Promise<CpsWeightResult> {
    const existing = await db.get('SELECT id FROM mes_weights WHERE cps_event_uid = ?', [ev.event_uid]);
    if (existing) return { status: 'duplicate', id: existing.id };
    // animal_id is set only when an operator resolved an unmatched/ambiguous reading.
    const matches = ev.animal_id ? [await getAnimal(ev.animal_id)].filter((x): x is Row => Boolean(x)) : ev.animal_rfid ? await findByRfid(ev.animal_rfid) : [];
    if (matches.length === 0) return { status: 'unmatched' };
    if (matches.length > 1) return { status: 'ambiguous' }; // VIS-04: operator confirmation required
    const r = await db.run('INSERT INTO mes_weights (animal_id, weight_kg, measured_at, source, device_code, cps_event_uid, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [matches[0].id, ev.value_num, ev.captured_at, 'cps', ev.device_code, ev.event_uid, 'cps', now()]);
    emit('mes.weight', { reg_id: matches[0].reg_id, kg: ev.value_num });
    return { status: 'recorded', id: r.lastId, reg_id: matches[0].reg_id };
  }

  async function recordVitalFromCps(ev: CpsVitalReading): Promise<CpsVitalResult> {
    const existing = await db.get('SELECT id FROM mes_vital_signs WHERE cps_event_uid = ?', [ev.event_uid]);
    if (existing) return { status: 'duplicate', id: existing.id };
    const kind = Object.keys(VITAL_KINDS).find((k) => VITAL_KINDS[k].cps && VITAL_KINDS[k].cps === ev.data_type);
    if (!kind) return { status: 'invalid', error: `MES does not keep ${ev.data_type} readings per animal` };
    const spec = VITAL_KINDS[kind];
    if (!(ev.value_num >= spec.min && ev.value_num <= spec.max)) return { status: 'invalid', error: `${kind} ${ev.value_num} is outside ${spec.min}..${spec.max} ${spec.unit}` };
    const matches = ev.animal_id ? [await getAnimal(ev.animal_id)].filter((x): x is Row => Boolean(x)) : ev.animal_rfid ? await findByRfid(ev.animal_rfid) : [];
    if (matches.length === 0) return { status: 'unmatched' };
    if (matches.length > 1) return { status: 'ambiguous' };
    const r = await db.run('INSERT INTO mes_vital_signs (animal_id, kind, value, unit, measured_at, source, device_code, cps_event_uid, username, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [matches[0].id, kind, ev.value_num, spec.unit, ev.captured_at, 'cps', ev.device_code, ev.event_uid, 'cps', now()]);
    emit('mes.vital', { reg_id: matches[0].reg_id, kind, value: ev.value_num });
    return { status: 'recorded', id: r.lastId, reg_id: matches[0].reg_id, kind };
  }

  async function addManualWeight(id: IdLike, b: ManualWeightInput, user: string): Promise<{ id: number | null }> {
    requireFields(b, ['weight_kg']);
    const kg = Number(b.weight_kg);
    if (!(kg > 0 && kg < 5000)) throw httpErr(400, 'weight_kg must be between 0 and 5000');
    const a = await getAnimal(id);
    if (!a) throw httpErr(404, 'Animal not found');
    const at = b.measured_at || now();
    const r = await db.run('INSERT INTO mes_weights (animal_id, weight_kg, measured_at, source, username, created_at) VALUES (?,?,?,?,?,?)', [a.id, kg, at, 'manual', user, now()]);
    await audit({ module: 'MES', action: 'weight.manual', username: user, entity: 'animal', entityId: a.reg_id, detail: { kg, at } });
    return { id: r.lastId };
  }

  async function listWeights(q: PageQuery): Promise<Paged<WeightRow>> {
    const pg = paging(q);
    const total = await count(db, 'SELECT COUNT(*) AS c FROM mes_weights');
    const rows: WeightRow[] = await db.all(`SELECT w.*, a.reg_id, a.group_code, a.sex FROM mes_weights w JOIN mes_animals a ON a.id = w.animal_id
      ORDER BY w.measured_at DESC LIMIT ? OFFSET ?`, [pg.size, pg.offset]);
    // Previous weight and average daily gain per row.
    for (const r of rows) {
      const prev = await db.get('SELECT weight_kg, measured_at FROM mes_weights WHERE animal_id = ? AND measured_at < ? ORDER BY measured_at DESC LIMIT 1', [r.animal_id, r.measured_at]);
      if (prev) {
        r.previous_kg = prev.weight_kg;
        const days = (new Date(r.measured_at).getTime() - new Date(prev.measured_at).getTime()) / 86400000;
        r.adg = days >= 1 ? round((r.weight_kg - prev.weight_kg) / days, 3) : null;
      }
    }
    return { total, page: pg.page, pageSize: pg.size, rows };
  }

  // ------------------------------------------------------------ dashboards
  // Live animals of one production unit by group type (used by ERP farm pages).
  async function unitBreakdown(unitCode: string): Promise<UnitBreakdownRow[]> {
    const rows = await db.all(`SELECT g.group_type, COUNT(*) AS n FROM mes_animals a JOIN mes_groups g ON g.code = a.group_code
      WHERE a.unit_code = ? AND a.status = 'active' AND a.is_pedigree_only = 0 GROUP BY g.group_type`, [unitCode]);
    const m = new Map(rows.map((r): [unknown, number] => [r.group_type, r.n]));
    return GROUP_TYPES.map((t) => ({ group_type: t, n: m.get(t) || 0 }));
  }

  async function summary(): Promise<MesSummary> {
    const groups = await listGroups();
    const byGroupType: Record<string, number> = {};
    groups.forEach((g) => { byGroupType[g.group_type] = (byGroupType[g.group_type] || 0) + g.animals; });
    const live = await count(db, `SELECT COUNT(*) AS c FROM mes_animals WHERE ${LIVE}`);
    const bySpecies = await db.all(`SELECT species, COUNT(*) AS n FROM mes_animals WHERE ${LIVE} GROUP BY species ORDER BY n DESC`);
    const byUnit = await db.all(`SELECT unit_code, COUNT(*) AS n FROM mes_animals WHERE ${LIVE} GROUP BY unit_code`);
    const t = today();
    const todayEvents = await db.all('SELECT event_type, COUNT(*) AS n FROM mes_animal_events WHERE event_date = ? GROUP BY event_type', [t]);
    const openDup = await count(db, "SELECT COUNT(*) AS c FROM mes_duplicate_flags WHERE status = 'open'");
    const pedigreeOnly = await count(db, 'SELECT COUNT(*) AS c FROM mes_animals WHERE is_pedigree_only = 1');
    const highF = await count(db, `SELECT COUNT(*) AS c FROM mes_animals WHERE ${LIVE} AND inbreeding_f >= 0.0625`);
    const recent = await db.all('SELECT e.*, a.reg_id FROM mes_animal_events e JOIN mes_animals a ON a.id = e.animal_id ORDER BY e.event_date DESC, e.id DESC LIMIT 10');
    const monthly = await db.all("SELECT substr(event_date, 1, 7) AS month, event_type, COUNT(*) AS n FROM mes_animal_events WHERE event_date >= ? GROUP BY substr(event_date, 1, 7), event_type ORDER BY month",
      [new Date(Date.now() - 183 * 86400000).toISOString().slice(0, 10)]);
    const weightsToday = await count(db, 'SELECT COUNT(*) AS c FROM mes_weights WHERE substr(measured_at, 1, 10) = ?', [t]);
    return { live, groups, byGroupType, bySpecies, byUnit, todayEvents, openDuplicates: openDup, pedigreeOnly, highInbreeding: highF, recent, monthly, weightsToday };
  }

  return {
    GROUP_TYPES, SPECIES, ensureDefaultGroups, listUnits, createUnit, listGroups, createGroup, register, listAnimals, getAnimal, findByRegId, findByRfid,
    animalDetail, updateAnimal, applyEvent, inventory, pedigree, correctParent, recalcInbreeding, kinship, listDuplicates, resolveDuplicate,
    recordWeightFromCps, recordVitalFromCps, addManualWeight, listWeights, summary, unitBreakdown
  };
}

export type MesService = ReturnType<typeof createMesService>;

function round(x: number, d?: number): number { const m = Math.pow(10, d == null ? 6 : d); return Math.round(x * m) / m; }
