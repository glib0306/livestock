// ERP service: enterprise resources (ARCH-01). Only this module touches the erp_* tables.
// Livestock figures come from the MES service, never from the mes_* tables directly.
import { now, httpErr, requireFields, oneOf, qs } from '../../server/src/core/util';
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { MesService } from '../../mes/api/service';

const UNIT_TYPES = ['Enterprise', 'Department', 'Regional Office', 'Farm'] as const;
const FEED_CATEGORIES = ['Concentrate', 'Roughage', 'By-product', 'Additive', 'Premix', 'Medicine', 'Material'] as const;
const MOVE_KINDS = ['receipt', 'issue', 'adjustment'] as const;

/** Request body of a save/move call (JSON from the client). */
type Body = Row;
type Id = string | number | null;

export type OrgNode = Row & { children: OrgNode[]; farms: Row[] };
export type FarmRow = Row & { livestock: number | null };
export type FarmDetail = Row & { livestock: number; byGroup: { group_type: string; n: number }[] };
export type ItemRow = Row & { value: number; low: boolean; expired: boolean };

export interface ErpDashboard {
  livestock: number;
  byGroupType: Record<string, number>;
  bySpecies: Row[];
  byFarm: { unit_code: string; farm: string; n: number }[];
  monthly: Row[];
  farms: number;
  orgUnits: number;
  feedTonnes: number;
  medicineKg: number;
  stockValue: number;
  materialItems: number;
  lowStock: { code: string; name: string; qty: number; unit: string; reorder: number }[];
  expired: { code: string; name: string; expiry: string }[];
  openDuplicates: number;
  todayEvents: Row[];
}

export function createErpService({ db, mes, audit }: { db: DomainDb; mes: MesService; audit: AuditFn }) {
  // ------------------------------------------------------------ organization (ERP-01)
  async function orgTree(): Promise<OrgNode[]> {
    const rows = await db.all('SELECT * FROM erp_org_units ORDER BY id');
    const farms = await db.all('SELECT id, code, name, org_unit_id, farm_type, status FROM erp_farms ORDER BY name');
    const byId = new Map<unknown, OrgNode>(rows.map((r) => [r.id, Object.assign(r, { children: [] as OrgNode[], farms: [] as Row[] })]));
    const roots: OrgNode[] = [];
    rows.forEach((r) => { (r.parent_id && byId.has(r.parent_id) ? byId.get(r.parent_id)!.children : roots).push(r as OrgNode); });
    farms.forEach((f) => { if (byId.has(f.org_unit_id)) byId.get(f.org_unit_id)!.farms.push(f); });
    return roots;
  }

  async function saveOrg(id: Id, b: Body, user: string): Promise<Row | null> {
    requireFields(b, ['code', 'name', 'unit_type']);
    oneOf(b.unit_type, UNIT_TYPES, 'unit_type');
    const parent = b.parent_id ? Number(b.parent_id) : null;
    if (parent && !(await db.get('SELECT id FROM erp_org_units WHERE id = ?', [parent]))) throw httpErr(400, 'Parent unit not found');
    const clash = await db.get('SELECT id FROM erp_org_units WHERE code = ?', [b.code]);
    if (clash && clash.id !== Number(id)) throw httpErr(409, 'Unit code already used');
    const vals: Param[] = [b.code, b.name, b.unit_type, parent, b.contact || null, b.phone || null, b.email || null, b.address || null, b.status || 'active', b.description || null];
    if (id) {
      if (parent && (await isDescendant(Number(id), parent))) throw httpErr(400, 'A unit cannot be moved under itself or its own sub-unit');
      await db.run('UPDATE erp_org_units SET code=?, name=?, unit_type=?, parent_id=?, contact=?, phone=?, email=?, address=?, status=?, description=? WHERE id = ?', vals.concat([Number(id)]));
    } else {
      id = (await db.run('INSERT INTO erp_org_units (code, name, unit_type, parent_id, contact, phone, email, address, status, description, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', vals.concat([now()]))).lastId;
    }
    await audit({ module: 'ERP', action: 'org.save', username: user, entity: 'org_unit', entityId: b.code });
    return db.get('SELECT * FROM erp_org_units WHERE id = ?', [Number(id)]);
  }

  async function isDescendant(rootId: number, candidate: number): Promise<boolean> {
    let cur: number | null = candidate;
    const seen = new Set<number>();
    while (cur && !seen.has(cur)) {
      if (cur === rootId) return true;
      seen.add(cur);
      const r: Row | null = await db.get('SELECT parent_id FROM erp_org_units WHERE id = ?', [cur]);
      cur = r ? r.parent_id : null;
    }
    return false;
  }

  async function deleteOrg(id: Id, user: string): Promise<{ ok: true }> {
    const u = await db.get('SELECT * FROM erp_org_units WHERE id = ?', [Number(id)]);
    if (!u) throw httpErr(404, 'Unit not found');
    if ((await db.get('SELECT COUNT(*) AS c FROM erp_org_units WHERE parent_id = ?', [u.id]))!.c) throw httpErr(400, 'Unit has sub-units; move or delete them first');
    if ((await db.get('SELECT COUNT(*) AS c FROM erp_farms WHERE org_unit_id = ?', [u.id]))!.c) throw httpErr(400, 'Unit has farms; reassign them first');
    await db.run('DELETE FROM erp_org_units WHERE id = ?', [u.id]);
    await audit({ module: 'ERP', level: 'WARN', action: 'org.delete', username: user, entity: 'org_unit', entityId: u.code });
    return { ok: true };
  }

  // ------------------------------------------------------------ farms (ERP-02)
  async function listFarms(): Promise<FarmRow[]> {
    const farms = await db.all('SELECT f.*, o.name AS org_name FROM erp_farms f LEFT JOIN erp_org_units o ON o.id = f.org_unit_id ORDER BY f.code');
    const { byUnit } = await mes.summary();
    const m = new Map<unknown, number>(byUnit.map((u: Row) => [u.unit_code, u.n]));
    return farms.map((f) => Object.assign(f, { livestock: f.production_unit_code ? m.get(f.production_unit_code) || 0 : null }));
  }

  async function farmDetail(id: Id): Promise<FarmDetail> {
    const f = await db.get('SELECT f.*, o.name AS org_name FROM erp_farms f LEFT JOIN erp_org_units o ON o.id = f.org_unit_id WHERE f.id = ?', [Number(id)]);
    if (!f) throw httpErr(404, 'Farm not found');
    const byGroup: { group_type: string; n: number }[] = f.production_unit_code ? await mes.unitBreakdown(f.production_unit_code) : [];
    const total = byGroup.reduce((s, x) => s + x.n, 0);
    return Object.assign(f, { livestock: total, byGroup });
  }

  async function saveFarm(id: Id, b: Body, user: string): Promise<Row | null> {
    requireFields(b, ['code', 'name']);
    const clash = await db.get('SELECT id FROM erp_farms WHERE code = ?', [b.code]);
    if (clash && clash.id !== Number(id)) throw httpErr(409, 'Farm code already used');
    if (b.org_unit_id && !(await db.get('SELECT id FROM erp_org_units WHERE id = ?', [Number(b.org_unit_id)]))) throw httpErr(400, 'Organization unit not found');
    if (b.production_unit_code && !(await mes.listUnits()).some((u: Row) => u.unit_code === b.production_unit_code)) throw httpErr(400, 'Production unit code is not registered in MES');
    const vals: Param[] = [b.code, b.name, b.org_unit_id ? Number(b.org_unit_id) : null, b.farm_type || null, b.manager || null, b.phone || null, b.email || null,
      b.address || null, b.area_ha === '' || b.area_ha == null ? null : Number(b.area_ha), b.capacity === '' || b.capacity == null ? null : Number(b.capacity),
      b.production_unit_code || null, b.status || 'active', b.description || null];
    if (id) await db.run('UPDATE erp_farms SET code=?, name=?, org_unit_id=?, farm_type=?, manager=?, phone=?, email=?, address=?, area_ha=?, capacity=?, production_unit_code=?, status=?, description=? WHERE id = ?', vals.concat([Number(id)]));
    else id = (await db.run('INSERT INTO erp_farms (code, name, org_unit_id, farm_type, manager, phone, email, address, area_ha, capacity, production_unit_code, status, description, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', vals.concat([now()]))).lastId;
    await audit({ module: 'ERP', action: 'farm.save', username: user, entity: 'farm', entityId: b.code });
    return db.get('SELECT * FROM erp_farms WHERE id = ?', [Number(id)]);
  }

  async function deleteFarm(id: Id, user: string): Promise<{ ok: true }> {
    const f = await db.get('SELECT * FROM erp_farms WHERE id = ?', [Number(id)]);
    if (!f) throw httpErr(404, 'Farm not found');
    await db.run('DELETE FROM erp_farms WHERE id = ?', [f.id]);
    await audit({ module: 'ERP', level: 'WARN', action: 'farm.delete', username: user, entity: 'farm', entityId: f.code });
    return { ok: true };
  }

  // ------------------------------------------------------------ feed & material (ERP-04)
  async function listItems(q: Record<string, unknown>): Promise<ItemRow[]> {
    const where: string[] = []; const p: Param[] = [];
    const category = qs(q.category); const text = qs(q.q);
    if (category) { where.push('category = ?'); p.push(category); }
    if (text) { where.push('(code LIKE ? OR name LIKE ?)'); p.push(`%${text}%`, `%${text}%`); }
    const rows = await db.all(`SELECT * FROM erp_feed_items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY code`, p);
    const today = new Date().toISOString().slice(0, 10);
    return rows.map((r) => Object.assign(r, {
      value: Math.round(r.stock_qty * r.unit_price * 100) / 100,
      low: r.stock_qty <= r.reorder_level,
      expired: !!(r.expiry && r.expiry < today)
    }));
  }

  async function saveItem(id: Id, b: Body, user: string): Promise<Row | null> {
    requireFields(b, ['code', 'name', 'category', 'unit']);
    oneOf(b.category, FEED_CATEGORIES, 'category');
    const price = Number(b.unit_price || 0); const reorder = Number(b.reorder_level || 0);
    if (price < 0 || reorder < 0) throw httpErr(400, 'Price and reorder level cannot be negative');
    const clash = await db.get('SELECT id FROM erp_feed_items WHERE code = ?', [b.code]);
    if (clash && clash.id !== Number(id)) throw httpErr(409, 'Item code already used');
    if (id) {
      await db.run('UPDATE erp_feed_items SET code=?, name=?, category=?, unit=?, unit_price=?, reorder_level=?, lot=?, expiry=?, status=? WHERE id = ?',
        [b.code, b.name, b.category, b.unit, price, reorder, b.lot || null, b.expiry || null, b.status || 'active', Number(id)]);
    } else {
      // Opening stock is recorded as a receipt so the movement ledger always explains the balance.
      const qty = Number(b.stock_qty || 0);
      if (qty < 0) throw httpErr(400, 'Opening stock cannot be negative');
      id = await db.tx(async (t) => {
        const r = await t.run('INSERT INTO erp_feed_items (code, name, category, unit, stock_qty, unit_price, reorder_level, lot, expiry, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [b.code, b.name, b.category, b.unit, qty, price, reorder, b.lot || null, b.expiry || null, 'active', now()]);
        if (qty) await t.run('INSERT INTO erp_stock_movements (item_id, kind, qty, balance_after, ref, note, username, ts) VALUES (?,?,?,?,?,?,?,?)', [r.lastId, 'receipt', qty, qty, 'OPENING', 'Opening balance', user, now()]);
        return r.lastId;
      });
    }
    await audit({ module: 'ERP', action: 'item.save', username: user, entity: 'feed_item', entityId: b.code });
    return db.get('SELECT * FROM erp_feed_items WHERE id = ?', [Number(id)]);
  }

  async function moveStock(id: Id, b: Body, user: string): Promise<{ balance: number }> {
    oneOf(b.kind, MOVE_KINDS, 'kind');
    const kind: typeof MOVE_KINDS[number] = b.kind;
    const qty = Number(b.qty);
    if (!isFinite(qty) || qty === 0) throw httpErr(400, 'qty must be a non-zero number');
    if (kind !== 'adjustment' && qty < 0) throw httpErr(400, 'Use a positive quantity for receipts and issues');
    const out = await db.tx(async (t) => {
      const it = await t.get('SELECT * FROM erp_feed_items WHERE id = ?', [Number(id)]);
      if (!it) throw httpErr(404, 'Item not found');
      const delta = kind === 'issue' ? -qty : qty;
      const bal = Math.round((it.stock_qty + delta) * 1000) / 1000;
      if (bal < 0) throw httpErr(400, `Insufficient stock: ${it.stock_qty} ${it.unit} available`);
      await t.run('UPDATE erp_feed_items SET stock_qty = ? WHERE id = ?', [bal, it.id]);
      await t.run('INSERT INTO erp_stock_movements (item_id, kind, qty, balance_after, ref, note, username, ts) VALUES (?,?,?,?,?,?,?,?)', [it.id, kind, delta, bal, b.ref || null, b.note || null, user, now()]);
      return { it, bal, delta };
    });
    await audit({ module: 'ERP', action: `stock.${kind}`, username: user, entity: 'feed_item', entityId: out.it.code, detail: { qty: out.delta, balance: out.bal, ref: b.ref } });
    return { balance: out.bal };
  }

  const movements = (id: Id): Promise<Row[]> => db.all('SELECT * FROM erp_stock_movements WHERE item_id = ? ORDER BY id DESC LIMIT 200', [Number(id)]);

  // ------------------------------------------------------------ dashboard (ERP-03 overview)
  async function dashboard(): Promise<ErpDashboard> {
    const [m, items, farms, orgCount] = await Promise.all([mes.summary(), listItems({}), db.all('SELECT * FROM erp_farms'), db.get('SELECT COUNT(*) AS c FROM erp_org_units')]);
    const feedTonnes = items.filter((i) => i.category !== 'Medicine' && i.category !== 'Material').reduce((s, i) => s + (i.unit === 't' ? i.stock_qty : i.unit === 'kg' ? i.stock_qty / 1000 : 0), 0);
    const medicineKg = items.filter((i) => i.category === 'Medicine').reduce((s, i) => s + (i.unit === 'kg' ? i.stock_qty : i.unit === 't' ? i.stock_qty * 1000 : 0), 0);
    const unitMap = new Map<unknown, string>(farms.filter((f) => f.production_unit_code).map((f) => [f.production_unit_code, f.name]));
    return {
      livestock: m.live, byGroupType: m.byGroupType, bySpecies: m.bySpecies,
      byFarm: m.byUnit.map((u: Row) => ({ unit_code: u.unit_code, farm: unitMap.get(u.unit_code) || `Unit ${u.unit_code}`, n: u.n })),
      monthly: m.monthly, farms: farms.length, orgUnits: orgCount!.c,
      feedTonnes: Math.round(feedTonnes * 10) / 10, medicineKg: Math.round(medicineKg * 10) / 10,
      stockValue: Math.round(items.reduce((s, i) => s + i.value, 0) * 100) / 100,
      materialItems: items.filter((i) => i.category === 'Material').length,
      lowStock: items.filter((i) => i.low).map((i) => ({ code: i.code, name: i.name, qty: i.stock_qty, unit: i.unit, reorder: i.reorder_level })),
      expired: items.filter((i) => i.expired).map((i) => ({ code: i.code, name: i.name, expiry: i.expiry })),
      openDuplicates: m.openDuplicates, todayEvents: m.todayEvents
    };
  }

  return { UNIT_TYPES, FEED_CATEGORIES, orgTree, saveOrg, deleteOrg, listFarms, farmDetail, saveFarm, deleteFarm, listItems, saveItem, moveStock, movements, dashboard };
}

export type ErpService = ReturnType<typeof createErpService>;
