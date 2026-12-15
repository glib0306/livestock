// CPS service: physical acquisition and device integration (ARCH-01).
// Only this module touches the cps_* tables. Raw readings are always stored first, so
// acquisition keeps working when MES (or, later, the AI engine) is unavailable;
// the forwarder replays pending events idempotently (ARCH-04, AT-08).
import type { EventEmitter } from 'events';
import { now, httpErr, requireFields, oneOf, paging, qs, sha256 } from '../../server/src/core/util';
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { MesService, CpsReading, CpsVitalReading } from '../../mes/api/service';

const CATEGORIES = ['RFID', 'Weighing', 'Feeding', 'Environment', 'Camera', 'Medical', 'Other'] as const;
const PROTOCOLS = ['USB', 'RS232', 'RS485', 'Modbus RTU', 'Modbus TCP', 'Bluetooth', 'MQTT', 'TCP/IP', 'WebSocket', 'HTTP'] as const;

export type DataTypeSpec = { numeric: true; unit: string; min: number; max: number } | { numeric: false };
const DATA_TYPES: Record<string, DataTypeSpec> = {
  animal_id: { numeric: false },
  weight: { numeric: true, unit: 'kg', min: 0.1, max: 5000 },
  temperature: { numeric: true, unit: '°C', min: -40, max: 80 },
  humidity: { numeric: true, unit: '%', min: 0, max: 100 },
  feed_amount: { numeric: true, unit: 'kg', min: 0, max: 50000 },
  activity: { numeric: true, unit: 'count', min: 0, max: 1e9 },
  image: { numeric: false },
  other: { numeric: false }
};
const FORWARDED = ['weight', 'temperature', 'activity', 'feed_amount'];
const ONLINE_MS = 2 * 60 * 1000;
const STANDBY_MS = 60 * 60 * 1000;

export type DeviceState = 'disabled' | 'offline' | 'online' | 'standby';
export type DeviceRow = Row & { status: DeviceState };
export interface IngestResult { duplicate: boolean; event: Row }
export interface EventPage { total: number; page: number; pageSize: number; rows: Row[] }
export interface ForwardCounts { processed: number; recorded: number; review: number; failed: number }
export type ForwardResult = { skipped: true } | (ForwardCounts & { skipped?: undefined });
export interface IdentifyMatch {
  id: number; reg_id: string; rfid: string | null; sex: string; breed: string | null;
  group_code: string | null; status: string; birth_date: string | null;
}
export interface IdentifyResult { tag: string; matches: IdentifyMatch[]; ambiguous: boolean }
export interface CpsStats {
  devices: { total: number; online: number; standby: number; offline: number; byCategory: Record<string, { total: number; online: number }> };
  today: { total: number; rejected: number; acceptance: number | null; byType: Row[] };
  forward: Row[]; series: Row[]; latest: Row[]; latestWeight: Row | null; latestTemp: Row | null;
}

export function createCpsService({ db, mes, audit, bus }: { db: DomainDb; mes: MesService; audit: AuditFn; bus: EventEmitter }) {
  const emit = (topic: string, data: unknown): boolean => bus && bus.emit('broadcast', { topic, data });

  function deviceState(d: Row): DeviceState {
    if (!d.enabled) return 'disabled';
    if (!d.last_seen) return 'offline';
    const age = Date.now() - new Date(d.last_seen).getTime();
    return age <= ONLINE_MS ? 'online' : age <= STANDBY_MS ? 'standby' : 'offline';
  }

  // ------------------------------------------------------------ devices (CPS-07)
  async function listDevices(): Promise<DeviceRow[]> {
    return (await db.all('SELECT * FROM cps_devices ORDER BY device_code')).map((d) => Object.assign(d, { status: deviceState(d) }));
  }

  async function createDevice(b: Row, user: string): Promise<DeviceRow | undefined> {
    requireFields(b, ['device_code', 'name', 'category']);
    oneOf(b.category, CATEGORIES, 'category');
    if (b.protocol) oneOf(b.protocol, PROTOCOLS, 'protocol');
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(b.device_code)) throw httpErr(400, 'Device code: 2-40 letters, digits, _ or -');
    if (await db.get('SELECT id FROM cps_devices WHERE device_code = ?', [b.device_code])) throw httpErr(409, 'Device code already registered');
    await db.run('INSERT INTO cps_devices (device_code, name, category, protocol, address, location, status, enabled, calibrated_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [b.device_code, b.name, b.category, b.protocol || null, b.address || null, b.location || null, 'offline', 1, b.calibrated_at || null, now()]);
    await audit({ module: 'CPS', action: 'device.register', username: user, entity: 'device', entityId: b.device_code });
    return (await listDevices()).find((d) => d.device_code === b.device_code);
  }

  async function updateDevice(code: string, b: Row, user: string): Promise<Row | undefined> {
    const d = await db.get('SELECT * FROM cps_devices WHERE device_code = ?', [code]);
    if (!d) throw httpErr(404, 'Device not found');
    if (b.category) oneOf(b.category, CATEGORIES, 'category');
    if (b.protocol) oneOf(b.protocol, PROTOCOLS, 'protocol');
    const fields = ['name', 'category', 'protocol', 'address', 'location', 'calibrated_at', 'enabled'];
    const sets: string[] = []; const vals: Param[] = [];
    for (const f of fields) if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(f === 'enabled' ? (b[f] ? 1 : 0) : b[f]); }
    if (!sets.length) return d;
    await db.run(`UPDATE cps_devices SET ${sets.join(', ')} WHERE id = ?`, vals.concat([d.id]));
    await audit({ module: 'CPS', action: 'device.update', username: user, entity: 'device', entityId: code, detail: b });
    return (await listDevices()).find((x) => x.device_code === code);
  }

  // ------------------------------------------------------------ acquisition (CPS-06)
  async function ingest(ev: Row, source?: string): Promise<IngestResult> {
    const e: Row = Object.assign({}, ev);
    if (!e.device_code || !e.data_type) throw httpErr(400, 'device_code and data_type are required');
    const device = await db.get('SELECT * FROM cps_devices WHERE device_code = ?', [e.device_code]);
    if (!device) throw httpErr(400, `Device ${e.device_code} is not registered`);
    if (!device.enabled) throw httpErr(400, `Device ${e.device_code} is disabled`);
    const spec = DATA_TYPES[e.data_type];
    if (!spec) throw httpErr(400, `data_type must be one of ${Object.keys(DATA_TYPES).join(', ')}`);
    const captured = e.captured_at ? new Date(e.captured_at) : new Date();
    if (isNaN(captured.getTime())) throw httpErr(400, 'captured_at is not a valid timestamp');
    e.captured_at = captured.toISOString();
    // Devices should send a stable event_uid so retries are idempotent; derive one otherwise.
    const uid: string = e.event_uid || sha256([e.device_code, e.data_type, e.captured_at, e.value, e.animal_rfid].join('|')).slice(0, 32);
    const dup = await db.get('SELECT * FROM cps_acquisition_events WHERE event_uid = ?', [uid]);
    if (dup) return { duplicate: true, event: dup };

    let status = 'valid'; let num: number | null = null; let text: string | null = null; let error: string | null = null;
    if (spec.numeric) {
      num = Number(e.value);
      if (e.value === '' || e.value == null || !isFinite(num)) { status = 'rejected'; error = 'value is not numeric'; num = null; } else if (num < spec.min || num > spec.max) { status = 'rejected'; error = `value outside ${spec.min}..${spec.max}`; }
    } else text = e.value == null ? null : String(e.value).slice(0, 190);
    if (e.data_type === 'animal_id' && !text && !e.animal_rfid) { status = 'rejected'; error = 'animal_id reading without tag value'; }
    const rfid: string | null = e.animal_rfid || (e.data_type === 'animal_id' ? text : null);
    // Tagged weights, body temperatures, activity counts and feed intakes are forwarded to MES.
    const forward = status === 'valid' && FORWARDED.includes(e.data_type) && rfid ? 'pending' : 'n/a';
    const ts = now();
    await db.run(`INSERT INTO cps_acquisition_events (event_uid, device_code, data_type, value_num, value_text, unit, animal_rfid, captured_at, received_at, status, raw, forward_state, forward_error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [uid, e.device_code, e.data_type, num, text, e.unit || (spec.numeric ? spec.unit : undefined) || null, rfid, e.captured_at, ts, status,
      JSON.stringify({ source: source || 'api', payload: ev }), forward, error]);
    await db.run('UPDATE cps_devices SET last_seen = ? WHERE id = ?', [ts, device.id]);
    const saved = (await db.get('SELECT * FROM cps_acquisition_events WHERE event_uid = ?', [uid]))!;
    emit('cps.event', saved);
    return { duplicate: false, event: saved };
  }

  async function listEvents(q: Record<string, unknown>): Promise<EventPage> {
    const where: string[] = []; const p: Param[] = [];
    const device = qs(q.device); const type = qs(q.type); const status = qs(q.status); const forward = qs(q.forward); const rfid = qs(q.rfid);
    if (device) { where.push('device_code = ?'); p.push(device); }
    if (type) { where.push('data_type = ?'); p.push(type); }
    if (status) { where.push('status = ?'); p.push(status); }
    if (forward) { where.push('forward_state = ?'); p.push(forward); }
    if (rfid) { where.push('animal_rfid = ?'); p.push(rfid); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const pg = paging(q);
    const total: number = (await db.get(`SELECT COUNT(*) AS c FROM cps_acquisition_events ${w}`, p))!.c;
    const rows = await db.all(`SELECT * FROM cps_acquisition_events ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, p.concat([pg.size, pg.offset]));
    return { total, page: pg.page, pageSize: pg.size, rows };
  }

  // ------------------------------------------------------------ forwarding to MES
  const toMes = (ev: Row): Promise<{ status: string; error?: string }> => (ev.data_type === 'weight'
    ? mes.recordWeightFromCps(ev as CpsReading)
    : mes.recordVitalFromCps(ev as CpsVitalReading));
  let forwarding = false;
  async function forwardPending(limit?: number): Promise<ForwardResult> {
    if (forwarding) return { skipped: true };
    forwarding = true;
    const res: ForwardCounts = { processed: 0, recorded: 0, review: 0, failed: 0 };
    try {
      const rows = await db.all("SELECT * FROM cps_acquisition_events WHERE forward_state = 'pending' ORDER BY id LIMIT ?", [limit || 100]);
      for (const ev of rows) {
        res.processed++;
        try {
          const r = await toMes(ev);
          const state = r.status === 'recorded' || r.status === 'duplicate' ? 'done' : 'review';
          const why = r.status === 'invalid' ? `rejected by MES: ${r.error}` : `${r.status}: operator must confirm the animal`;
          await db.run('UPDATE cps_acquisition_events SET forward_state = ?, forward_attempts = forward_attempts + 1, forward_error = ? WHERE id = ?',
            [state, state === 'review' ? why : null, ev.id]);
          if (state === 'done') res.recorded++; else res.review++;
        } catch (err) {
          // MES unavailable or failed: keep pending, replay on the next cycle.
          res.failed++;
          await db.run('UPDATE cps_acquisition_events SET forward_attempts = forward_attempts + 1, forward_error = ? WHERE id = ?', [String((err as Error).message).slice(0, 190), ev.id]);
        }
      }
    } finally { forwarding = false; }
    if (res.processed) emit('cps.forward', res);
    return res;
  }

  // Operator resolves an unmatched/ambiguous weight reading to a specific animal (VIS-04).
  async function assignEvent(id: string | number, regId: string, user: string): Promise<{ ok: true }> {
    const ev = await db.get('SELECT * FROM cps_acquisition_events WHERE id = ?', [Number(id)]);
    if (!ev) throw httpErr(404, 'Event not found');
    if (ev.forward_state !== 'review') throw httpErr(400, 'Only readings awaiting review can be assigned');
    const animal = await mes.findByRegId(regId);
    if (!animal) throw httpErr(400, 'Unknown registration number');
    const r = await toMes(Object.assign({}, ev, { animal_id: animal.id }));
    if (r.status !== 'recorded' && r.status !== 'duplicate') throw httpErr(400, `MES rejected the reading: ${r.status}`);
    await db.run("UPDATE cps_acquisition_events SET forward_state = 'done', forward_error = NULL WHERE id = ?", [ev.id]);
    await audit({ module: 'CPS', action: 'event.assign', username: user, entity: 'acquisition_event', entityId: ev.event_uid, detail: { reg_id: regId } });
    return { ok: true };
  }

  // CPS-01: resolve a scanned tag to a registered animal via the MES service.
  async function identify(tag: string): Promise<IdentifyResult> {
    if (!tag) throw httpErr(400, 'tag is required');
    const matches: Row[] = await mes.findByRfid(tag);
    const byReg = matches.length ? [] : [await mes.findByRegId(tag)].filter((a): a is NonNullable<typeof a> => Boolean(a));
    const list: Row[] = matches.concat(byReg);
    return { tag, matches: list.map((a) => ({ id: a.id, reg_id: a.reg_id, rfid: a.rfid, sex: a.sex, breed: a.breed, group_code: a.group_code, status: a.status, birth_date: a.birth_date })), ambiguous: list.length > 1 };
  }

  // ------------------------------------------------------------ dashboard
  async function stats(windowHours?: number): Promise<CpsStats> {
    const devices = await listDevices();
    const since = new Date(Date.now() - (windowHours || 24) * 3600000).toISOString();
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const todayByType = await db.all('SELECT data_type, COUNT(*) AS n FROM cps_acquisition_events WHERE received_at >= ? GROUP BY data_type', [dayStart.toISOString()]);
    const todayTotal: number = todayByType.reduce((s: number, r) => s + r.n, 0);
    const rejected: number = (await db.get("SELECT COUNT(*) AS c FROM cps_acquisition_events WHERE status = 'rejected' AND received_at >= ?", [dayStart.toISOString()]))!.c;
    const forward = await db.all('SELECT forward_state, COUNT(*) AS n FROM cps_acquisition_events GROUP BY forward_state');
    const series = await db.all(`SELECT substr(captured_at, 1, 13) AS hour, data_type, COUNT(*) AS n FROM cps_acquisition_events WHERE captured_at >= ?
      GROUP BY substr(captured_at, 1, 13), data_type ORDER BY hour`, [since]);
    const latest = await db.all('SELECT * FROM cps_acquisition_events ORDER BY id DESC LIMIT 8');
    const latestWeight = await db.get("SELECT * FROM cps_acquisition_events WHERE data_type = 'weight' AND status = 'valid' ORDER BY id DESC LIMIT 1");
    const latestTemp = await db.get("SELECT * FROM cps_acquisition_events WHERE data_type = 'temperature' AND status = 'valid' ORDER BY id DESC LIMIT 1");
    const byCat: Record<string, { total: number; online: number }> = {};
    devices.forEach((d) => { byCat[d.category] = byCat[d.category] || { total: 0, online: 0 }; byCat[d.category].total++; if (d.status === 'online') byCat[d.category].online++; });
    return {
      devices: { total: devices.length, online: devices.filter((d) => d.status === 'online').length, standby: devices.filter((d) => d.status === 'standby').length, offline: devices.filter((d) => d.status === 'offline' || d.status === 'disabled').length, byCategory: byCat },
      today: { total: todayTotal, rejected, acceptance: todayTotal ? Math.round(((todayTotal - rejected) / todayTotal) * 1000) / 10 : null, byType: todayByType },
      forward, series, latest, latestWeight, latestTemp
    };
  }

  return { CATEGORIES, PROTOCOLS, DATA_TYPES, listDevices, createDevice, updateDevice, ingest, listEvents, forwardPending, assignEvent, identify, stats };
}

export type CpsService = ReturnType<typeof createCpsService>;
