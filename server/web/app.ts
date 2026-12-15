/* Server console: shared infrastructure for ERP, MES and CPS. */
(function () {
  'use strict';
  const I = IIMS;
  const { h, fmt, api, get, panel, kpi, table, pager, btn, badge, statusBadge, formModal, toast } = I;
  type Row = IIMS.Row;
  const admin = () => I.state.user!.role === 'Administrator';
  const sup = () => ['Administrator', 'Manager'].includes(I.state.user!.role);
  const LEVEL: Record<string, string> = { INFO: 'good', WARN: 'warn', ERROR: 'bad' };
  const engineName = (dialect: string) => (dialect === 'mysql' ? 'MySQL' : 'Embedded SQLite (sql.js)');

  // Response shapes of /api/system (see server/src/system/routes.ts).
  interface DbTable { table: string; rows: number; columns: number }
  interface DbDomain { name: string; label: string; rows: number; tables: DbTable[] }
  interface DatabaseInfo { database: string; dialect: string; location: string; size_bytes: number; schema_file: string; domains: DbDomain[] }
  interface DomainRef { name: string; label: string }
  interface ManifestFile { domain: string; file: string; sha256: string; size: number; tables: number; rows: number }
  interface VerifyResult { name: string; ok: boolean; results: { domain: string; ok: boolean; problem: string | null }[]; manifest: { files: ManifestFile[] } }
  interface BackupList { backups: Row[]; scheduler: { enabled: boolean; time: string; keep: number }; dir: string; domains: DomainRef[] }
  interface Roles { roles: string[]; modules: string[]; matrix: Record<string, Record<string, string>>; specialties: string[] }
  // Specialist approvals (nutrition prescriptions, mating plans, veterinary) need a specialty.
  const SPECIALTY_LABEL: Record<string, string> = { nutrition: 'Nutrition specialist', veterinary: 'Veterinarian', breeding: 'Breeding specialist' };
  const specialtyFields = (roles: Roles): IIMS.Field[] => roles.specialties.map((sp) => ({ name: `sp_${sp}`, label: SPECIALTY_LABEL[sp] || sp, type: 'checkbox' as const }));
  const specialtyValues = (u: Row): Row => { const o: Row = {}; (u.specialties || []).forEach((sp: string) => { o[`sp_${sp}`] = true; }); return o; };
  const pickSpecialties = (roles: Roles, v: IIMS.FormValues): string[] => roles.specialties.filter((sp) => !!v[`sp_${sp}`]);
  const stripSpecialties = (v: IIMS.FormValues): Row => { const o: Row = {}; Object.keys(v).forEach((k) => { if (k.indexOf('sp_') !== 0) o[k] = v[k]; }); return o; };

  // ================================================================== Dashboard
  async function dashboard(el: HTMLElement) {
    const st = await get<SetupStatus>('/system/setup');
    if (!st.completed && admin()) { I.go('setup'); return; }
    const s = await get('/system/status');
    el.appendChild(I.pageHead('server', 'Server Dashboard', `${s.system_name} backend server: central platform for ERP, MES and CPS`));
    if (!st.completed) el.appendChild(h('div', { class: 'note warn', style: { marginBottom: '12px' } }, 'Initial setup has not been completed. An Administrator must record the organization and farms first.'));
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Server Status', 'RUNNING', 'server', 'green'), kpi('Deployment', 'LOCAL / OFFLINE', 'shield', 'blue'),
      kpi('LAN Clients', fmt.num(s.clients), 'wifi', 'purple'), kpi('Uptime', fmt.dur(s.uptime_s), 'clock', 'teal'),
      kpi('CPU', s.cpu_percent == null ? '–' : s.cpu_percent + '%', 'chip', 'amber', s.cpu_percent == null ? `${s.cpu_count} cores · load not reported` : `${s.cpu_count} cores`), kpi('RAM', s.memory_percent + '%', 'db', 'pink', `${fmt.bytes(s.memory.total - s.memory.free)} / ${fmt.bytes(s.memory.total)}`)));
    const db = s.database as { name: string; dialect: string; size_bytes: number; tables: number };
    el.appendChild(h('div', { class: 'grid g2' },
      panel('Service Overview', 'gear', table([{ label: 'Service', render: (x) => h('b', null, x.name) }, { label: 'Type', key: 'type' }, { label: 'Status', render: (x) => statusBadge(x.status) }, { label: 'Detail', key: 'detail' }], s.services as Row[])),
      panel('System Information', 'file', h('dl', { class: 'kv' },
        h('dt', null, 'Version'), h('dd', null, s.version), h('dt', null, 'Runtime'), h('dd', null, `Node.js ${s.node}`), h('dt', null, 'Platform'), h('dd', null, `${s.platform} (${s.hostname})`),
        h('dt', null, 'Database'), h('dd', null, `${db.name} · ${engineName(db.dialect)} · ${fmt.num(db.tables)} tables${db.size_bytes ? ' · ' + fmt.bytes(db.size_bytes) : ''}`),
        h('dt', null, 'Data directory'), h('dd', null, fmt.bytes(s.data_dir_bytes)), h('dt', null, 'Server process'), h('dd', null, `${fmt.bytes(s.process_rss)} RSS`),
        h('dt', null, 'LAN address'), h('dd', null, s.lan_addresses.length ? (s.lan_addresses as Row[]).map((a) => `${a.address}:${s.port}`).join(', ') : `localhost:${s.port}`),
        h('dt', null, 'Last backup'), h('dd', null, s.last_backup ? h('span', null, fmt.dt(s.last_backup.created_at), ' ', statusBadge(s.last_backup.status)) : badge('No backup yet', 'warn'))))));
    el.appendChild(h('div', { class: 'grid g2 mt' },
      panel('Resource Monitoring', 'activity', h('div', { class: 'grid g3' }, I.gauge(s.cpu_percent, 'CPU', 'var(--s1)'), I.gauge(s.memory_percent, 'RAM', 'var(--s3)'),
        h('div', { style: { textAlign: 'center', paddingTop: '30px' } }, h('div', { style: { fontSize: '22px', fontWeight: 700 } }, fmt.bytes(s.data_dir_bytes)), h('div', { class: 'muted' }, 'Data on disk')))),
      panel('System Events (Recent)', 'log', table([{ label: 'Time', render: (e) => fmt.time(e.ts) }, { label: 'Level', render: (e) => badge(e.level, LEVEL[e.level]) }, { label: 'Module', key: 'module' }, { label: 'Event', key: 'action' }, { label: 'User', key: 'username' }], s.recent_events as Row[]),
        [h('a', { href: '#/logs' }, 'View all →')])));
  }

  // ================================================================== Services
  async function services(el: HTMLElement) {
    const s = await get<Row[]>('/system/services');
    el.appendChild(I.pageHead('layers', 'Services', 'Backend services for ERP, MES and CPS'));
    el.appendChild(h('div', { class: 'kpis' }, kpi('Running', fmt.num(s.filter((x) => x.status === 'running').length), 'play', 'green'), kpi('Stopped', fmt.num(s.filter((x) => x.status === 'stopped').length), 'x', 'red'), kpi('Total', fmt.num(s.length), 'layers', 'blue')));
    el.appendChild(panel('Service Status', 'gear', table([{ label: 'Service', render: (x) => h('b', null, x.name) }, { label: 'Type', key: 'type' }, { label: 'Port', key: 'port' }, { label: 'Status', render: (x) => statusBadge(x.status) }, { label: 'Detail', key: 'detail' }], s)));
    el.appendChild(h('div', { class: 'note mt' }, 'All services run inside one Node.js process started with “npm start”. Run it as a Windows service (for example with NSSM) so it starts with the computer. An AI engine, when installed, runs as a separate worker, so core transactions never depend on it (ARCH-04).'));
  }

  // ================================================================== API & WebSocket
  async function apiPage(el: HTMLElement) {
    const [s, clients] = await Promise.all([get('/system/status'), get<Row[]>('/system/clients')]);
    const base = `${location.protocol}//${location.host}`;
    el.appendChild(I.pageHead('code', 'API & WebSocket', 'Authenticated REST APIs and real-time WebSocket on the LAN'));
    const byApp: Record<string, number> = {}; clients.forEach((c) => { byApp[c.app] = (byApp[c.app] || 0) + 1; });
    const apps = ['erp', 'mes', 'cps', 'server'];
    el.appendChild(h('div', { class: 'grid g3' },
      panel('Status', 'signal', h('dl', { class: 'kv' }, h('dt', null, 'API base URL'), h('dd', { class: 'mono' }, base + '/api'), h('dt', null, 'WebSocket URL'), h('dd', { class: 'mono' }, base.replace('http', 'ws') + '/ws?token=…'),
        h('dt', null, 'Authentication'), h('dd', null, 'Bearer session token (POST /api/auth/login)'), h('dt', null, 'Server'), h('dd', null, `Node.js ${s.node} + Express`))),
      panel('WebSocket Connections', 'wifi', I.donut(apps.map((a, i) => ({ label: a.toUpperCase() + ' clients', value: byApp[a] || 0, color: I.slot(i) })), fmt.num(clients.length), 'Online')),
      panel('Connected Clients', 'users', table([{ label: 'User', key: 'username' }, { label: 'App', key: 'app' }, { label: 'IP', key: 'ip' }, { label: 'Since', render: (c) => fmt.time(c.connected_at) }], clients, { empty: 'No clients' }))));
    const EP: [string, string, string][] = [['POST', '/api/auth/login', 'Sign in, returns session token'], ['GET', '/api/mes/animals', 'Search animals (paged)'], ['POST', '/api/mes/animals', 'Register an animal (MES-01)'],
      ['POST', '/api/mes/animals/:id/events', 'Group transfer / cull / death / slaughter / sale / cancel'], ['GET', '/api/mes/pedigree/:id', 'Pedigree, F, validation'], ['POST', '/api/mes/transfer/export', 'Signed transfer package'],
      ['POST', '/api/cps/acquisition', 'Submit a device reading (idempotent by event_uid)'], ['POST', '/api/cps/acquisition/batch', 'Submit buffered readings'], ['GET', '/api/erp/dashboard', 'Enterprise overview'], ['GET', '/api/system/status', 'Server status']];
    el.appendChild(h('div', { class: 'mt' }, panel('Main API Endpoints', 'code', table([{ label: 'Method', render: (e) => badge(e[0], e[0] === 'GET' ? 'good' : 'info') }, { label: 'Endpoint', render: (e) => h('span', { class: 'mono' }, e[1]) }, { label: 'Description', render: (e) => e[2] }], EP))));
  }

  // ================================================================== Database
  // One database (`livestock`); tables are prefixed by the owning application (sys_, erp_, mes_, cps_).
  async function database(el: HTMLElement) {
    const db = await get<DatabaseInfo>('/system/database');
    el.appendChild(I.pageHead('db', 'Database Management', `One database (${db.database}); each application owns the tables with its own prefix`));
    const tables = db.domains.reduce((a, d) => a + d.tables.length, 0);
    const records = db.domains.reduce((a, d) => a + d.rows, 0);
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Database', db.database, 'db', 'green', db.dialect === 'mysql' ? 'MySQL' : 'SQLite, embedded, offline'),
      kpi('Tables', fmt.num(tables), 'grid', 'purple', `${db.domains.length} owner prefixes`),
      kpi('Records', fmt.num(records), 'file', 'amber'),
      kpi('Size', db.size_bytes ? fmt.bytes(db.size_bytes) : '–', 'box', 'teal', db.dialect === 'mysql' ? 'reported by the MySQL server' : null)));
    el.appendChild(h('div', { class: 'grid g2' }, db.domains.map((d) => panel(d.label, 'db',
      table([{ label: 'Table', render: (t) => h('span', { class: 'mono' }, t.table) }, { label: 'Columns', render: (t) => fmt.num(t.columns), num: true }, { label: 'Rows', render: (t) => fmt.num(t.rows), num: true }], d.tables),
      [badge(`${d.name}_*`, 'purple'), badge(`${fmt.num(d.rows)} rows`, 'info')]))));
    el.appendChild(h('div', { class: 'note mt' },
      'The schema is defined in ', h('span', { class: 'mono' }, db.schema_file), ' and applied at start-up. Each application may only access the tables with its own prefix (sys_, erp_, mes_, cps_); data owned by another application is read through that application’s API. Location: ',
      h('span', { class: 'mono' }, db.location), '.'));
  }

  // ================================================================== Network & devices
  async function network(el: HTMLElement) {
    const [s, clients] = await Promise.all([get('/system/status'), get<Row[]>('/system/clients')]);
    let devices: Row[] | null = null;
    if (I.can('cps', 'read')) devices = await get<Row[]>('/cps/devices').catch(() => null);
    el.appendChild(I.pageHead('wifi', 'Network & Devices', 'LAN network, connections and field devices'));
    el.appendChild(h('div', { class: 'grid g3' },
      panel('Network Overview', 'wifi', h('dl', { class: 'kv' }, (s.lan_addresses as Row[]).map((a) => [h('dt', null, a.iface), h('dd', null, `${a.address} / ${a.netmask}`)]),
        h('dt', null, 'Port'), h('dd', null, String(s.port)), h('dt', null, 'Network mode'), h('dd', null, badge('LAN (offline)', 'good')))),
      panel('Connection Statistics', 'users', I.donut(['erp', 'mes', 'cps', 'server'].map((a, i) => ({ label: a.toUpperCase(), value: clients.filter((c) => c.app === a).length, color: I.slot(i) })), fmt.num(clients.length), 'Online')),
      panel('Device Status Summary', 'chip', devices ? h('div', { class: 'grid g2' },
        ['online', 'standby', 'offline', 'disabled'].map((st) => h('div', { class: 'panel', style: { textAlign: 'center' } }, h('div', { style: { fontSize: '24px', fontWeight: 700 } }, fmt.num(devices!.filter((d) => d.status === st).length)), statusBadge(st)))) : h('div', { class: 'empty' }, 'No access to CPS devices'))));
    if (devices) el.appendChild(h('div', { class: 'mt' }, panel('Field Devices', 'chip', table([{ label: 'Device', key: 'device_code' }, { label: 'Name', key: 'name' }, { label: 'Category', key: 'category' }, { label: 'Address', key: 'address' }, { label: 'Status', render: (d) => statusBadge(d.status) }, { label: 'Last seen', render: (d) => fmt.dt(d.last_seen) }], devices, { empty: 'No devices registered' }), [h('a', { href: '/cps/#/devices' }, 'Manage in CPS →')])));
  }

  // ================================================================== Security & users
  async function security(el: HTMLElement) {
    const [roles] = await Promise.all([get<Roles>('/system/roles')]);
    el.appendChild(I.pageHead('shield', 'Security & Users Management', 'Local users, roles and permissions (no cloud identity provider)',
      admin() ? [btn('Add User', 'plus', () => userForm(roles), 'primary'), btn('Sign out all other sessions', 'logout', async () => { if (await I.confirm('Revoke sessions', 'Sign out every session except yours?', 'Revoke', true)) { await api('POST', '/system/sessions/revoke-all', {}); toast('Sessions revoked', 'good'); } })] : null));
    let users: { users: Row[]; logins_today: Row[] } | null = null;
    if (sup()) users = await get<{ users: Row[]; logins_today: Row[] }>('/system/users');
    if (users) {
      const us = users.users;
      const lg: Record<string, number> = {}; users.logins_today.forEach((x) => { lg[x.action] = x.n; });
      const byRole = roles.roles.map((r) => us.filter((u) => u.role === r).length);
      el.appendChild(h('div', { class: 'kpis' }, kpi('Users', fmt.num(us.length), 'users', 'blue'), kpi('Successful Logins Today', fmt.num(lg.login || 0), 'check', 'green'),
        kpi('Failed Logins Today', fmt.num(lg['login.failed'] || 0), 'x', (lg['login.failed'] || 0) ? 'red' : 'teal'), kpi('Active Sessions', fmt.num(us.reduce((a, u) => a + u.sessions, 0)), 'activity', 'purple')));
      el.appendChild(h('div', { class: 'grid g-12' }, panel('User Overview', 'users', I.donut(roles.roles.map((r, i) => ({ label: r, value: byRole[i], color: I.slot(i) })), fmt.num(us.length), 'Users')),
        panel('Users', 'user', table([{ label: 'Username', render: (u) => h('b', null, u.username) }, { label: 'Full name', key: 'full_name' }, { label: 'Role', render: (u) => badge(u.role, u.role === 'Administrator' ? 'purple' : 'info') },
          { label: 'Specialties', render: (u) => ((u.specialties || []).length ? h('span', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } }, (u.specialties as string[]).map((sp) => badge(sp, 'info'))) : h('span', { class: 'muted' }, '–')) },
          { label: 'Status', render: (u) => (u.locked_until && u.locked_until > new Date().toISOString() ? badge('Locked', 'bad') : statusBadge(u.status)) }, { label: 'Must change pw', render: (u) => (u.must_change_password ? 'Yes' : 'No') },
          { label: 'Sessions', key: 'sessions', num: true }, { label: 'Last login', render: (u) => fmt.dt(u.last_login), nowrap: true },
          { label: '', render: (u) => (admin() ? h('span', { style: { display: 'flex', gap: '4px' } },
            h('button', { class: 'icon-btn', title: 'Edit', onclick: () => userEdit(u, roles) }, I.icon('edit', 16)),
            h('button', { class: 'icon-btn', title: 'Reset password', onclick: () => resetPw(u) }, I.icon('key', 16)),
            h('button', { class: 'icon-btn', title: 'Unlock', onclick: async () => { await api('POST', `/system/users/${u.id}/unlock`, {}); toast('Unlocked', 'good'); I.refresh(); } }, I.icon('lock', 16))) : null) }], us))));
    }
    const lvl = (p: string | undefined) => (p === 'write' ? badge('Full', 'good') : p === 'read' ? badge('Read', 'warn') : badge('None', 'bad'));
    const matrixCols: IIMS.Column<string>[] = [{ label: 'Module', render: (m) => m.toUpperCase() }];
    el.appendChild(h('div', { class: 'grid g2 mt' },
      panel('Role & Permission Matrix', 'grid', table(matrixCols.concat(roles.roles.map((r) => ({ label: r, render: (m: string) => lvl(roles.matrix[r][m]) }))), roles.modules)),
      panel('Security Policy', 'shield', h('div', { class: 'list-rows' },
        ['Passwords hashed with PBKDF2-SHA512 (120,000 iterations, per-user salt)', 'Minimum 10 characters with upper, lower, digit and symbol', 'Account locked 15 minutes after 5 failed sign-ins',
          'Sessions expire after inactivity (Settings → session timeout)', 'No shared default password: first admin password is generated and must be changed', 'Every privileged action is written to the audit log', 'Approvals (duplicate merge, trusting another unit’s key, restore) need Manager/Administrator']
          .map((t) => h('div', null, h('span', { style: { color: 'var(--good)' } }, I.icon('check', 16)), h('span', { class: 'grow' }, t)))))));
  }
  function userForm(roles: Roles) {
    formModal({ title: 'Add user', icon: 'user', intro: 'The user must change this password at first sign-in.', values: { role: 'Operator' },
      fields: ([{ name: 'username', label: 'Username', required: true }, { name: 'full_name', label: 'Full name', required: true }, { name: 'role', label: 'Role', type: 'select', required: true, options: roles.roles }, { name: 'password', label: 'Initial password', type: 'password', required: true, autocomplete: 'new-password' }] as IIMS.Field[]).concat(specialtyFields(roles)),
      onSubmit: async (v) => { await api('POST', '/system/users', Object.assign(stripSpecialties(v), { specialties: pickSpecialties(roles, v) })); I.refresh(); }, success: 'User created' });
  }
  function userEdit(u: Row, roles: Roles) {
    formModal({ title: `Edit ${u.username}`, icon: 'user', values: Object.assign({}, u, specialtyValues(u)),
      fields: ([{ name: 'full_name', label: 'Full name', required: true }, { name: 'role', label: 'Role', type: 'select', required: true, options: roles.roles }, { name: 'status', label: 'Status', type: 'select', options: ['active', 'disabled'] }] as IIMS.Field[]).concat(specialtyFields(roles)),
      onSubmit: async (v) => { await api('PATCH', `/system/users/${u.id}`, Object.assign(stripSpecialties(v), { specialties: pickSpecialties(roles, v) })); I.refresh(); }, success: 'User updated' });
  }
  function resetPw(u: Row) {
    formModal({ title: `Reset password — ${u.username}`, icon: 'key', intro: 'All of the user’s sessions end; they must choose a new password at next sign-in.',
      fields: [{ name: 'password', label: 'Temporary password', type: 'password', required: true, full: true, autocomplete: 'new-password' }],
      onSubmit: async (v) => { await api('POST', `/system/users/${u.id}/reset-password`, v); }, success: 'Password reset' });
  }

  // ================================================================== Logs & audit
  async function logs(el: HTMLElement) {
    el.appendChild(I.pageHead('log', 'Logs & Audit Management', 'System, operation and security events for ERP, MES and CPS'));
    if (!sup()) { el.appendChild(panel(null, null, h('div', { class: 'empty' }, 'The audit log is visible to Managers and Administrators.'))); return; }
    const q: Record<string, string | number> = { page: 1, pageSize: 15, level: '', module: '', q: '', from: '', to: '' };
    const head = h('div'); const out = h('div');
    const sel = (opts: [string, string][], key: string) => { const s = h('select', null, opts.map((o) => h('option', { value: o[0] }, o[1]))); s.addEventListener('change', () => { q[key] = s.value; q.page = 1; load(); }); return s; };
    const search = h('input', { type: 'search', placeholder: 'Search action, entity, detail' });
    const from = h('input', { type: 'date' }); const to = h('input', { type: 'date' });
    const apply = () => { q.q = search.value.trim(); q.from = from.value; q.to = to.value; q.page = 1; load(); };
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    let first = true;
    async function load() {
      const r = await get('/system/audit', q);
      if (first) {
        first = false;
        const trend = r.trend as Row[];
        const days: string[] = Array.from(new Set(trend.map((t) => t.day as string))).sort();
        const series = ['INFO', 'WARN', 'ERROR'].map((l, i) => ({ name: l === 'INFO' ? 'Normal' : l === 'WARN' ? 'Warning' : 'Error', color: I.slot([0, 3, 7][i]), values: days.map((d) => (trend.find((t) => t.day === d && t.level === l) || {}).n || 0) }));
        head.appendChild(h('div', { class: 'grid g2' },
          panel('Log Trend (last 7 days)', 'chart', days.length ? I.bars(days.map((d) => d.slice(5)), series, { stacked: true }) : h('div', { class: 'empty' }, 'No events')),
          panel('Log Distribution (7 days)', 'grid', I.donut((r.byModule as Row[]).map((m, i) => ({ label: m.module, value: m.n, color: I.slot(i) })), null, 'Events'))));
      }
      I.clear(out).appendChild(table([{ label: 'Time', render: (e) => fmt.dt(e.ts), nowrap: true }, { label: 'Level', render: (e) => badge(e.level, LEVEL[e.level]) }, { label: 'Module', key: 'module' },
        { label: 'User', key: 'username' }, { label: 'Action', render: (e) => h('span', { class: 'mono' }, e.action) }, { label: 'Entity', render: (e) => (e.entity ? `${e.entity} ${e.entity_id || ''}` : '–') },
        { label: 'Detail', render: (e) => (e.detail ? h('span', { title: e.detail }, e.detail.length > 80 ? e.detail.slice(0, 80) + '…' : e.detail) : '–') }, { label: 'IP', key: 'ip' }], r.rows as Row[], { empty: 'No matching events' }));
      out.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
      out.lastChild!.appendChild(btn('Export CSV (this page)', 'download', () => I.csv('audit.csv', ['ts', 'level', 'module', 'username', 'action', 'entity', 'entity_id', 'detail', 'ip'].map((k) => ({ key: k, label: k })), r.rows), 'small'));
    }
    el.appendChild(head);
    el.appendChild(h('div', { class: 'mt' }, panel('Audit Trail', 'log', h('div', null, h('div', { class: 'filters' },
      h('div', { class: 'field' }, h('label', null, 'Level'), sel([['', 'All levels'], ['INFO', 'Info'], ['WARN', 'Warning'], ['ERROR', 'Error']], 'level')),
      h('div', { class: 'field' }, h('label', null, 'Module'), sel([['', 'All modules'], ['MES', 'MES'], ['CPS', 'CPS'], ['ERP', 'ERP'], ['Security', 'Security'], ['System', 'System']], 'module')),
      h('div', { class: 'field' }, h('label', null, 'From'), from), h('div', { class: 'field' }, h('label', null, 'To'), to),
      h('div', { class: 'field' }, h('label', null, 'Search'), search), btn('Apply', 'search', apply, 'primary')), out))));
    await load();
  }

  // ================================================================== Backup & restore
  // A backup set holds one dump per domain (all tables with that prefix) plus a SHA-256 manifest.
  async function backups(el: HTMLElement) {
    const r = await get<BackupList>('/system/backups');
    const last = r.backups[0];
    el.appendChild(I.pageHead('backup', 'Backup & Restore Management', 'Full or per-domain (sys / erp / mes / cps tables) backups with SHA-256 manifest and integrity check',
      admin() ? [btn('Backup Now (full)', 'backup', async (e) => { const b0 = e.target as HTMLButtonElement; b0.disabled = true; try { const b = await api('POST', '/system/backups', { scope: 'full' }); toast(`Backup ${b.name} ${b.ok ? 'created and verified' : 'created but FAILED verification'}`, b.ok ? 'good' : 'bad'); I.refresh(); } catch (x) { toast((x as Error).message, 'bad'); b0.disabled = false; } }, 'primary'),
        btn('Backup one domain…', 'db', () => formModal({ title: 'Domain backup', fields: [{ name: 'scope', label: 'Domain', type: 'select', required: true, options: r.domains.map((d) => ({ value: d.name, label: `${d.name}_* — ${d.label}` })) }], submitLabel: 'Back up', onSubmit: async (v) => { await api('POST', '/system/backups', v); I.refresh(); }, success: 'Backup created' }))] : null));
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Last Backup', last ? fmt.dt(last.created_at) : 'None', 'clock', last ? 'green' : 'red', last ? last.status : 'Create one now'),
      kpi('Backup Sets', fmt.num(r.backups.length), 'file', 'blue'), kpi('Total Size', fmt.bytes(r.backups.reduce((a, b) => a + (b.size_bytes || 0), 0)), 'db', 'purple'),
      kpi('Schedule', r.scheduler.enabled ? `Daily ${r.scheduler.time}` : 'Disabled', 'clock', r.scheduler.enabled ? 'teal' : 'amber', `Keep last ${r.scheduler.keep} scheduled`)));
    el.appendChild(panel('Backup Files', 'file', table([{ label: 'Name', render: (b) => h('span', { class: 'mono' }, b.name) }, { label: 'Scope', key: 'scope' }, { label: 'Kind', key: 'kind' }, { label: 'Size', render: (b) => fmt.bytes(b.size_bytes), num: true },
      { label: 'Created', render: (b) => fmt.dt(b.created_at), nowrap: true }, { label: 'By', key: 'created_by' }, { label: 'Status', render: (b) => (b.on_disk ? statusBadge(b.status) : badge('Missing on disk', 'bad')) },
      { label: '', render: (b) => (admin() && b.on_disk ? h('span', { style: { display: 'flex', gap: '4px' } },
        btn('Verify', 'check', async () => { const v = await api<VerifyResult>('POST', `/system/backups/${b.name}/verify`, {}); toast(v.ok ? 'Backup verified: checksums and integrity OK' : 'Verification FAILED: ' + v.results.filter((x) => !x.ok).map((x) => `${x.domain}: ${x.problem}`).join('; '), v.ok ? 'good' : 'bad'); I.refresh(); }, 'small'),
        btn('Restore…', 'refresh', () => restore(b, r.domains), 'small'),
        h('button', { class: 'icon-btn danger', title: 'Delete', onclick: async () => { if (await I.confirm('Delete backup', `Delete ${b.name} from disk?`, 'Delete', true)) { await api('DELETE', `/system/backups/${b.name}`); I.refresh(); } } }, I.icon('trash', 16))) : null) }], r.backups, { empty: 'No backups yet' }),
    [h('span', { class: 'muted mono', style: { fontSize: '12px' } }, r.dir)]));
    el.appendChild(h('div', { class: 'note mt' }, 'Backups are portable table dumps of the single livestock database, one per domain (sys_, erp_, mes_, cps_ tables), so the same format works on embedded SQLite and on MySQL. Copy the backup folder to external media regularly; a backup on the same disk does not protect against disk failure.'));
  }
  async function restore(b: Row, domains: DomainRef[]) {
    const v = await api<VerifyResult>('POST', `/system/backups/${b.name}/verify`, {});
    const files = v.manifest.files;
    const avail = files.map((f) => f.domain);
    const domainFields = domains.filter((d) => avail.includes(d.name)).map((d): IIMS.Field => {
      const f = files.find((x) => x.domain === d.name);
      const counts = f && f.tables != null ? ` — ${fmt.num(f.tables)} tables, ${fmt.num(f.rows)} rows` : '';
      return { name: d.name, label: `${d.label}${counts}`, type: 'checkbox', full: true, default: d.name !== 'sys' };
    });
    formModal({
      title: `Restore from ${b.name}`, icon: 'alert', danger: true,
      intro: 'Only the tables of the selected domains are replaced; other domains are untouched. A safety backup of each selected domain is taken first. Restoring “sys” also restores users and sessions (you may be signed out).',
      fields: domainFields.concat([{ name: 'confirm', label: `Type ${b.name} to confirm`, required: true, full: true }]),
      submitLabel: 'Restore',
      onSubmit: async (val) => { const sel = avail.filter((d) => val[d]); if (!sel.length) throw new Error('Select at least one domain'); const r = await api<{ restored: string[]; safety_backups: string[] }>('POST', `/system/backups/${b.name}/restore`, { domains: sel, confirm: val.confirm }); I.refresh(); return r; },
      success: (r) => `Restored ${r.restored.join(', ')}. Safety backups: ${r.safety_backups.length}.`
    });
  }

  // ================================================================== Settings
  async function settings(el: HTMLElement) {
    const s = await get('/system/settings');
    el.appendChild(I.pageHead('gear', 'System Settings', 'Server, backup, security and registration settings'));
    const f = I.formFields([
      { type: 'section', label: 'General' }, { name: 'system_name', label: 'System name' }, { name: 'site_name', label: 'Site / farm' }, { name: 'time_zone', label: 'Time zone (display)' },
      { type: 'section', label: 'Backup' }, { name: 'backup_auto', label: 'Automatic daily full backup', type: 'select', options: [{ value: '1', label: 'Enabled' }, { value: '0', label: 'Disabled' }] },
      { name: 'backup_time', label: 'Backup time (HH:MM, server local time)', type: 'time' }, { name: 'backup_keep', label: 'Keep last N scheduled backups', type: 'number', min: 1, max: 365 },
      { type: 'section', label: 'Security' }, { name: 'session_minutes', label: 'Session timeout (minutes)', type: 'number', min: 5, max: 720 },
      { type: 'section', label: 'Registration' }, { name: 'reg_unit_code_pattern', label: 'Licensed unit ID format (regular expression)', help: 'Default ^\\d{9}$ (e.g. 025983460)' }], s);
    const err = h('div', { class: 'err' });
    const save = admin() ? btn('Save Settings', 'check', async () => { err.textContent = ''; try { await api('PUT', '/system/settings', f.read()); toast('Settings saved', 'good'); } catch (e) { err.textContent = (e as Error).message; } }, 'primary') : h('p', { class: 'muted' }, 'Only Administrators can change settings.');
    if (!admin()) Object.values(f.inputs).forEach((i) => { i.disabled = true; });
    el.appendChild(h('div', { class: 'grid g-21' }, panel('Configuration', 'gear', h('div', null, f.el, err, h('div', { style: { marginTop: '14px' } }, save))),
      panel('Offline operation', 'shield', h('div', { class: 'list-rows' }, ['No cloud APIs, telemetry or internet access required', 'All UI assets are served locally (no CDNs)', 'Dependencies are vendored in node_modules for offline install', 'Signed offline packages for higher-unit transfer'].map((t) => h('div', null, h('span', { style: { color: 'var(--good)' } }, I.icon('check', 16)), h('span', { class: 'grow' }, t)))))));
  }

  // ================================================================== Initial setup
  interface SetupStatus { completed: boolean; system_name: string; site_name: string; time_zone: string; reg_unit_code_pattern: string; users: number; organizations: number; farms: number; production_units: number }
  async function setup(el: HTMLElement) {
    const s = await get<SetupStatus>('/system/setup');
    el.appendChild(I.pageHead('check', 'Initial Setup', 'Record the organization, its farms and their licensed production units'));
    if (s.completed) {
      el.appendChild(panel('Setup complete', 'check', h('div', null,
        h('p', null, `${fmt.num(s.organizations)} organization unit(s), ${fmt.num(s.farms)} farm(s) and ${fmt.num(s.production_units)} production unit(s) are registered.`),
        h('p', { class: 'muted' }, 'Add more farms in ERP → Organization & Farms, and more production units in MES → Production Units. Add staff accounts in Security & Users.'),
        h('p', null, h('a', { href: '/erp/' }, 'Open ERP →'), ' · ', h('a', { href: '/mes/' }, 'Open MES →'), ' · ', h('a', { href: '#/security' }, 'Security & Users →')))));
      return;
    }
    if (!admin()) { el.appendChild(panel('Setup pending', 'alert', h('p', null, 'An Administrator must complete the initial setup before the system is used.'))); return; }
    const general = I.formFields([
      { name: 'system_name', label: 'System name', required: true }, { name: 'site_name', label: 'Site name', required: true, placeholder: 'e.g. Northern Ranch' },
      { name: 'time_zone', label: 'Time zone (display)', placeholder: 'UTC+08:00' },
      { name: 'reg_unit_code_pattern', label: 'Licensed unit ID format (regular expression)', help: 'Default ^\\d{9}$ — nine digits, e.g. 025983460' }], s);
    const org = I.formFields([
      { name: 'code', label: 'Code', required: true, placeholder: 'ENT-01' }, { name: 'name', label: 'Legal name', required: true },
      { name: 'contact', label: 'Contact' }, { name: 'address', label: 'Address' }, { name: 'description', label: 'Description', type: 'textarea', full: true }]);
    const farmFields = (): IIMS.Field[] => [
      { type: 'section', label: 'Farm' }, { name: 'code', label: 'Farm code', required: true }, { name: 'name', label: 'Farm name', required: true },
      { name: 'farm_type', label: 'Farm type', type: 'select', placeholder: '—', options: ['Dairy', 'Beef Production', 'Breeding', 'Fattening', 'Mixed', 'Other'] },
      { name: 'manager', label: 'Manager' }, { name: 'phone', label: 'Phone' }, { name: 'address', label: 'Address' },
      { name: 'area_ha', label: 'Area (ha)', type: 'number', min: 0, step: 'any' }, { name: 'capacity', label: 'Capacity (head)', type: 'number', min: 0 },
      { type: 'section', label: 'Licensed production unit (MES)' }, { name: 'unit_code', label: 'Licensed unit ID', required: true, placeholder: '025983460' },
      { name: 'unit_name', label: 'Unit name', required: true }, { name: 'species', label: 'Main species', type: 'select', placeholder: '—', options: ['Cattle', 'Sheep', 'Goat', 'Pig', 'Other'] }];
    const farms: { form: IIMS.Form; box: HTMLElement }[] = [];
    const farmList = h('div');
    const renumber = () => farms.forEach((f, i) => { (f.box.querySelector('.farm-title') as HTMLElement).textContent = `Farm ${i + 1}`; });
    const addFarm = () => {
      const form = I.formFields(farmFields());
      const box: HTMLElement = h('div', { class: 'panel', style: { marginTop: '12px', padding: '14px' } },
        h('div', { style: { display: 'flex', alignItems: 'center' } }, h('b', { class: 'farm-title grow' }), btn('Remove', 'x', () => {
          if (farms.length === 1) { toast('At least one farm is required', 'warn'); return; }
          farms.splice(farms.findIndex((x) => x.box === box), 1); box.remove(); renumber();
        }, 'sm')), form.el);
      farms.push({ form, box }); farmList.appendChild(box); renumber();
    };
    addFarm();
    const err = h('div', { class: 'err', role: 'alert' });
    const submit = async () => {
      err.textContent = '';
      const g = general.read(); const o = org.read();
      const body = Object.assign({}, g, { organization: o, farms: farms.map((f) => {
        const v = f.form.read();
        return { code: v.code, name: v.name, farm_type: v.farm_type, manager: v.manager, phone: v.phone, address: v.address, area_ha: v.area_ha, capacity: v.capacity, unit: { unit_code: v.unit_code, name: v.unit_name, species: v.species } };
      }) });
      try {
        await api('POST', '/system/setup', body);
        toast('Initial setup complete', 'good'); I.refresh();
      } catch (e) {
        const d = (e as Error & { data?: { errors?: string[] } }).data;
        err.textContent = d && d.errors && d.errors.length > 1 ? d.errors.join(' · ') : (e as Error).message;
      }
    };
    const skip = async () => {
      if (!(await I.confirm('Skip initial setup', 'You can then create the organization, farms and production units yourself in ERP and MES.', 'Skip'))) return;
      try { await api('POST', '/system/setup', { skip: true }); I.refresh(); } catch (e) { err.textContent = (e as Error).message; }
    };
    el.appendChild(h('div', { class: 'note warn' }, `This installation is empty: ${fmt.num(s.users)} user account(s), no organization yet. Complete the steps below once; afterwards manage everything in ERP and MES.`));
    el.appendChild(h('div', { class: 'grid g2 mt' }, panel('1 · System', 'gear', general.el), panel('2 · Organization (enterprise)', 'layers', org.el)));
    el.appendChild(h('div', { class: 'mt' }, panel('3 · Farms and production units', 'home', h('div', null,
      h('p', { class: 'muted', style: { marginTop: 0 } }, 'Each farm is linked to one licensed production unit; animals, feeding and health records in MES belong to that unit.'),
      farmList, h('div', { style: { marginTop: '12px' } }, btn('Add another farm', 'plus', addFarm))))));
    el.appendChild(h('div', { class: 'mt' }, err, h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, btn('Complete setup', 'check', submit, 'primary'), btn('Skip for now', null, skip))));
  }

  const aiPage = (el: HTMLElement) => {
    el.appendChild(I.pageHead('brain', 'AI & Models Management', 'Local model training, evaluation, deployment and inference'));
    el.appendChild(h('div', { class: 'kpis' }, kpi('AI Engine', 'Not installed', 'brain', 'purple'), kpi('Deployed Models', '0', 'layers', 'blue'), kpi('Training Jobs', '0', 'activity', 'teal')));
    el.appendChild(I.planned('AI & Models console', 'a later release', 'ARCH-03, AIM-01..08, VAL-01..03', ['Model library with dataset, licence, checksum and hardware requirements', 'Local training with reproducible seeds; held-out evaluation against baselines', 'Approval-gated deployment and rollback; no promotion on training accuracy alone', 'Inference history, latency and drift monitoring']));
  };

  I.boot({
    app: 'server', module: 'system', system: 'SERVER', theme: 'server', icon: 'server', subtitle: 'Server Console', brandSub: 'Server Console',
    nav: [
      { id: 'dashboard', label: 'Server Dashboard', icon: 'home', render: dashboard },
      { id: 'services', label: 'Services', icon: 'layers', render: services },
      { id: 'api', label: 'API & WebSocket', icon: 'code', render: apiPage },
      { id: 'database', label: 'Database', icon: 'db', render: database },
      { id: 'network', label: 'Network & Devices', icon: 'wifi', render: network },
      { id: 'security', label: 'Security & Users', icon: 'shield', render: security },
      { id: 'logs', label: 'Logs & Audit', icon: 'log', render: logs },
      { id: 'backup', label: 'Backup & Restore', icon: 'backup', render: backups },
      { id: 'settings', label: 'System Settings', icon: 'gear', render: settings },
      { id: 'setup', label: 'Initial Setup', icon: 'check', render: setup },
      { id: 'ai', label: 'AI & Models', icon: 'brain', render: aiPage }
    ]
  });
})();
