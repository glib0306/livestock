/* CPS client: device registry, data acquisition, identification. */
(function () {
  'use strict';
  const I = IIMS;
  const { h, fmt, api, get, panel, kpi, table, pager, btn, badge, statusBadge, formModal, toast } = I;
  type Row = IIMS.Row;
  type Column = IIMS.Column;

  const TYPES = ['weight', 'animal_id', 'temperature', 'humidity', 'feed_amount', 'activity', 'image', 'other'];
  const TYPE_LABEL: Record<string, string> = { weight: 'Weight', animal_id: 'Animal ID', temperature: 'Temperature', humidity: 'Humidity', feed_amount: 'Feed amount', activity: 'Activity', image: 'Image', other: 'Other' };
  const typeColor = (t: string) => I.slot(Math.max(TYPES.indexOf(t), 0));
  const CATS = ['RFID', 'Weighing', 'Feeding', 'Environment', 'Camera', 'Medical', 'Other'];
  const CAT_ICON: Record<string, string> = { RFID: 'signal', Weighing: 'scale', Feeding: 'feed', Environment: 'thermo', Camera: 'camera', Medical: 'heart', Other: 'chip' };
  const w = () => I.can('cps', 'write');
  const value = (e: Row): string => (e.value_num != null ? `${fmt.num(e.value_num, 2)} ${e.unit || ''}` : e.value_text || '–');
  const FWD: Record<string, [string, string]> = { pending: ['Pending', 'warn'], done: ['Sent to MES', 'good'], review: ['Needs review', 'warn'], 'n/a': ['—', 'idle'] };

  const EVENT_COLS: Column[] = [
    { label: 'Captured', render: (e) => fmt.dt(e.captured_at), nowrap: true },
    { label: 'Device', key: 'device_code' },
    { label: 'Data type', render: (e) => h('span', null, h('i', { class: 'swatch', style: { background: typeColor(e.data_type) } }), TYPE_LABEL[e.data_type] || e.data_type) },
    { label: 'Value', render: value, num: true },
    { label: 'Animal tag', key: 'animal_rfid' },
    { label: 'Status', render: (e) => h('span', { title: e.forward_error || '' }, statusBadge(e.status)) },
    { label: 'To MES', render: (e) => { const f = FWD[e.forward_state] || [e.forward_state, 'idle']; return f[0] === '—' ? '–' : h('span', { title: e.forward_error || '' }, badge(f[0], f[1])); } }];

  // Hourly series from stats.series (last N hours).
  function hourly(series: Row[], hours: number): { labels: string[]; series: IIMS.Series[] } {
    const labels: string[] = []; const keys: string[] = [];
    const now = new Date();
    for (let i = hours - 1; i >= 0; i--) { const d = new Date(now.getTime() - i * 3600000); keys.push(d.toISOString().slice(0, 13)); labels.push(String(d.getHours()).padStart(2, '0') + ':00'); }
    const types = TYPES.filter((t) => series.some((s) => s.data_type === t));
    return { labels, series: types.map((t) => ({ name: TYPE_LABEL[t], color: typeColor(t), values: keys.map((k) => (series.find((s) => s.hour === k && s.data_type === t) || ({} as Row)).n || 0) })) };
  }
  const forwardCounts = (st: Row): Record<string, number> => { const o: Record<string, number> = {}; (st.forward as Row[]).forEach((f) => { o[f.forward_state] = f.n; }); return o; };

  // ================================================================== Dashboard
  async function dashboard(el: HTMLElement) {
    const st = await get('/cps/stats', { hours: 24 });
    const fwd = forwardCounts(st);
    el.appendChild(I.pageHead('activity', 'Real-time Livestock Monitoring & Data Acquisition', 'Identification · Weight · Feeding · Health · Production',
      w() ? [btn('Manual Reading', 'plus', () => manualReading(), 'primary')] : null));
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Devices Online', `${st.devices.online} / ${st.devices.total}`, 'signal', 'green', st.devices.standby ? `${st.devices.standby} standby` : null),
      kpi('Readings Today', fmt.num(st.today.total), 'db', 'blue'),
      kpi('Acceptance Rate', st.today.acceptance == null ? '–' : st.today.acceptance + '%', 'check', 'teal', `${st.today.rejected} rejected`),
      kpi('Pending to MES', fmt.num(fwd.pending || 0), 'swap', fwd.pending ? 'amber' : 'purple', 'Buffered, replayed automatically'),
      kpi('Needs Review', fmt.num(fwd.review || 0), 'alert', fwd.review ? 'red' : 'pink', 'Unmatched / ambiguous tags')));
    const hs = hourly(st.series, 24);
    const live = h('div');
    const renderLive = (rows: Row[]) => I.clear(live).appendChild(table(EVENT_COLS.slice(0, 5).concat([EVENT_COLS[6]]), rows, { empty: 'No readings yet. Connect a device or gateway to POST /api/cps/events (see Devices).' }));
    renderLive(st.latest);
    const latest: Row[] = st.latest.slice();
    const lw = st.latestWeight; const lt = st.latestTemp;
    const byCategory: Record<string, Row> = st.devices.byCategory;
    el.appendChild(h('div', { class: 'grid g-21' },
      panel('Acquisition by Hour (last 24 h)', 'chart', hs.series.length ? I.bars(hs.labels, hs.series, { stacked: true }) : h('div', { class: 'empty' }, 'No readings in the last 24 hours')),
      panel('Latest Measurements', 'activity', h('dl', { class: 'kv' },
        h('dt', null, 'Weight'), h('dd', null, lw ? `${fmt.num(lw.value_num, 1)} kg · ${lw.animal_rfid || '–'} · ${fmt.time(lw.captured_at)}` : '–'),
        h('dt', null, 'Temperature'), h('dd', null, lt ? `${fmt.num(lt.value_num, 1)} °C · ${lt.device_code} · ${fmt.time(lt.captured_at)}` : '–'),
        h('dt', null, 'Devices by category'), h('dd', null, Object.keys(byCategory).map((c) => h('div', null, `${c}: ${byCategory[c].online}/${byCategory[c].total} online`)))))));
    el.appendChild(h('div', { class: 'mt' }, panel('Live Acquisition Feed', 'signal', live, [h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Updates in real time')])));
    I.on('cps.event', (e) => { latest.unshift(e); latest.length = Math.min(latest.length, 10); renderLive(latest); });
  }

  function manualReading(prefill?: Row | null) {
    get<Row[]>('/cps/devices').then((ds) => {
      if (!ds.length) { toast('Register a device first', 'warn'); I.go('devices'); return; }
      formModal({
        title: 'Manual reading', icon: 'plus', values: Object.assign({ data_type: 'weight' }, prefill || {}),
        intro: 'For testing or when a device cannot send data itself. Stored exactly like device readings.',
        fields: [{ name: 'device_code', label: 'Device', type: 'select', required: true, options: ds.filter((d) => d.enabled).map((d) => ({ value: d.device_code, label: `${d.device_code} — ${d.name}` })) },
          { name: 'data_type', label: 'Data type', type: 'select', required: true, options: TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] })) },
          { name: 'value', label: 'Value', required: true }, { name: 'animal_rfid', label: 'Animal RFID tag' }],
        submitLabel: 'Submit',
        onSubmit: async (v) => { const r = await api('POST', '/cps/acquisition', v); if (r.event.status === 'rejected') throw new Error('Rejected: ' + (r.event.forward_error || 'invalid value')); return r; },
        success: 'Reading stored'
      });
    });
  }

  // ================================================================== Generic event list
  type EventFilter = Record<string, string>;
  function eventsPage(title: string, iconName: string, sub: string, fixed: EventFilter, extra?: (el: HTMLElement) => Promise<void>) {
    return async (el: HTMLElement) => {
      el.appendChild(I.pageHead(iconName, title, sub, w() ? [btn('Manual Reading', 'plus', () => manualReading(fixed.type ? { data_type: fixed.type } : null), 'primary')] : null));
      if (extra) await extra(el);
      const devices = await get<Row[]>('/cps/devices');
      const q: Record<string, string | number> = Object.assign({ page: 1, pageSize: 15, device: '', type: '', status: '', forward: '' }, fixed);
      const out = h('div');
      const sel = (opts: string[][], key: string) => { const s = h('select', null, opts.map((o) => h('option', { value: o[0] }, o[1]))); s.value = String(q[key] || ''); s.addEventListener('change', () => { q[key] = s.value; q.page = 1; load(); }); return s; };
      const filters = h('div', { class: 'filters' },
        h('div', { class: 'field' }, h('label', null, 'Device'), sel([['', 'All devices']].concat(devices.map((d) => [d.device_code, d.device_code])), 'device')),
        fixed.type ? null : h('div', { class: 'field' }, h('label', null, 'Type'), sel([['', 'All types']].concat(TYPES.map((t) => [t, TYPE_LABEL[t]])), 'type')),
        h('div', { class: 'field' }, h('label', null, 'Status'), sel([['', 'All'], ['valid', 'Valid'], ['rejected', 'Rejected']], 'status')),
        h('div', { class: 'field' }, h('label', null, 'To MES'), sel([['', 'All'], ['pending', 'Pending'], ['done', 'Sent'], ['review', 'Needs review']], 'forward')),
        btn('Export CSV', 'download', async () => { const r = await get('/cps/events', Object.assign({}, q, { page: 1, pageSize: 200 })); I.csv('acquisition.csv', ['captured_at', 'received_at', 'device_code', 'data_type', 'value_num', 'value_text', 'unit', 'animal_rfid', 'status', 'forward_state', 'event_uid'].map((k) => ({ key: k, label: k })), r.rows); }));
      async function load() {
        const r = await get('/cps/events', q);
        const cols = EVENT_COLS.concat(w() ? [{ label: '', render: (e: Row) => (e.forward_state === 'review' ? btn('Assign', 'tag', () => assign(e, load), 'small') : null) }] : []);
        I.clear(out).appendChild(table(cols, r.rows as Row[], { empty: 'No readings' }));
        out.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
      }
      el.appendChild(panel('Acquisition Logs', 'log', h('div', null, filters, out), [h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Raw readings, units, timestamps and device IDs are preserved')]));
      await load();
      let t: number | undefined;
      I.on('cps.', () => { clearTimeout(t); t = setTimeout(() => { if (q.page === 1) load(); }, 400); });
    };
  }
  function assign(e: Row, after: () => void) {
    formModal({
      title: 'Assign reading to an animal', icon: 'tag',
      intro: `Weight ${value(e)} from ${e.device_code} with tag “${e.animal_rfid || '–'}” could not be matched automatically (${e.forward_error || 'review'}). Confirm the animal by its registration ID.`,
      fields: [{ name: 'reg_id', label: 'Registration ID', required: true, full: true }],
      submitLabel: 'Assign & send to MES', onSubmit: async (v) => { await api('POST', `/cps/events/${e.id}/assign`, v); after(); }, success: 'Reading assigned'
    });
  }

  // ================================================================== Identification
  async function identification(el: HTMLElement) {
    const tag = h('input', { type: 'text', placeholder: 'Scan or type RFID / registration ID', style: { width: '320px' } });
    const res = h('div');
    const look = async () => {
      I.clear(res);
      if (!tag.value.trim()) return;
      const r = await get('/cps/identify', { tag: tag.value.trim() });
      if (!r.matches.length) { res.appendChild(h('p', { class: 'note warn' }, 'No registered animal carries this tag. Register it in MES → Livestock Registration.')); return; }
      if (r.ambiguous) res.appendChild(h('p', { class: 'note warn' }, 'More than one animal carries this tag: operator confirmation required. A duplicate flag exists in MES.'));
      res.appendChild(table([{ label: 'Registration ID', render: (a) => h('b', null, a.reg_id) }, { label: 'RFID', key: 'rfid' }, { label: 'Sex', render: (a) => fmt.sex(a.sex) }, { label: 'Breed', key: 'breed' }, { label: 'Group', key: 'group_code' }, { label: 'Birth', render: (a) => fmt.date(a.birth_date) }, { label: 'Status', render: (a) => statusBadge(a.status) }], r.matches as Row[]));
    };
    tag.addEventListener('keydown', (e) => { if (e.key === 'Enter') look().catch((x: Error) => toast(x.message, 'bad')); });
    return eventsPage('Animal Identification', 'tag', 'RFID / QR identification resolved against MES registrations', { type: 'animal_id' }, async (pageEl) => {
      pageEl.appendChild(h('div', { class: 'mb' }, panel('ID Scan', 'search', h('div', null, h('div', { class: 'filters' }, tag, btn('Identify', 'search', () => look().catch((x: Error) => toast(x.message, 'bad')), 'primary')), res))));
      pageEl.appendChild(h('div', { style: { height: '14px' } }));
    })(el);
  }

  // ================================================================== Devices & integration
  async function devicesPage(el: HTMLElement) {
    const [ds, st] = await Promise.all([get<Row[]>('/cps/devices'), get('/cps/stats', { hours: 1 })]);
    const fwd = forwardCounts(st);
    el.appendChild(I.pageHead('chip', 'Devices & Integration', 'Field devices, communication and transmission to MES',
      w() ? [btn('Add Device', 'plus', () => deviceForm(), 'primary'), btn('Replay to MES now', 'refresh', async () => { const r = await api('POST', '/cps/forward', {}); toast(`Processed ${r.processed}: ${r.recorded} recorded, ${r.review} need review, ${r.failed} failed`, r.failed ? 'warn' : 'good'); I.refresh(); })] : null));
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total Devices', fmt.num(ds.length), 'chip', 'green'), kpi('Online', fmt.num(st.devices.online), 'check', 'blue'),
      kpi('Standby', fmt.num(st.devices.standby), 'clock', 'amber'), kpi('Offline / Disabled', fmt.num(st.devices.offline), 'alert', 'red'),
      kpi('MES Link', fwd.pending ? `${fwd.pending} buffered` : 'Synced', 'link', 'purple', `${fmt.num(fwd.done || 0)} readings delivered`)));
    const counts = CATS.map((c) => ds.filter((d) => d.category === c).length);
    el.appendChild(h('div', { class: 'grid g-12' },
      panel('Device Overview by Type', 'chart', I.donut(CATS.map((c, i) => ({ label: c, value: counts[i], color: I.slot(i) })), fmt.num(ds.length), 'Devices')),
      panel('Device Status Map', 'grid', h('div', { class: 'grid g4' }, CATS.filter((c, i) => counts[i]).map((c) => {
        const list = ds.filter((d) => d.category === c);
        return h('div', { class: 'panel', style: { textAlign: 'center', padding: '12px' } }, h('div', { style: { color: 'var(--accent)' } }, I.icon(CAT_ICON[c], 28)), h('b', null, c),
          h('div', { class: 'muted' }, `Online: ${list.filter((d) => d.status === 'online').length} / ${list.length}`));
      })))));
    el.appendChild(h('div', { class: 'mt' }, panel('Device List', 'log', table([
      { label: 'Device ID', render: (d) => h('b', null, d.device_code) }, { label: 'Name', key: 'name' }, { label: 'Type', key: 'category' }, { label: 'Protocol', key: 'protocol' },
      { label: 'Address', key: 'address' }, { label: 'Location', key: 'location' }, { label: 'Status', render: (d) => statusBadge(d.status) },
      { label: 'Last communication', render: (d) => fmt.dt(d.last_seen), nowrap: true }, { label: 'Calibrated', render: (d) => fmt.date(d.calibrated_at) },
      { label: '', render: (d) => (w() ? h('span', { style: { display: 'flex', gap: '4px' } }, I.h('button', { class: 'icon-btn', title: 'Edit', onclick: () => deviceForm(d) }, I.icon('edit', 16)),
        I.h('button', { class: 'icon-btn', title: d.enabled ? 'Disable' : 'Enable', onclick: async () => { await api('PATCH', `/cps/devices/${d.device_code}`, { enabled: !d.enabled }); I.refresh(); } }, I.icon(d.enabled ? 'lock' : 'check', 16))) : null) }], ds, { empty: 'No devices registered' }))));
    el.appendChild(h('div', { class: 'grid g2 mt' },
      panel('System Integration', 'link', h('div', { class: 'list-rows' },
        h('div', null, I.icon('chip'), h('span', { class: 'grow' }, 'Field devices → CPS acquisition API'), badge('REST /api/cps/acquisition', 'info')),
        h('div', null, I.icon('swap'), h('span', { class: 'grow' }, 'CPS → MES official weight records'), badge(fwd.pending ? `${fwd.pending} buffered` : 'Synced', fwd.pending ? 'warn' : 'good')),
        h('div', null, I.icon('wifi'), h('span', { class: 'grow' }, 'Live updates to clients'), badge('WebSocket /ws', 'good')),
        h('div', null, I.icon('brain'), h('span', { class: 'grow' }, 'AI inference (vision, health)'), badge('Planned', 'idle')))),
      panel('Supported interfaces', 'gear', h('p', { class: 'muted', style: { margin: 0 } }, 'Devices or gateways submit readings over HTTP/JSON on the LAN with a stable event_uid, so retries never duplicate data. Serial (RS232/RS485), Modbus, Bluetooth and MQTT devices connect through a local gateway that converts to this API; native protocol drivers are planned (CPS-07).'))));
  }
  async function deviceForm(d?: Row) {
    const meta = await get('/cps/meta');
    formModal({
      title: d ? `Edit ${d.device_code}` : 'Register device', icon: 'chip', values: d || { category: 'Weighing' },
      fields: [{ name: 'device_code', label: 'Device ID', required: true, readonly: !!d, placeholder: 'DEV-WEI-001' }, { name: 'name', label: 'Name', required: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: meta.categories }, { name: 'protocol', label: 'Protocol', type: 'select', placeholder: '—', options: meta.protocols },
        { name: 'address', label: 'Address (IP:port / COM port)' }, { name: 'location', label: 'Location' }, { name: 'calibrated_at', label: 'Last calibration', type: 'date' }],
      onSubmit: async (v) => { if (d) { delete v.device_code; await api('PATCH', `/cps/devices/${d.device_code}`, v); } else await api('POST', '/cps/devices', v); I.refresh(); },
      success: 'Device saved'
    });
  }

  // ================================================================== Acquisition (trend + logs)
  const acquisition = eventsPage('Data Acquisition', 'db', 'Collect and monitor data from devices and sensors in real time', {}, async (el) => {
    const st = await get('/cps/stats', { hours: 6 });
    const hs = hourly(st.series, 6);
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total Devices', fmt.num(st.devices.total), 'signal', 'green'), kpi('Online', fmt.num(st.devices.online), 'check', 'blue'),
      kpi('Offline', fmt.num(st.devices.offline), 'alert', 'amber'), kpi('Data Today', fmt.num(st.today.total), 'db', 'purple'), kpi('Rejected Today', fmt.num(st.today.rejected), 'x', 'red')));
    el.appendChild(h('div', { class: 'grid g2' },
      panel('Data Acquisition Trend (last 6 h, readings per hour)', 'chart', hs.series.length ? I.lines(hs.labels, hs.series) : h('div', { class: 'empty' }, 'No readings in the last 6 hours')),
      panel('Device Connection Status', 'signal', I.donut([{ label: 'Online', value: st.devices.online, color: 'var(--s6)' }, { label: 'Standby', value: st.devices.standby, color: 'var(--s4)' }, { label: 'Offline', value: st.devices.offline, color: 'var(--s8)' }],
        st.devices.total ? Math.round((st.devices.online / st.devices.total) * 100) + '%' : '–', 'Online'))));
    el.appendChild(h('div', { style: { height: '14px' } }));
  });

  const plannedPage = (title: string, iconName: string, phase: string, refs: string, items: string[]) => (el: HTMLElement) => { el.appendChild(I.pageHead(iconName, title)); el.appendChild(I.planned(title, phase, refs, items)); };

  I.boot({
    app: 'cps', system: 'CPS', theme: 'cps', icon: 'signal', subtitle: 'Cyber-Physical System', brandSub: 'Integrated Information & Management System',
    nav: [
      { id: 'dashboard', label: 'CPS Dashboard', icon: 'home', render: dashboard },
      { id: 'identification', label: 'Animal Identification', icon: 'tag', render: identification },
      { id: 'weight', label: 'Weight & Conformation', icon: 'scale', render: eventsPage('Weight Data', 'scale', 'Scale readings; matched weights become official MES records, unmatched ones wait for an operator', { type: 'weight' }) },
      { id: 'feeding', label: 'Feeding Data', icon: 'feed', render: eventsPage('Feeding Data', 'feed', 'Feed delivery and consumption readings (forwarded to MES feeding records)', { type: 'feed_amount' }) },
      { id: 'health', label: 'Health & Veterinary', icon: 'heart', render: eventsPage('Health Sensor Data', 'heart', 'Temperature and activity readings. Tagged readings are forwarded to MES, where the health screen flags animals; alerts always need veterinary review.', { type: 'temperature' }) },
      { id: 'production', label: 'Production Data', icon: 'chart', render: plannedPage('Production Data Capture', 'chart', 'a later release', 'CPS-05', ['Physical production event capture and validation (milk meters, egg counters, etc.)']) },
      { id: 'acquisition', label: 'Data Acquisition', icon: 'db', render: acquisition },
      { id: 'devices', label: 'Devices & Integration', icon: 'chip', render: devicesPage },
      { id: 'settings', label: 'Settings', icon: 'gear', render: plannedPage('CPS Settings', 'gear', 'a later release', 'CPS-09', ['Device drivers and polling', 'Inference configuration', 'Communication parameters']) }
    ]
  });
})();
