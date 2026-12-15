// Simulated CPS gateway. Sends readings for the registered devices to the server
// over HTTP, exactly like a real gateway would. If the server is unreachable it
// buffers readings and sends them as one batch when the connection returns
// (each reading carries a stable event_uid, so resending never duplicates).
//
//   set IIMS_USER=operator01 & set IIMS_PASSWORD=... & npm run simulate
//   options: --url http://192.168.1.10:8080  --interval 3000
import http from 'http';
import crypto from 'crypto';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
interface Reading { event_uid: string; device_code: string; data_type: string; value: number | string; animal_rfid?: string; captured_at: string }

const arg = (k: string, d: string): string => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const base = new URL(arg('--url', process.env.IIMS_URL || 'http://127.0.0.1:8080'));
const interval = Number(arg('--interval', '3000'));
const user = process.env.IIMS_USER || 'admin';
const password = process.env.IIMS_PASSWORD;
if (!password) { console.error('Set IIMS_PASSWORD (and IIMS_USER) for an account with CPS write access.'); process.exit(1); }

function call(method: string, p: string, body?: unknown, token?: string | null): Promise<{ status: number; body: Json }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ host: base.hostname, port: base.port || 80, method, path: p, timeout: 5000,
      headers: Object.assign({ Accept: 'application/json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}, token ? { Authorization: 'Bearer ' + token } : {}) }, (res) => {
      const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x));
      res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(c).toString()); } catch (_) { j = null; } resolve({ status: res.statusCode || 0, body: j }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

let token: string | null = null; let devices: Json[] = []; let tags: string[] = []; const buffer: Reading[] = [];
const r1 = (a: number, b: number): number => a + Math.random() * (b - a);

async function login() {
  const r = await call('POST', '/api/auth/login', { username: user, password });
  if (r.status !== 200) throw new Error(`login failed (${r.status}): ${r.body && r.body.error}`);
  token = r.body.token;
  devices = (await call('GET', '/api/cps/devices', null, token)).body || [];
  const animals = (await call('GET', '/api/mes/animals?status=active&pageSize=200', null, token)).body;
  tags = animals && animals.rows ? animals.rows.filter((a: Json) => a.rfid).map((a: Json) => a.rfid as string) : [];
  console.log(`Connected to ${base.href} as ${user}: ${devices.length} devices, ${tags.length} tagged animals.`);
}

function reading(d: Json): Reading | null {
  const uid = () => `${d.device_code}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const tag = tags.length ? tags[Math.floor(Math.random() * tags.length)] : undefined;
  const at = new Date().toISOString();
  switch (d.category) {
    case 'Weighing': return tag ? { event_uid: uid(), device_code: d.device_code, data_type: 'weight', value: Math.round(r1(250, 700) * 10) / 10, animal_rfid: tag, captured_at: at } : null;
    case 'RFID': return tag ? { event_uid: uid(), device_code: d.device_code, data_type: 'animal_id', value: tag, captured_at: at } : null;
    case 'Environment': return { event_uid: uid(), device_code: d.device_code, data_type: Math.random() < 0.5 ? 'temperature' : 'humidity', value: Math.round(r1(16, 28) * 10) / 10, captured_at: at };
    case 'Feeding': return { event_uid: uid(), device_code: d.device_code, data_type: 'feed_amount', value: Math.round(r1(50, 400)), captured_at: at };
    case 'Camera': return { event_uid: uid(), device_code: d.device_code, data_type: 'image', value: `frame-${Date.now()}.jpg`, captured_at: at };
    default: return null;
  }
}

async function tick() {
  const enabled = devices.filter((d: Json) => d.enabled);
  if (!enabled.length) return;
  const ev = reading(enabled[Math.floor(Math.random() * enabled.length)]);
  if (ev) buffer.push(ev);
  try {
    if (!token) await login();
    if (buffer.length === 1) {
      const r = await call('POST', '/api/cps/acquisition', buffer[0], token);
      if (r.status === 401) { token = null; return; }
      if (r.status >= 500) throw new Error('server error');
      console.log(`${new Date().toLocaleTimeString()}  ${buffer[0].device_code}  ${buffer[0].data_type}=${buffer[0].value}  -> ${r.body && r.body.event ? r.body.event.status : r.status}`);
      buffer.shift();
    } else if (buffer.length > 1) {
      const batch = buffer.splice(0, 5000);
      const r = await call('POST', '/api/cps/acquisition/batch', { events: batch }, token);
      if (r.status !== 200) { buffer.unshift(...batch); throw new Error(`batch ${r.status}`); }
      console.log(`Reconnected: sent ${batch.length} buffered readings.`);
    }
  } catch (e) {
    console.log(`Server unreachable (${(e as Error).message}); ${buffer.length} reading(s) buffered.`);
  }
}

(async () => {
  try { await login(); } catch (e) { console.error((e as Error).message); process.exit(1); }
  if (!devices.length) console.log('No devices registered yet: add devices in CPS → Devices & Integration.');
  setInterval(() => { tick().catch(() => undefined); }, interval);
  setInterval(() => { if (token) call('GET', '/api/cps/devices', null, token).then((r) => { if (r.status === 200) devices = r.body; }).catch(() => undefined); }, 60000);
})();
