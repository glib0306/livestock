/* MES client: official production and scientific records. */
(function () {
  'use strict';
  const I = IIMS;
  const { h, fmt, api, get, panel, kpi, table, pager, btn, badge, statusBadge, formModal, modal, toast } = I;
  type Row = IIMS.Row;
  type Column = IIMS.Column;

  const GT = ['Seed Female', 'Seed Male', 'Candidate', 'Fattening', 'Nurturing', 'Young'];
  const gtColor = (t: string) => I.slot(Math.max(GT.indexOf(t), 0)); // colour follows the group, never its rank
  const GT_KPI: Record<string, [string, string]> = { 'Seed Female': ['purple', 'heart'], 'Seed Male': ['blue', 'cow'], Candidate: ['teal', 'layers'], Fattening: ['amber', 'scale'], Nurturing: ['green', 'feed'], Young: ['pink', 'cow'] };
  const EVENT_LABEL: Record<string, string> = { register: 'Registration', transfer: 'Group transfer', cull: 'Culling', death: 'Death', slaughter: 'Slaughter', sale: 'Sale', cancel: 'Cancellation', parent_correction: 'Parent correction', merge: 'Duplicate merge', update: 'Identity update' };
  const w = () => I.can('mes', 'write');
  const sup = () => ['Administrator', 'Manager'].includes(I.state.user!.role);
  let groupsCache: Row[] | null = null; let unitsCache: Row[] | null = null;
  const groups = async (force?: boolean): Promise<Row[]> => (groupsCache && !force ? groupsCache : (groupsCache = await get<Row[]>('/mes/groups')));
  const units = async (force?: boolean): Promise<Row[]> => (unitsCache && !force ? unitsCache : (unitsCache = await get<Row[]>('/mes/units')));
  const regLink = (a: Row | null | undefined) => (a ? h('a', { href: `#/registration/${a.id}` }, a.reg_id) : '–');
  const resolveReg = async (reg: IIMS.FieldValue | string): Promise<number | null> => (reg ? (await get('/mes/animals/by-reg/' + encodeURIComponent(String(reg)))).id : null);

  // ================================================================== Dashboard
  async function dashboard(el: HTMLElement) {
    const d = await get('/mes/summary');
    const monthly: Row[] = d.monthly; const todayEvents: Row[] = d.todayEvents;
    el.appendChild(I.pageHead('cow', 'MES Production Overview', 'Livestock production execution and scientific records',
      w() ? [btn('Register Animal', 'plus', () => registerAnimal(), 'primary')] : null));
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Registered Animals (live)', fmt.num(d.live), 'cow', 'green'),
      kpi('Production Groups', fmt.num(d.groups.length), 'layers', 'blue'),
      kpi('Pedigree-only Ancestors', fmt.num(d.pedigreeOnly), 'tree', 'purple', 'Excluded from inventory'),
      kpi('Open Duplicate Flags', fmt.num(d.openDuplicates), 'alert', d.openDuplicates ? 'red' : 'teal', 'Awaiting human review'),
      kpi('Inbreeding F ≥ 6.25%', fmt.num(d.highInbreeding), 'dna', 'amber', 'Live animals'),
      kpi('Weighings Today', fmt.num(d.weightsToday), 'scale', 'teal')));
    const byType: number[] = GT.map((t) => d.byGroupType[t] || 0);
    const months: string[] = Array.from(new Set(monthly.map((m) => m.month as string))).sort();
    const evSeries = ['register', 'transfer', 'cull', 'sale'].map((t, i) => ({ name: EVENT_LABEL[t], color: I.slot([0, 2, 7, 3][i]), values: months.map((m) => (monthly.find((x) => x.month === m && x.event_type === t) || ({} as Row)).n || 0) }));
    el.appendChild(h('div', { class: 'grid g-21' },
      panel('Animal Population by Production Group', 'chart', I.bars(GT, [{ name: 'Animals', color: 'var(--s1)', values: byType }], { title: 'Animals per group' })),
      panel("Today's Operations", 'clock', todayEvents.length ? h('div', { class: 'list-rows' }, todayEvents.map((e) => h('div', null, h('span', { class: 'grow' }, EVENT_LABEL[e.event_type] || e.event_type), h('b', null, fmt.num(e.n))))) : h('div', { class: 'empty' }, 'No events recorded today'))));
    el.appendChild(h('div', { class: 'grid g2 mt' },
      panel('Production Events (last 6 months)', 'activity', months.length ? I.bars(months, evSeries, { stacked: true }) : h('div', { class: 'empty' }, 'No events yet')),
      panel('Recent Events', 'log', table([
        { label: 'Date', render: (r) => fmt.date(r.event_date), nowrap: true },
        { label: 'Animal', render: (r) => h('a', { href: `#/registration/${r.animal_id}` }, r.reg_id) },
        { label: 'Event', render: (r) => EVENT_LABEL[r.event_type] || r.event_type },
        { label: 'By', key: 'username' }], d.recent as Row[]))));
  }

  // ================================================================== Registration
  async function registration(el: HTMLElement, params: string[], initialGroup?: string | null) {
    const q: Record<string, string | number> = { q: '', group: initialGroup || '', sex: '', status: '', unit: '', page: 1, pageSize: 10 };
    const gs = await groups(true);
    const us = await units(true);
    el.appendChild(I.pageHead('tag', 'Livestock Registration', 'Register, maintain and manage individual livestock (ID = ProductionUnitID_Year_Sequence)',
      w() ? [btn('Register Animal', 'plus', () => registerAnimal(), 'primary'), btn('Production Units', 'building', () => I.go('units'))] : null));
    const counts: Record<string, number> = {}; gs.forEach((g) => { counts[g.group_type] = (counts[g.group_type] || 0) + g.animals; });
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total (live)', fmt.num(gs.reduce((a, g) => a + g.animals, 0)), 'cow', 'green'),
      GT.map((t) => kpi(t, fmt.num(counts[t] || 0), GT_KPI[t][1], GT_KPI[t][0]))));
    const search = h('input', { type: 'search', placeholder: 'Reg. ID, individual no., RFID, name', style: { width: '260px' } });
    const sel = (opts: string[][], key: string) => { const s = h('select', null, opts.map((o) => h('option', { value: o[0] }, o[1]))); s.addEventListener('change', () => { q[key] = s.value; q.page = 1; load(); }); return s; };
    const out = h('div');
    const filters = h('div', { class: 'filters' },
      h('div', { class: 'field' }, h('label', null, 'Search'), search),
      h('div', { class: 'field' }, h('label', null, 'Group'), (function () { const gsel = sel([['', 'All groups']].concat(gs.map((g) => [g.code, `${g.name} (${g.code})`])), 'group'); gsel.value = String(q.group); return gsel; })()),
      h('div', { class: 'field' }, h('label', null, 'Sex'), sel([['', 'All'], ['M', 'Male'], ['F', 'Female']], 'sex')),
      h('div', { class: 'field' }, h('label', null, 'Status'), sel([['', 'All (not merged)'], ['active', 'Active'], ['culled', 'Culled'], ['dead', 'Dead'], ['slaughtered', 'Slaughtered'], ['sold', 'Sold'], ['cancelled', 'Cancelled'], ['merged', 'Merged']], 'status')),
      h('div', { class: 'field' }, h('label', null, 'Unit'), sel([['', 'All units']].concat(us.map((u) => [u.unit_code, `${u.unit_code} ${u.name}`])), 'unit')),
      btn('Search', 'search', () => { q.q = search.value.trim(); q.page = 1; load(); }, 'primary'),
      btn('Export CSV', 'download', async () => { const r = await get('/mes/animals', Object.assign({}, q, { page: 1, pageSize: 200 })); I.csv('animals.csv', CSV_COLS, r.rows); }));
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { q.q = search.value.trim(); q.page = 1; load(); } });
    el.appendChild(panel('Animal Records', 'log', h('div', null, filters, out)));
    async function load() {
      const r = await get('/mes/animals', q);
      I.clear(out);
      out.appendChild(table(ANIMAL_COLS, r.rows as Row[], { onRow: (a) => animalDetail(a.id), empty: 'No animals match. Register the first animal with “Register Animal”.' }));
      out.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
    }
    await load();
    I.on('mes.animal', () => load());
    if (params[0]) animalDetail(Number(params[0]));
  }
  const ANIMAL_COLS: Column[] = [
    { label: 'Registration ID', render: (a) => h('b', null, a.reg_id), nowrap: true },
    { label: 'Indiv. No.', key: 'individual_no' },
    { label: 'Name', key: 'name' },
    { label: 'Sex', render: (a) => fmt.sex(a.sex), nowrap: true },
    { label: 'Breed', render: (a) => `${a.species} (${a.breed})` },
    { label: 'Group', render: (a) => (a.is_pedigree_only ? badge('Pedigree only', 'purple') : a.group_code || '–') },
    { label: 'Birth Date', render: (a) => fmt.date(a.birth_date), nowrap: true },
    { label: 'Age', render: (a) => fmt.age(a.birth_date), nowrap: true },
    { label: 'RFID', key: 'rfid' },
    { label: 'F', render: (a) => (a.inbreeding_f == null ? '–' : fmt.pct(a.inbreeding_f, 2)), num: true },
    { label: 'Status', render: (a) => statusBadge(a.status) }];
  const CSV_COLS: IIMS.CsvColumn[] = ['reg_id', 'unit_code', 'individual_no', 'name', 'species', 'breed', 'strain', 'sex', 'birth_date', 'entry_date', 'group_code', 'status', 'rfid', 'qr_code', 'inbreeding_f'].map((k) => ({ key: k, label: k }));

  async function registerAnimal(prefill?: Row) {
    const [gs, us] = await Promise.all([groups(true), units(true)]);
    if (!us.length) { toast('Register a production unit first (Production Units).', 'warn'); I.go('units'); return; }
    formModal({
      title: 'Register Animal', icon: 'tag', wide: true,
      intro: 'The registration ID is generated automatically. Possible duplicates are flagged for review; nothing is merged automatically.',
      values: Object.assign({ unit_code: us[0].unit_code, species: 'Cattle', reg_date: I.today(), entry_date: I.today() }, prefill || {}),
      fields: [
        { type: 'section', label: 'Identity' },
        { name: 'unit_code', label: 'Production unit (licensed ID)', type: 'select', required: true, options: us.map((u) => ({ value: u.unit_code, label: `${u.unit_code} — ${u.name}` })) },
        { name: 'individual_no', label: 'Individual number', required: true, placeholder: 'e.g. 2480' },
        { name: 'name', label: 'Name' },
        { name: 'sex', label: 'Sex', type: 'select', required: true, placeholder: '— select —', options: [{ value: 'M', label: 'Male' }, { value: 'F', label: 'Female' }] },
        { name: 'species', label: 'Species', type: 'select', required: true, options: ['Cattle', 'Sheep', 'Goat', 'Pig', 'Other'] },
        { name: 'breed', label: 'Breed', required: true, placeholder: 'e.g. Angus' },
        { name: 'strain', label: 'Strain' },
        { name: 'birth_date', label: 'Birth date', type: 'date' },
        { name: 'entry_date', label: 'Entry date', type: 'date' },
        { name: 'reg_date', label: 'Registration date', type: 'date', help: 'Its year goes into the registration ID' },
        { type: 'section', label: 'Parentage (registered animals only)' },
        { name: 'sire_reg', label: 'Sire registration ID', placeholder: 'e.g. 025983460_23_12' },
        { name: 'dam_reg', label: 'Dam registration ID' },
        { type: 'section', label: 'Placement & electronic identity' },
        { name: 'group_code', label: 'Production group', type: 'select', placeholder: '— none (pedigree-only) —', options: gs.filter((g) => g.status === 'active').map((g) => ({ value: g.code, label: `${g.name} (${g.group_type})` })) },
        { name: 'is_pedigree_only', label: 'Pedigree-only ancestor (not in live inventory)', type: 'checkbox' },
        { name: 'external_reg_id', label: 'Existing registration no. (ancestors from other units)', help: 'Leave empty to generate a new ID' },
        { name: 'rfid', label: 'RFID tag' },
        { name: 'qr_code', label: 'QR code' },
        { name: 'visual_id', label: 'Visual ID / ear tag' }],
      submitLabel: 'Register',
      onSubmit: async (v) => {
        v.sire_id = await resolveReg(v.sire_reg).catch(() => { throw new Error(`Sire ${v.sire_reg} not found`); });
        v.dam_id = await resolveReg(v.dam_reg).catch(() => { throw new Error(`Dam ${v.dam_reg} not found`); });
        delete v.sire_reg; delete v.dam_reg;
        if (v.is_pedigree_only) v.group_code = null;
        const r = await api('POST', '/mes/animals', v);
        if (r.duplicates.length) toast(`Registered ${r.animal.reg_id}. ${r.duplicates.length} possible duplicate(s) flagged for review.`, 'warn');
        else toast(`Registered ${r.animal.reg_id}`, 'good');
        groupsCache = null;
        return r;
      }
    });
  }

  async function animalDetail(id: number) {
    const d = await get('/mes/animals/' + id);
    const a: Row = d.animal;
    const weights: Row[] = d.weights;
    const closeRef: { fn: () => void } = { fn: () => {} };
    const actions: HTMLElement[] = [];
    if (w() && a.status === 'active' && !a.is_pedigree_only) actions.push(btn('Group Event', 'swap', () => { closeRef.fn(); groupEvent(a); }));
    if (w()) actions.push(btn('Edit Identity', 'edit', () => { closeRef.fn(); editIdentity(a); }));
    if (w()) actions.push(btn('Add Weight', 'scale', () => { closeRef.fn(); addWeight(a); }));
    actions.push(btn('Pedigree', 'tree', () => { closeRef.fn(); I.go('pedigree/' + a.id); }, 'primary'));
    const body = h('div', null,
      h('div', { class: 'grid g2' },
        h('dl', { class: 'kv' },
          h('dt', null, 'Registration ID'), h('dd', null, h('b', null, a.reg_id)),
          h('dt', null, 'Unit / Year / Seq.'), h('dd', null, `${a.unit_code} / ${a.reg_year} / ${a.seq || 'external'}`),
          h('dt', null, 'Individual no.'), h('dd', null, a.individual_no),
          h('dt', null, 'Name'), h('dd', null, a.name || '–'),
          h('dt', null, 'Species / breed'), h('dd', null, `${a.species} / ${a.breed}${a.strain ? ' / ' + a.strain : ''}`),
          h('dt', null, 'Sex'), h('dd', null, fmt.sex(a.sex)),
          h('dt', null, 'Birth / entry'), h('dd', null, `${fmt.date(a.birth_date)} / ${fmt.date(a.entry_date)} (${fmt.age(a.birth_date)})`)),
        h('dl', { class: 'kv' },
          h('dt', null, 'Status'), h('dd', null, statusBadge(a.status), a.merged_into ? ` → merged into #${a.merged_into}` : ''),
          h('dt', null, 'Group'), h('dd', null, a.is_pedigree_only ? badge('Pedigree only', 'purple') : a.group_code || '–'),
          h('dt', null, 'Sire'), h('dd', null, regLink(d.sire)),
          h('dt', null, 'Dam'), h('dd', null, regLink(d.dam)),
          h('dt', null, 'Inbreeding F'), h('dd', null, a.inbreeding_f == null ? '–' : fmt.pct(a.inbreeding_f, 3)),
          h('dt', null, 'RFID / QR / visual'), h('dd', null, `${a.rfid || '–'} / ${a.qr_code || '–'} / ${a.visual_id || '–'}`),
          h('dt', null, 'Record version'), h('dd', null, `v${a.version}, updated ${fmt.dt(a.updated_at)}`))),
      (d.duplicate_flags as Row[]).some((f) => f.status === 'open') ? h('p', { class: 'note warn' }, 'This record has open duplicate flags. Review them under Duplicates.') : null,
      h('h3', { style: { margin: '16px 0 8px', fontSize: '14px' } }, 'Event history'),
      table([{ label: 'Date', render: (e) => fmt.date(e.event_date), nowrap: true }, { label: 'Event', render: (e) => EVENT_LABEL[e.event_type] || e.event_type },
        { label: 'From', key: 'from_group' }, { label: 'To', key: 'to_group' }, { label: 'Detail', render: (e) => detailText(e.detail) }, { label: 'By', key: 'username' }], d.events as Row[]),
      h('h3', { style: { margin: '16px 0 8px', fontSize: '14px' } }, 'Weights'),
      weights.length > 1 ? I.lines(weights.slice().reverse().map((x) => fmt.date(x.measured_at)), [{ name: 'Body weight (kg)', color: 'var(--s1)', values: weights.slice().reverse().map((x) => x.weight_kg) }], { zero: false, height: 160, fmt: (v) => fmt.num(v, 1) + ' kg' }) : null,
      table([{ label: 'Measured', render: (x) => fmt.dt(x.measured_at) }, { label: 'kg', render: (x) => fmt.num(x.weight_kg, 1), num: true }, { label: 'Source', key: 'source' }, { label: 'Device', key: 'device_code' }], weights, { empty: 'No weights recorded' }),
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '16px', flexWrap: 'wrap' } }, actions));
    closeRef.fn = modal({ title: `Animal ${a.reg_id}`, icon: 'cow', wide: true, body });
  }
  function detailText(s: string | null | undefined): string {
    if (!s) return '–';
    try { const o: Row = JSON.parse(s); return Object.keys(o).filter((k) => o[k] != null && o[k] !== false).map((k) => `${k}: ${typeof o[k] === 'object' ? JSON.stringify(o[k]) : o[k]}`).join('; ') || '–'; } catch (_) { return s; }
  }

  async function groupEvent(a: Row) {
    const gs = await groups(true);
    formModal({
      title: `Group event — ${a.reg_id}`, icon: 'swap',
      intro: `Current group: ${a.group_code || '–'}. Exit events (culling, death, slaughter, sale, cancellation) remove the animal from live inventory and are kept in its history.`,
      values: { event_type: 'transfer', event_date: I.today() },
      fields: [{ name: 'event_type', label: 'Event', type: 'select', required: true, options: [{ value: 'transfer', label: 'Group transfer' }, { value: 'cull', label: 'Culling' }, { value: 'death', label: 'Death' }, { value: 'slaughter', label: 'Slaughter' }, { value: 'sale', label: 'Sale' }, { value: 'cancel', label: 'Registration cancellation' }] },
        { name: 'event_date', label: 'Date', type: 'date', required: true },
        { name: 'to_group', label: 'To group (transfer)', type: 'select', placeholder: '—', options: gs.filter((g) => g.code !== a.group_code && g.status === 'active').map((g) => ({ value: g.code, label: `${g.name} (${g.group_type})` })) },
        { name: 'cause', label: 'Cause (culling / death)' },
        { name: 'buyer', label: 'Buyer (sale)' }, { name: 'price', label: 'Price (sale)', type: 'number', min: 0, step: '0.01' },
        { name: 'reason', label: 'Reason / note (required for cancellation)', full: true }],
      submitLabel: 'Record event',
      onSubmit: async (v) => { await api('POST', `/mes/animals/${a.id}/events`, v); groupsCache = null; I.refresh(); },
      success: 'Event recorded'
    });
  }
  function editIdentity(a: Row) {
    formModal({
      title: `Edit identity — ${a.reg_id}`, icon: 'edit', intro: 'Parentage is changed through Pedigree correction; group through Group events. Every change is versioned and audited.',
      values: a,
      fields: [{ name: 'name', label: 'Name' }, { name: 'strain', label: 'Strain' }, { name: 'rfid', label: 'RFID tag' }, { name: 'qr_code', label: 'QR code' }, { name: 'visual_id', label: 'Visual ID' }, { name: 'entry_date', label: 'Entry date', type: 'date' }],
      onSubmit: async (v) => { v.version = a.version; Object.keys(v).forEach((k) => { if (v[k] == null) v[k] = ''; }); await api('PATCH', `/mes/animals/${a.id}`, v); I.refresh(); },
      success: 'Saved'
    });
  }
  function addWeight(a: Row) {
    formModal({
      title: `Manual weight — ${a.reg_id}`, icon: 'scale', values: { measured_at: new Date().toISOString().slice(0, 16) },
      fields: [{ name: 'weight_kg', label: 'Weight (kg)', type: 'number', required: true, min: 0, step: '0.1' }, { name: 'measured_at', label: 'Measured at', type: 'datetime-local', required: true }],
      onSubmit: async (v) => { await api('POST', `/mes/animals/${a.id}/weights`, { weight_kg: v.weight_kg, measured_at: new Date(String(v.measured_at)).toISOString() }); },
      success: 'Weight recorded'
    });
  }

  // ================================================================== Production units
  async function unitsPage(el: HTMLElement) {
    const us = await units(true);
    el.appendChild(I.pageHead('building', 'Production Units', 'Licensed production unit identifiers used in registration IDs',
      w() ? [btn('Add Unit', 'plus', () => formModal({ title: 'Add production unit', icon: 'building',
        fields: [{ name: 'unit_code', label: 'Licensed unit ID', required: true, placeholder: '025983460', help: 'Format set in Server → Settings (default: 9 digits)' }, { name: 'name', label: 'Name', required: true }, { name: 'species', label: 'Main species', type: 'select', placeholder: '—', options: ['Cattle', 'Sheep', 'Goat', 'Pig', 'Other'] }],
        onSubmit: async (v) => { await api('POST', '/mes/units', v); unitsCache = null; I.refresh(); }, success: 'Unit added' }), 'primary')] : null));
    el.appendChild(panel('Units', 'building', table([{ label: 'Unit ID', key: 'unit_code' }, { label: 'Name', key: 'name' }, { label: 'Species', key: 'species' }, { label: 'Status', render: (u) => statusBadge(u.status) }, { label: 'Created', render: (u) => fmt.dt(u.created_at) }], us, { empty: 'No production units yet' })));
  }

  // ================================================================== Production groups
  async function groupsPage(el: HTMLElement) {
    const gs = await groups(true);
    el.appendChild(I.pageHead('layers', 'Production Groups Management', 'Seed Female, Seed Male, Candidate, Fattening, Nurturing and Young groups',
      w() ? [btn('Create Group', 'plus', () => formModal({ title: 'Create production group', icon: 'layers',
        fields: [{ name: 'name', label: 'Name', required: true }, { name: 'group_type', label: 'Group type', type: 'select', required: true, options: GT }, { name: 'species', label: 'Species' }, { name: 'breed', label: 'Breed' }],
        onSubmit: async (v) => { await api('POST', '/mes/groups', v); groupsCache = null; I.refresh(); }, success: 'Group created' }), 'primary')] : null));
    const counts: Record<string, number> = {}; gs.forEach((g) => { counts[g.group_type] = (counts[g.group_type] || 0) + g.animals; });
    const total = gs.reduce((a, g) => a + g.animals, 0);
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total Animals', fmt.num(total), 'cow', 'green'), GT.map((t) => kpi(t, fmt.num(counts[t] || 0), GT_KPI[t][1], GT_KPI[t][0]))));
    const from = h('input', { type: 'date', value: I.today().slice(0, 8) + '01' }); const to = h('input', { type: 'date', value: I.today() });
    const inv = h('div');
    const loadInv = async () => {
      const rows = await get<Row[]>('/mes/inventory', { from: from.value, to: to.value });
      I.clear(inv).appendChild(table([{ label: 'Group', render: (r) => h('span', null, h('i', { class: 'swatch', style: { background: gtColor(r.group_type) } }), r.name) }, { label: 'Type', key: 'group_type' },
        { label: 'Registered', key: 'registered', num: true }, { label: 'Transfer in', key: 'transfer_in', num: true }, { label: 'Transfer out', key: 'transfer_out', num: true },
        { label: 'Culled', key: 'culled', num: true }, { label: 'Dead', key: 'dead', num: true }, { label: 'Slaughtered', key: 'slaughtered', num: true }, { label: 'Sold', key: 'sold', num: true },
        { label: 'Net change', render: (r) => (r.net > 0 ? '+' : '') + r.net, num: true }, { label: 'Current', render: (r) => h('b', null, fmt.num(r.current)), num: true }], rows));
      inv.appendChild(h('div', { style: { marginTop: '8px' } }, btn('Export CSV', 'download', () => I.csv(`inventory_${from.value}_${to.value}.csv`, Object.keys(rows[0] || {}).map((k) => ({ key: k, label: k })), rows), 'small')));
    };
    el.appendChild(h('div', { class: 'grid g-12' },
      panel('Group Distribution', 'chart', I.donut(GT.map((t) => ({ label: t, value: counts[t] || 0, color: gtColor(t) })), fmt.num(total), 'Total')),
      panel('Production Groups', 'layers', table([{ label: 'Code', key: 'code' }, { label: 'Name', key: 'name' }, { label: 'Type', render: (g) => h('span', null, h('i', { class: 'swatch', style: { background: gtColor(g.group_type) } }), g.group_type) },
        { label: 'Breed', key: 'breed' }, { label: 'Animals', render: (g) => fmt.num(g.animals), num: true }, { label: 'Status', render: (g) => statusBadge(g.status) },
        { label: '', render: (g) => h('a', { href: '#/registration', onclick: () => { sessionStorage.setItem('mes.groupFilter', g.code); } }, 'Animals →') }], gs))));
    el.appendChild(h('div', { class: 'mt' }, panel('Inventory Reconciliation', 'log', h('div', null,
      h('div', { class: 'filters' }, h('div', { class: 'field' }, h('label', null, 'From'), from), h('div', { class: 'field' }, h('label', null, 'To'), to), btn('Apply', 'refresh', loadInv, 'primary'),
        h('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'Movements by event date. Pedigree-only ancestors are excluded.')), inv))));
    await loadInv();
  }

  // ================================================================== Pedigree
  /** A pedigree slot: a node, null (parent not recorded) or undefined (child itself unknown). */
  type PedNode = Row | null | undefined;
  async function pedigreePage(el: HTMLElement, params: string[]) {
    const input = h('input', { type: 'text', placeholder: 'Registration ID / RFID / individual no.', style: { width: '320px' } });
    const out = h('div');
    const find = async () => {
      const v = input.value.trim(); if (!v) return;
      const r = await get('/mes/animals', { q: v, pageSize: 5, pedigreeOnly: 'any' });
      const rows: Row[] = r.rows;
      const exact = rows.find((a) => a.reg_id === v) || rows[0];
      if (!exact) { toast('No matching animal', 'warn'); return; }
      I.go('pedigree/' + exact.id);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') find(); });
    el.appendChild(I.pageHead('tree', 'Pedigree & Genealogy', 'Four-generation pedigree; coefficients use the full verified ancestry',
      [input, btn('Find', 'search', find, 'primary'), sup() ? btn('Recalculate all F', 'refresh', async () => { const r = await api('POST', '/mes/pedigree/recalculate', {}); toast(`Recalculated ${r.recalculated} animals`, 'good'); }) : null]));
    el.appendChild(out);
    if (!params[0]) { out.appendChild(panel(null, null, h('div', { class: 'empty' }, 'Enter an animal to show its pedigree.'))); return; }
    const p = await get('/mes/pedigree/' + params[0]);
    const root: Row = p.tree;
    input.value = root.reg_id;
    // Lay out generations G1..G4 as columns.
    const cols: PedNode[][] = [[root]];
    for (let g = 1; g < 4; g++) cols.push(([] as PedNode[]).concat(...cols[g - 1].map((n): PedNode[] => (n ? [n.sire || null, n.dam || null] : [undefined, undefined]))));
    const heads = ['G1 (Individual)', 'G2 (Parents)', 'G3 (Grandparents)', 'G4 (Great-grandparents)'];
    const node = (n: PedNode, g: number, i: number) => {
      // undefined = the child itself is unknown: keep the slot but leave it blank
      if (n === undefined) return h('div', { class: 'ped-node blank', 'aria-hidden': 'true' });
      if (!n) return h('div', { class: 'ped-node unknown' }, g === 0 ? '' : `${i % 2 ? 'Dam' : 'Sire'} not recorded`);
      return h('div', { class: `ped-node ${n.sex === 'M' ? 'm' : 'f'}${g === 0 ? ' root' : ''}`, title: 'Open pedigree', onclick: () => I.go('pedigree/' + n.id) },
        h('span', { class: 'r' }, `${n.sex === 'M' ? '♂' : '♀'} ${n.reg_id}`), h('span', { class: 's' }, `${n.breed}${n.birth_date ? ' · ' + n.birth_date : ''}${n.inbreeding_f ? ' · F ' + fmt.pct(n.inbreeding_f, 2) : ''}`));
    };
    const tree = h('div', { class: 'ped' }, cols.map((c, g) => h('div', null, h('div', { class: 'ped-head' }, heads[g]), h('div', { class: 'ped-col', style: { minHeight: '440px' } }, c.map((n, i) => node(n, g, i))))));
    const v: Row[] = p.validation;
    const common: Row[] = p.common_ancestors;
    out.appendChild(h('div', { class: 'grid g-21' },
      panel(`Pedigree — ${root.reg_id}`, 'tree', tree, [btn('Animal record', 'eye', () => animalDetail(root.id), 'small')]),
      h('div', { class: 'grid' },
        panel('Inbreeding & Kinship', 'dna', h('div', null,
          h('div', { style: { fontSize: '30px', fontWeight: 700 } }, fmt.pct(p.inbreeding_f, 3)),
          h('div', { class: 'muted' }, `Inbreeding coefficient F (tabular method over ${p.depth_known} known generation(s))`),
          common.length ? h('div', { style: { marginTop: '10px' } }, h('b', null, 'Common ancestors of sire and dam'),
            table([{ label: 'Ancestor', key: 'reg_id' }, { label: 'Gens to sire', key: 'depthA', num: true }, { label: 'Gens to dam', key: 'depthB', num: true }], common)) : h('p', { class: 'muted' }, 'No common ancestors between sire and dam in the recorded pedigree.'))),
        panel('Pedigree Validation', 'shield', table([{ label: 'Check', key: 'item' }, { label: 'Result', render: (c) => statusBadge(c.result === 'warning' ? 'warning' : c.result) }, { label: 'Note', key: 'note' }], v)))));
    const correction = w() ? panel('Pedigree Correction (Parent Data)', 'edit', h('div', null,
      h('p', { class: 'muted', style: { marginTop: 0 } }, 'Select an existing registered individual. Cycles, wrong sex, wrong species and impossible birth order are rejected. Dependent records are kept and coefficients of all descendants are recalculated.'),
      h('div', { style: { display: 'flex', gap: '8px' } },
        btn('Correct sire', 'edit', () => correctParent(root, 'sire'), 'primary'), btn('Correct dam', 'edit', () => correctParent(root, 'dam'), 'primary')))) : null;
    out.appendChild(h('div', { class: 'grid g2 mt' }, correction,
      panel('Pedigree History', 'clock', table([{ label: 'Date', render: (c) => fmt.dt(c.created_at) }, { label: 'Role', key: 'parent_role' }, { label: 'Old', render: (c) => c.old_parent_id ? '#' + c.old_parent_id : '–' }, { label: 'New', render: (c) => c.new_parent_id ? '#' + c.new_parent_id : '–' }, { label: 'Reason', key: 'reason' }, { label: 'By', key: 'username' }], p.corrections as Row[], { empty: 'No corrections recorded' }))));
  }
  function correctParent(root: Row, role: 'sire' | 'dam') {
    formModal({
      title: `Correct ${role} of ${root.reg_id}`, icon: 'edit',
      fields: [{ name: 'parent_reg', label: `New ${role} registration ID (empty = unknown)`, full: true }, { name: 'reason', label: 'Correction reason', type: 'select', required: true, full: true, options: ['DNA parentage verification', 'Registration error', 'Duplicate record resolution', 'Data entry mistake', 'Other (documented)'] }],
      submitLabel: 'Save correction',
      onSubmit: async (v) => {
        const pid = v.parent_reg ? await resolveReg(v.parent_reg).catch(() => { throw new Error(`${v.parent_reg} is not registered`); }) : null;
        const r = await api('POST', `/mes/pedigree/${root.id}/correct`, { role, parent_id: pid, reason: v.reason });
        I.refresh(); return r;
      },
      success: (r) => `Saved. Coefficients recalculated for ${r.recalculated} animal(s).`
    });
  }

  // ================================================================== Shared helpers (nutrition, breeding, health)
  const P2_KIND: Record<string, string> = { draft: 'warn', approved: 'good', rejected: 'bad', superseded: 'idle', optimal: 'good', infeasible: 'bad', unbounded: 'bad', current: 'good', archived: 'idle', active: 'good', inactive: 'idle', clear: 'good', carrier: 'warn', affected: 'bad',
    pending: 'warn', recorded: 'info', open: 'warn', released: 'good', confirmed: 'bad', dismissed: 'idle', pregnant: 'good', not_pregnant: 'idle', calved: 'good', aborted: 'bad' };
  const st = (s: string | null | undefined) => badge(s ? (s.charAt(0).toUpperCase() + s.slice(1)).replace(/_/g, ' ') : '–', (s && P2_KIND[s]) || 'idle');
  const SPECIES = ['Cattle', 'Sheep', 'Goat', 'Pig', 'Other'];
  const sub = (t: string) => h('h3', { style: { margin: '16px 0 8px', fontSize: '14px' } }, t);
  const fld = (label: string, input: Node) => h('div', { class: 'field' }, h('label', null, label), input);
  const hasSpec = (s: string): boolean => { const u = I.state.user as (IIMS.User & { specialties?: string[] }) | null; return !!u && Array.isArray(u.specialties) && u.specialties.indexOf(s) >= 0; };
  /** Server error text plus any problems / violations / exclusions the server listed. */
  const errText = (e: unknown): string => {
    const err = e as IIMS.ApiError; const d: Row = err.data || {}; const list: string[] = [];
    ['problems', 'violations'].forEach((k) => { if (Array.isArray(d[k])) (d[k] as unknown[]).forEach((x) => list.push(typeof x === 'object' && x ? String((x as Row).name || JSON.stringify(x)) : String(x))); });
    if (Array.isArray(d.excluded)) (d.excluded as Row[]).slice(0, 10).forEach((x) => list.push(`${x.reg_id}: ${x.reason}`));
    return err.message + (list.length ? ' — ' + list.join('; ') : '');
  };
  /** api() with the full server message; also shown as a toast. */
  const call = async (method: string, path: string, body?: unknown): Promise<Row> => {
    try { return await api(method, path, body); } catch (e) { const m = errText(e); toast(m, 'bad'); throw new Error(m); }
  };
  const rangeText = (min: unknown, max: unknown, d?: number): string => {
    const a = min != null && min !== ''; const b = max != null && max !== '';
    return a && b ? `${fmt.num(min, d)} – ${fmt.num(max, d)}` : a ? `≥ ${fmt.num(min, d)}` : b ? `≤ ${fmt.num(max, d)}` : '–';
  };
  /** Reliability / usage as a small bar and a percentage. */
  const meterCell = (frac: number | null | undefined, text?: string) => {
    if (frac == null || isNaN(Number(frac))) return '–';
    const p = Math.max(0, Math.min(100, Math.round(Number(frac) * 100)));
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
      h('span', { class: 'meter', style: { width: '64px', display: 'inline-block' } }, h('i', { style: { width: p + '%' } })), text || `${p}%`);
  };
  /** Approve / reject for a specialist review (the server enforces specialty and author ≠ reviewer). */
  function reviewBtns(what: string, path: string, specialty: string, after: () => void, before?: () => void): HTMLElement {
    const open = (decision: 'approve' | 'reject') => {
      if (before) before();
      formModal({
        title: `${decision === 'approve' ? 'Approve' : 'Reject'} ${what}`, icon: decision === 'approve' ? 'check' : 'x', danger: decision === 'reject',
        intro: `Requires the ${specialty} specialty, and the author cannot review their own work.${hasSpec(specialty) ? '' : ` Your account does not list the ${specialty} specialty, so the server will refuse.`}`,
        fields: [{ name: 'note', label: decision === 'reject' ? 'Reason' : 'Note', type: 'textarea', full: true, required: decision === 'reject' }],
        submitLabel: decision === 'approve' ? 'Approve' : 'Reject',
        onSubmit: async (v) => { const r = await call('POST', path, { decision, note: v.note }); after(); return r; },
        success: decision === 'approve' ? 'Approved' : 'Rejected'
      });
    };
    return h('span', { style: { display: 'flex', gap: '6px' } }, btn('Approve', 'check', () => open('approve'), 'small primary'), btn('Reject', 'x', () => open('reject'), 'small danger'));
  }
  interface TabCtx { reload: () => void; changed: () => void }
  interface TabDef { id: string; label: string; render: (out: HTMLElement, ctx: TabCtx) => Promise<void> }
  /** Sub-tabs (same .tabs pattern as Duplicate Review); the open tab is remembered for the session. */
  function tabbed(key: string, defs: TabDef[], onChange?: () => void): HTMLElement {
    const bar = h('div', { class: 'tabs', role: 'tablist' }); const out = h('div');
    let cur = sessionStorage.getItem('mes.tab.' + key) || '';
    if (!defs.some((d) => d.id === cur)) cur = defs[0].id;
    let seq = 0;
    const changed = () => { if (onChange) onChange(); };
    const show = async (id: string): Promise<void> => {
      cur = id; sessionStorage.setItem('mes.tab.' + key, id);
      Array.from(bar.children).forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.t === id));
      const my = ++seq; const box = h('div');
      I.clear(out).appendChild(h('div', { class: 'empty' }, 'Loading…'));
      try {
        await defs.find((d) => d.id === id)!.render(box, { reload: () => { changed(); show(cur); }, changed });
        if (my === seq) I.clear(out).appendChild(box);
      } catch (e) { if (my === seq) I.clear(out).appendChild(panel('Could not load this section', 'alert', h('p', { class: 'err' }, errText(e)))); }
    };
    defs.forEach((d) => bar.appendChild(h('button', { 'data-t': d.id, role: 'tab', onclick: () => { show(d.id); } }, d.label)));
    show(cur);
    return h('div', null, bar, out);
  }

  // ================================================================== Feed & Nutrition
  const N = '/mes/nutrition';
  interface NutMeta { nutrients: Row[]; standards: Row[]; categories: string[]; mixer_capacity_kg: number }
  const nutOf = (meta: NutMeta, code: string): Row => meta.nutrients.find((n) => n.code === code) || { code, name: code, unit: '' };

  async function feedPage(el: HTMLElement) {
    const meta = await get<NutMeta>(N + '/meta');
    el.appendChild(I.pageHead('feed', 'Feed & Nutrition', 'Ingredient library, nutrient requirements, least-cost formulation under hard constraints, and specialist-approved prescriptions'));
    const kp = h('div', { class: 'kpis' });
    const loadKpis = async () => {
      const s = await get(N + '/summary');
      I.clear(kp);
      [kpi('Active Ingredients', fmt.num(s.ingredients), 'feed', 'green'),
        kpi('Requirements', fmt.num(s.requirements), 'file', 'blue'),
        kpi('Formulation Runs', fmt.num(s.runs), 'chart', 'teal'),
        kpi('Infeasible Runs', fmt.num(s.infeasible_runs), 'alert', s.infeasible_runs ? 'amber' : 'teal', 'Diagnosed, never relaxed'),
        kpi('Awaiting Review', fmt.num(s.pending_review), 'clock', s.pending_review ? 'amber' : 'purple', 'Draft prescriptions'),
        kpi('Approved Prescriptions', fmt.num(s.approved), 'check', 'green')].forEach((k) => kp.appendChild(k));
    };
    await loadKpis();
    el.appendChild(kp);
    el.appendChild(tabbed('feed', [
      { id: 'ingredients', label: 'Ingredient library', render: (o, c) => feedIngredients(o, c, meta) },
      { id: 'requirements', label: 'Requirements', render: (o, c) => feedRequirements(o, c, meta) },
      { id: 'formulate', label: 'Formulate', render: (o, c) => feedFormulate(o, c, meta) },
      { id: 'runs', label: 'Formulation runs', render: (o, c) => feedRuns(o, c, meta) },
      { id: 'prescriptions', label: 'Prescriptions', render: (o, c) => feedPrescriptions(o, c, meta) }], () => { loadKpis().catch(() => undefined); }));
  }

  const KEY_NUTRIENTS = ['NEm', 'NEg', 'CP', 'NDF', 'Ca', 'P'];
  async function feedIngredients(out: HTMLElement, ctx: TabCtx, meta: NutMeta) {
    const all = h('input', { type: 'checkbox' });
    const box = h('div');
    const load = async () => {
      const rows = await get<Row[]>(N + '/ingredients', { status: all.checked ? 'any' : '' });
      I.clear(box).appendChild(table([
        { label: 'Code', render: (g) => h('b', null, g.code), nowrap: true },
        { label: 'Name', key: 'name' },
        { label: 'Category', key: 'category' },
        { label: 'DM %', render: (g) => fmt.num(g.dm_pct, 1), num: true },
        { label: 'Price / kg', render: (g) => fmt.num(g.price_per_kg, 3), num: true },
        { label: 'Inclusion % DM', render: (g) => `${fmt.num(g.min_inclusion_pct)} – ${fmt.num(g.max_inclusion_pct)}`, nowrap: true },
        { label: 'Key nutrients (DM basis)', render: (g) => KEY_NUTRIENTS.filter((k) => g.composition[k] != null).map((k) => `${k} ${fmt.num(g.composition[k], 2)}`).join(' · ') || '–' },
        { label: 'Stock (kg)', render: (g) => fmt.num(g.available_kg), num: true },
        { label: 'Version', render: (g) => 'v' + g.version, num: true },
        { label: 'Status', render: (g) => st(g.status) },
        { label: '', render: (g) => (w() ? btn('Edit', 'edit', () => ingredientForm(meta, g, ctx.reload), 'small') : null) }], rows,
      { empty: 'No ingredients yet. Add the feeds you use with “Add ingredient”.' }));
    };
    all.addEventListener('change', () => { load().catch((e) => toast(errText(e), 'bad')); });
    out.appendChild(panel('Ingredient Library', 'feed', h('div', null,
      h('div', { class: 'filters' }, h('label', { class: 'check' }, all, 'Show inactive'),
        h('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'Composition on a dry-matter basis, price per kg as fed. Inclusion limits are safety limits that formulation can never exceed. Every edit is versioned and audited.')), box),
    w() ? [btn('Add ingredient', 'plus', () => ingredientForm(meta, null, ctx.reload), 'small primary')] : null));
    await load();
  }

  function ingredientForm(meta: NutMeta, g: Row | null, after: () => void) {
    const vals: Row = g ? Object.assign({}, g) : { category: meta.categories[0], min_inclusion_pct: 0, max_inclusion_pct: 100, status: 'active' };
    if (g) meta.nutrients.forEach((n) => { vals['n_' + n.code] = g.composition[n.code]; });
    const nutFields = meta.nutrients.map((n): IIMS.Field => ({ name: 'n_' + n.code, label: `${n.code} — ${n.name} (${n.unit})`, type: 'number', min: 0, step: 'any' }));
    formModal({
      title: g ? `Edit ingredient ${g.code} (v${g.version})` : 'Add ingredient', icon: 'feed', wide: true, values: vals,
      intro: 'Nutrient values are per kg of dry matter. Leave a nutrient empty when it is unknown (it then counts as 0 for minimums and blocks a maximum on that nutrient).',
      fields: ([
        { name: 'code', label: 'Code', required: true, placeholder: 'e.g. CORN' },
        { name: 'name', label: 'Name', required: true },
        { name: 'category', label: 'Category', type: 'select', required: true, options: meta.categories },
        { name: 'dm_pct', label: 'Dry matter (%)', type: 'number', required: true, min: 1, max: 100, step: 'any' },
        { name: 'price_per_kg', label: 'Price per kg as fed', type: 'number', min: 0, step: 'any' },
        { name: 'available_kg', label: 'Stock available (kg as fed)', type: 'number', min: 0, step: 'any', help: 'Empty = not limited' },
        { name: 'min_inclusion_pct', label: 'Minimum inclusion (% of DM)', type: 'number', min: 0, max: 100, step: 'any' },
        { name: 'max_inclusion_pct', label: 'Maximum inclusion (% of DM)', type: 'number', min: 0, max: 100, step: 'any' },
        { name: 'source', label: 'Source / reference', placeholder: 'e.g. lab report, feed table' },
        { name: 'status', label: 'Status', type: 'select', options: ['active', 'inactive'] },
        { type: 'section', label: 'Composition (dry-matter basis)' }] as IIMS.Field[]).concat(nutFields),
      onSubmit: async (v) => {
        const body: Row = {}; const composition: Row = {};
        Object.keys(v).forEach((k) => { if (k.indexOf('n_') === 0) { if (v[k] != null) composition[k.slice(2)] = v[k]; } else body[k] = v[k]; });
        body.composition = composition;
        const r = g ? await call('PUT', `${N}/ingredients/${g.id}`, body) : await call('POST', N + '/ingredients', body);
        after(); return r;
      },
      success: (r) => `Saved ${r.code} (v${r.version})`
    });
  }

  function requirementView(r: Row, meta: NutMeta): HTMLElement {
    const bounds: Row = r.bounds || {}; const daily: Row = r.daily || {};
    const notes: string[] = r.notes || [];
    return h('div', null,
      h('div', { style: { display: 'flex', gap: '24px', alignItems: 'baseline', flexWrap: 'wrap' } },
        h('div', null, h('div', { style: { fontSize: '28px', fontWeight: 700 } }, fmt.num(r.dmi_kg, 2) + ' kg'), h('div', { class: 'muted' }, 'Dry-matter intake (DMI) per head per day')),
        h('div', { class: 'mono muted' }, r.standard)),
      sub('Diet concentration limits (DM basis)'),
      table([{ label: 'Nutrient', render: (b) => `${b.code} — ${nutOf(meta, b.code).name}` }, { label: 'Unit', render: (b) => nutOf(meta, b.code).unit },
        { label: 'Minimum', render: (b) => fmt.num(b.min, 3), num: true }, { label: 'Maximum', render: (b) => fmt.num(b.max, 3), num: true }],
      Object.keys(bounds).map((k) => ({ code: k, min: bounds[k].min, max: bounds[k].max })), { empty: 'No limits' }),
      Object.keys(daily).length ? [sub('Daily requirement per head'), table([{ label: 'Quantity', key: 'k' }, { label: 'Value', render: (x) => fmt.num(x.v, 3), num: true }], Object.keys(daily).map((k) => ({ k: k.replace(/_/g, ' '), v: daily[k] })))] : null,
      notes.length ? h('ul', { class: 'muted', style: { fontSize: '12.5px' } }, notes.map((n) => h('li', null, n))) : null);
  }

  async function feedRequirements(out: HTMLElement, ctx: TabCtx, meta: NutMeta) {
    const [reqs, gs] = await Promise.all([get<Row[]>(N + '/requirements'), groups(true)]);
    const name = h('input', { type: 'text', placeholder: 'e.g. Fattening steers 300 kg' });
    const std = h('select', null, meta.standards.map((s) => h('option', { value: s.code }, `${s.code} (${s.species === '*' ? 'any species' : s.species})`)));
    const ttype = h('select', null, [['group', 'Production group'], ['animal', 'Single animal'], ['custom', 'Custom (no target)']].map((o) => h('option', { value: o[0] }, o[1])));
    const tcode = h('input', { type: 'text', list: 'mes-feed-groups', placeholder: 'Group code or registration ID' });
    const dl = h('datalist', { id: 'mes-feed-groups' }, gs.filter((g) => g.status === 'active').map((g) => h('option', { value: g.code }, `${g.name} (${g.group_type})`)));
    const species = h('select', null, SPECIES.map((s) => h('option', { value: s }, s)));
    const speciesWrap = fld('Species', species);
    const stdName = h('div', { class: 'muted', style: { fontSize: '12.5px', margin: '4px 0 10px' } });
    const inputsBox = h('div'); const res = h('div');
    let form: IIMS.Form | null = null;
    const drawInputs = () => {
      const s = meta.standards.find((x) => x.code === std.value)!;
      stdName.textContent = s.name;
      speciesWrap.style.display = s.species === '*' ? '' : 'none';
      form = I.formFields((s.inputs as Row[]).map((i): IIMS.Field => ({ name: i.key, label: `${i.label} (${i.unit})`, type: 'number', min: i.min, max: i.max, step: 'any', default: i.default == null ? null : i.default, help: `${i.min} – ${i.max}${i.default != null ? `, default ${i.default}` : ''}` })));
      I.clear(inputsBox).appendChild(form.el);
      I.clear(res);
    };
    std.addEventListener('change', drawInputs);
    drawInputs();
    const inputs = (): Row => { const v = form!.read(); const o: Row = {}; Object.keys(v).forEach((k) => { if (v[k] != null) o[k] = v[k]; }); return o; };
    const preview = async () => {
      I.clear(res);
      try { res.appendChild(panel('Preview', 'eye', requirementView(await api('POST', N + '/requirements/preview', { standard: std.value, inputs: inputs() }), meta))); } catch (e) { res.appendChild(h('p', { class: 'err' }, errText(e))); }
    };
    const save = async () => {
      if (!name.value.trim()) { toast('Enter a name for the requirement', 'warn'); return; }
      try {
        const r = await call('POST', N + '/requirements', { name: name.value.trim(), standard: std.value, target_type: ttype.value, target_code: tcode.value.trim() || null, species: species.value, inputs: inputs() });
        toast(`Requirement #${r.id} saved (DMI ${fmt.num(r.results.dmi_kg, 2)} kg)`, 'good'); ctx.reload();
      } catch (_) { /* shown by call() */ }
    };
    const formPanel = panel('Calculate a Requirement', 'file', h('div', null,
      h('div', { class: 'form-grid' }, h('div', { class: 'field full' }, h('label', null, 'Standard'), std), fld('Name', name), fld('Target', ttype), fld('Target code', tcode), speciesWrap), dl,
      stdName, inputsBox,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '12px' } }, btn('Preview', 'eye', preview), w() ? btn('Save requirement', 'check', save, 'primary') : null),
      h('div', { class: 'mt' }, res)));
    const showReq = (r: Row) => modal({ title: `Requirement #${r.id} — ${r.name}`, icon: 'file', wide: true,
      body: h('div', null, h('dl', { class: 'kv' }, h('dt', null, 'Species'), h('dd', null, r.species), h('dt', null, 'Target'), h('dd', null, `${r.target_type}${r.target_code ? ' ' + r.target_code : ''}`),
        h('dt', null, 'Inputs'), h('dd', null, Object.keys(r.inputs || {}).map((k) => `${k} = ${r.inputs[k]}`).join(', ') || '–'), h('dt', null, 'Created'), h('dd', null, `${fmt.dt(r.created_at)} by ${r.username}`)),
      requirementView(r.results, meta)) });
    const listPanel = panel('Saved Requirements', 'log', table([
      { label: '#', key: 'id', num: true },
      { label: 'Name', render: (r) => h('b', null, r.name) },
      { label: 'Target', render: (r) => (r.target_code ? `${r.target_type} ${r.target_code}` : r.target_type) },
      { label: 'Standard', render: (r) => h('span', { class: 'mono' }, r.standard) },
      { label: 'DMI kg', render: (r) => fmt.num(r.results.dmi_kg, 2), num: true },
      { label: 'Limits', render: (r) => Object.keys(r.results.bounds || {}).map((k) => `${k} ${rangeText(r.results.bounds[k].min, r.results.bounds[k].max, 3)}`).join(' · ') },
      { label: 'Created', render: (r) => fmt.date(r.created_at), nowrap: true }, { label: 'By', key: 'username' }], reqs,
    { empty: 'No requirements saved yet', onRow: showReq }));
    out.appendChild(h('div', { class: 'grid g2' }, formPanel, listPanel));
  }

  async function feedFormulate(out: HTMLElement, ctx: TabCtx, meta: NutMeta) {
    const [reqs, ings] = await Promise.all([get<Row[]>(N + '/requirements'), get<Row[]>(N + '/ingredients')]);
    const f = I.formFields([
      { name: 'name', label: 'Ration name', placeholder: 'Default: “Ration for <requirement>”' },
      { name: 'requirement_id', label: 'Requirement', type: 'select', placeholder: '— none (enter DMI and limits below) —', options: reqs.map((r) => ({ value: r.id, label: `#${r.id} ${r.name} (DMI ${fmt.num(r.results.dmi_kg, 2)} kg)` })) },
      { name: 'dmi_kg', label: 'DMI (kg DM / head / day)', type: 'number', min: 0.05, max: 40, step: 'any', help: 'Empty = from the requirement' },
      { name: 'head_count', label: 'Head count (optional)', type: 'number', min: 1, step: 1, help: 'With days: ingredient stock is checked' },
      { name: 'days', label: 'Days (optional)', type: 'number', min: 1, step: 1 }]);
    if (reqs.length) f.inputs.requirement_id.value = String(reqs[0].id);
    const checks = ings.map((g) => ({ g, cb: h('input', { type: 'checkbox', checked: true }) }));
    const ingList = h('div', { class: 'grid g2', style: { gap: '6px 16px' } }, checks.map((c) => h('label', { class: 'check' }, c.cb,
      h('span', null, h('b', null, c.g.code), ' ', c.g.name, h('span', { class: 'muted' }, ` · ${c.g.category} · DM ${fmt.num(c.g.dm_pct, 1)} % · ${fmt.num(c.g.price_per_kg, 3)}/kg · ≤ ${fmt.num(c.g.max_inclusion_pct)} % DM`)))));
    const setAll = (on: boolean) => checks.forEach((c) => { c.cb.checked = on; });
    const numIn = () => h('input', { type: 'number', step: 'any', min: 0, style: { width: '100px' } });
    const lim = meta.nutrients.map((n) => ({ n, min: numIn(), max: numIn() }));
    const limTable = table([{ label: 'Nutrient', render: (x) => `${x.n.code} — ${x.n.name}` }, { label: 'Unit (DM)', render: (x) => x.n.unit }, { label: 'Minimum', render: (x) => x.min }, { label: 'Maximum', render: (x) => x.max }], lim as unknown as Row[]);
    const res = h('div');
    const run = async () => {
      const v = f.read();
      const ids = checks.filter((c) => c.cb.checked).map((c) => c.g.id);
      if (!ids.length) { toast('Select at least one ingredient', 'warn'); return; }
      const bounds: Row = {};
      lim.forEach((x) => {
        const mn = x.min.value === '' ? null : Number(x.min.value); const mx = x.max.value === '' ? null : Number(x.max.value);
        if (mn != null || mx != null) bounds[x.n.code] = Object.assign({}, mn != null ? { min: mn } : {}, mx != null ? { max: mx } : {});
      });
      const body: Row = { name: v.name, requirement_id: v.requirement_id ? Number(v.requirement_id) : null, dmi_kg: v.dmi_kg, head_count: v.head_count, days: v.days, ingredient_ids: ids, bounds };
      I.clear(res).appendChild(h('div', { class: 'empty' }, 'Solving…'));
      try {
        const r = await call('POST', N + '/formulations', body);
        I.clear(res).appendChild(panel('Result', r.status === 'optimal' ? 'check' : 'alert', runView(r, meta, ctx.changed)));
        toast(r.status === 'optimal' ? 'Least-cost ration found and verified' : 'No feasible ration: see the diagnosis', r.status === 'optimal' ? 'good' : 'warn');
        ctx.changed();
      } catch (e) { I.clear(res).appendChild(h('p', { class: 'err' }, (e as Error).message)); }
    };
    out.appendChild(h('div', { class: 'grid g2' },
      panel('Problem', 'file', h('div', null, f.el, sub('Additional diet limits (optional)'),
        h('p', { class: 'muted', style: { marginTop: 0, fontSize: '12.5px' } }, 'With a requirement, limits can only be added or tightened; requirement minimums are never lowered.'), limTable)),
      panel('Ingredients', 'feed', ings.length ? ingList : h('div', { class: 'empty' }, 'No active ingredients. Add them in the Ingredient library.'),
        [btn('All', null, () => setAll(true), 'small'), btn('None', null, () => setAll(false), 'small')])));
    out.appendChild(h('div', { style: { margin: '14px 0' } }, w() ? btn('Formulate least-cost ration', 'play', run, 'primary') : h('span', { class: 'muted' }, 'MES write access is needed to run a formulation.')));
    out.appendChild(res);
  }

  /** A formulation run: the verified ration, or the diagnosis of an infeasible problem. */
  function runView(run: Row, meta: NutMeta, after?: () => void, before?: () => void): HTMLElement {
    const head = h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '10px' } },
      h('b', null, `#${run.id} ${run.name}`), st(run.status), h('span', { class: 'muted' }, `${fmt.dt(run.created_at)} · ${run.username} · ${run.solver}`));
    const notes: string[] = (run.problem && run.problem.notes) || [];
    const noteEl = notes.length ? h('ul', { class: 'muted', style: { fontSize: '12.5px' } }, notes.map((n) => h('li', null, n))) : null;
    if (run.status !== 'optimal' || !run.solution) {
      const d: Row = run.diagnosis || {};
      const viol: Row[] = d.least_infeasible_violations || [];
      return h('div', null, head,
        h('div', { class: 'note warn' }, h('b', null, `No feasible ration (${d.status || run.status}). `), d.message || 'Nothing was relaxed.'),
        d.inclusion_total_pct ? h('p', { class: 'muted' }, `Within their inclusion limits the selected ingredients can make up ${fmt.num(d.inclusion_total_pct.min, 2)} – ${fmt.num(d.inclusion_total_pct.max, 2)} % of the dry matter (the ration needs exactly 100 %).`) : null,
        sub('Each constraint checked on its own'),
        table([{ label: 'Constraint', key: 'name' },
          { label: 'Required', render: (c) => rangeText(c.required && c.required.min, c.required && c.required.max, 4) },
          { label: 'Achievable with these ingredients', render: (c) => (c.achievable ? rangeText(c.achievable.min, c.achievable.max, 4) : 'not achievable') },
          { label: 'Result', render: (c) => (c.conflict ? badge('Conflict', 'bad') : badge('OK on its own', 'good')) }], d.constraints || [], { empty: 'No nutrient constraints' }),
        viol.length ? [sub('Still violated at the closest (least-infeasible) mix'), table([{ label: 'Constraint', key: 'name' }, { label: 'Value', render: (x) => fmt.num(x.value, 4), num: true },
          { label: 'Limit', render: (x) => rangeText(x.lo, x.hi, 4) }, { label: 'Shortfall', render: (x) => fmt.num(x.shortfall, 4), num: true }], viol)] : null,
        noteEl);
    }
    const s: Row = run.solution; const lines: Row[] = s.lines; const nuts: Row[] = s.nutrients;
    const sum = (k: string) => lines.reduce((a, l) => a + Number(l[k] || 0), 0);
    const total: Row = { code: 'Total', name: '', pct_dm: sum('pct_dm'), pct_as_fed: sum('pct_as_fed'), kg_dm_per_head: sum('kg_dm_per_head'), kg_as_fed_per_head: sum('kg_as_fed_per_head'), cost_per_head: sum('cost_per_head'), total: true };
    const v = s.verification || {};
    return h('div', null, head,
      h('div', { class: 'kpis' },
        kpi('Cost / Head / Day', fmt.num(s.cost_per_head_day, 2), 'dollar', 'green'),
        kpi('Cost / kg DM', fmt.num(s.cost_per_kg_dm, 3), 'dollar', 'teal'),
        kpi('DMI / Head', fmt.num(s.dmi_kg, 2) + ' kg', 'feed', 'blue'),
        kpi('As Fed / Head', fmt.num(s.as_fed_kg_per_head, 2) + ' kg', 'scale', 'amber', `Mix is ${fmt.num(s.dm_pct_of_mix, 1)} % DM`)),
      h('div', { class: 'grid g-21' },
        h('div', null, sub('Ration (per head per day)'), table([
          { label: 'Code', render: (l) => (l.total ? h('b', null, 'Total') : l.code) }, { label: 'Ingredient', key: 'name' },
          { label: '% DM', render: (l) => fmt.num(l.pct_dm, 2), num: true }, { label: '% as fed', render: (l) => fmt.num(l.pct_as_fed, 2), num: true },
          { label: 'kg DM', render: (l) => fmt.num(l.kg_dm_per_head, 3), num: true }, { label: 'kg as fed', render: (l) => fmt.num(l.kg_as_fed_per_head, 3), num: true },
          { label: 'Cost', render: (l) => fmt.num(l.cost_per_head, 3), num: true }], lines.concat([total]))),
        h('div', null, sub('Ration composition'), I.bars(lines.map((l) => l.code), [
          { name: '% of DM', color: 'var(--s1)', values: lines.map((l) => l.pct_dm) },
          { name: '% as fed', color: 'var(--s3)', values: lines.map((l) => l.pct_as_fed) }], { height: 200, title: 'Ration composition', fmt: (x) => fmt.num(x, 1) + ' %' }))),
      sub('Nutrients in the diet (DM basis)'),
      table([{ label: 'Nutrient', render: (n) => `${n.code} — ${n.name}` }, { label: 'Unit', key: 'unit' }, { label: 'Value', render: (n) => h('b', null, fmt.num(n.value, 3)), num: true },
        { label: 'Minimum', render: (n) => fmt.num(n.min, 3), num: true }, { label: 'Maximum', render: (n) => fmt.num(n.max, 3), num: true },
        { label: 'Check', render: (n) => (n.min == null && n.max == null ? badge('No limit', 'idle') : n.ok ? badge('✓ Within limits', 'good') : badge('✗ Outside limits', 'bad')) }], nuts),
      h('p', { class: 'note', style: { marginTop: '12px' } }, `Verification: ${v.ok ? 'passed' : 'not passed'}. The solution was re-checked independently against all ${fmt.num(v.checked_rows)} constraint rows and ${fmt.num(v.checked_bounds)} ingredient bounds before it was stored (${fmt.num(s.iterations)} simplex iterations).`),
      s.horizon ? h('p', { class: 'muted' }, `Ingredient stock checked for ${fmt.num(s.horizon.head_count)} head × ${fmt.num(s.horizon.days)} days.`) : null,
      noteEl,
      after && w() ? h('div', { style: { marginTop: '10px' } }, btn('Prescribe this ration…', 'file', () => { if (before) before(); prescribeForm(run, meta, after); }, 'primary')) : null);
  }

  async function prescribeForm(run: Row, meta: NutMeta, after: () => void) {
    const gs = (await groups(true)).filter((g) => g.status === 'active');
    formModal({
      title: `Prescribe ration #${run.id}`, icon: 'file',
      intro: `${fmt.num(run.solution.as_fed_kg_per_head, 2)} kg as fed per head per day. The prescription starts as a draft; a nutrition specialist other than you must approve it. Each mixer batch must fit the mixer capacity.`,
      values: { target_type: 'group', start_date: I.today(), batches_per_day: 1, mixer_capacity_kg: meta.mixer_capacity_kg, target_code: gs.length ? gs[0].code : '' },
      fields: [
        { name: 'target_type', label: 'Target', type: 'select', required: true, options: [{ value: 'group', label: 'Production group' }, { value: 'animal', label: 'Single animal' }] },
        { name: 'target_code', label: 'Group code / animal registration ID', required: true, help: gs.length ? 'Groups: ' + gs.slice(0, 12).map((g) => g.code).join(', ') : undefined },
        { name: 'head_count', label: 'Head count (groups)', type: 'number', min: 1, step: 1, help: 'Empty = live animals in the group' },
        { name: 'batches_per_day', label: 'Batches per day', type: 'number', required: true, min: 1, max: 24, step: 1 },
        { name: 'mixer_capacity_kg', label: 'Mixer capacity (kg)', type: 'number', min: 1, step: 'any' },
        { name: 'start_date', label: 'Start date', type: 'date', required: true },
        { name: 'end_date', label: 'End date', type: 'date' }],
      submitLabel: 'Create draft',
      onSubmit: async (v) => { const r = await call('POST', N + '/prescriptions', Object.assign({ run_id: run.id }, v)); after(); return r; },
      success: (r) => `Prescription ${r.code} created: ${fmt.num(r.batch_kg_as_fed, 1)} kg per batch. Awaiting specialist review.`
    });
  }

  async function openRun(id: number, meta: NutMeta, after: () => void) {
    const r = await get(`${N}/formulations/${id}`);
    const ref: { close: () => void } = { close: () => undefined };
    ref.close = modal({ title: `Formulation #${r.id}`, icon: 'chart', wide: true, body: runView(r, meta, after, () => ref.close()) });
  }

  async function feedRuns(out: HTMLElement, ctx: TabCtx, meta: NutMeta) {
    const runs = await get<Row[]>(N + '/formulations');
    out.appendChild(panel('Formulation Runs', 'chart', table([
      { label: '#', key: 'id', num: true },
      { label: 'Name', render: (r) => h('b', null, r.name) },
      { label: 'Requirement', render: (r) => (r.requirement_id ? '#' + r.requirement_id : '–') },
      { label: 'Status', render: (r) => st(r.status) },
      { label: 'Cost / kg DM', render: (r) => fmt.num(r.cost_per_kg_dm, 3), num: true },
      { label: 'By', key: 'username' },
      { label: 'Run at', render: (r) => fmt.dt(r.created_at), nowrap: true },
      { label: '', render: (r) => h('span', { style: { display: 'flex', gap: '6px' } }, btn('Open', 'eye', () => { openRun(r.id, meta, ctx.changed).catch((e) => toast(errText(e), 'bad')); }, 'small'),
        r.status === 'optimal' && w() ? btn('Prescribe', 'file', async () => { try { prescribeForm(await get(`${N}/formulations/${r.id}`), meta, ctx.changed); } catch (e) { toast(errText(e), 'bad'); } }, 'small primary') : null) }],
    runs, { empty: 'No formulations yet. Use the Formulate tab.', onRow: (r) => { openRun(r.id, meta, ctx.changed).catch((e) => toast(errText(e), 'bad')); } })));
  }

  async function feedPrescriptions(out: HTMLElement, ctx: TabCtx, meta: NutMeta) {
    const status = h('select', null, [['', 'All'], ['draft', 'Draft (awaiting review)'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['superseded', 'Superseded']].map((o) => h('option', { value: o[0] }, o[1])));
    status.value = sessionStorage.getItem('mes.rxStatus') || '';
    const box = h('div');
    const open = async (id: number) => {
      const p = await get(`${N}/prescriptions/${id}`);
      const ref: { close: () => void } = { close: () => undefined };
      ref.close = modal({ title: `Prescription ${p.code}`, icon: 'file', wide: true, body: h('div', null,
        h('dl', { class: 'kv' },
          h('dt', null, 'Status'), h('dd', null, st(p.status)),
          h('dt', null, 'Target'), h('dd', null, `${p.target_type} ${p.target_code} · ${fmt.num(p.head_count)} head`),
          h('dt', null, 'Feeding'), h('dd', null, `DMI ${fmt.num(p.dmi_kg_per_head, 2)} kg/head · ${p.batches_per_day} batch(es)/day of ${fmt.num(p.batch_kg_as_fed, 1)} kg as fed (mixer ${fmt.num(p.mixer_capacity_kg)} kg)`),
          h('dt', null, 'Period'), h('dd', null, `${fmt.date(p.start_date)} – ${p.end_date ? fmt.date(p.end_date) : 'open'}`),
          h('dt', null, 'Prescribed'), h('dd', null, `${p.prescribed_by}, ${fmt.dt(p.created_at)}`),
          h('dt', null, 'Review'), h('dd', null, p.reviewed_by ? `${p.reviewed_by}, ${fmt.dt(p.reviewed_at)}${p.review_note ? ' — ' + p.review_note : ''}` : '–')),
        p.status === 'draft' && w() ? h('div', { style: { margin: '12px 0' } }, reviewBtns(`prescription ${p.code}`, `${N}/prescriptions/${p.id}/review`, 'nutrition', ctx.reload, () => ref.close())) : null,
        sub('Prescribed ration'), runView(p.run, meta)) });
    };
    const load = async () => {
      sessionStorage.setItem('mes.rxStatus', status.value);
      const rows = await get<Row[]>(N + '/prescriptions', { status: status.value });
      I.clear(box).appendChild(table([
        { label: 'Code', render: (p) => h('b', null, p.code), nowrap: true },
        { label: 'Ration', render: (p) => '#' + p.run_id },
        { label: 'Target', render: (p) => `${p.target_type} ${p.target_code}` },
        { label: 'Head', key: 'head_count', num: true },
        { label: 'DMI kg', render: (p) => fmt.num(p.dmi_kg_per_head, 2), num: true },
        { label: 'Batches / day', key: 'batches_per_day', num: true },
        { label: 'Batch kg', render: (p) => fmt.num(p.batch_kg_as_fed, 1), num: true },
        { label: 'Period', render: (p) => `${fmt.date(p.start_date)} – ${p.end_date ? fmt.date(p.end_date) : 'open'}`, nowrap: true },
        { label: 'Status', render: (p) => st(p.status) },
        { label: 'Prescribed by', key: 'prescribed_by' },
        { label: 'Reviewed', render: (p) => (p.reviewed_by ? `${p.reviewed_by}${p.review_note ? ': ' + p.review_note : ''}` : '–') },
        { label: '', render: (p) => (p.status === 'draft' && w() ? reviewBtns(`prescription ${p.code}`, `${N}/prescriptions/${p.id}/review`, 'nutrition', ctx.reload) : null) }], rows,
      { empty: 'No prescriptions. Prescribe an optimal ration from the Formulation runs tab.', onRow: (p) => { open(p.id).catch((e) => toast(errText(e), 'bad')); } }));
    };
    status.addEventListener('change', () => { load().catch((e) => toast(errText(e), 'bad')); });
    out.appendChild(panel('Feeding Prescriptions', 'file', h('div', null,
      h('div', { class: 'filters' }, fld('Status', status),
        h('span', { class: 'muted', style: { fontSize: '12.5px' } }, `Approval needs the nutrition specialty and a reviewer other than the prescriber. Approving replaces the previous approved prescription of the same target. ${hasSpec('nutrition') ? 'You hold the nutrition specialty.' : 'Your account does not hold the nutrition specialty.'}`)), box)));
    await load();
  }

  // ================================================================== Breeding & Pairing
  const G = '/mes/genetics';
  interface GenMeta { traits: Row[]; defect_status: string[]; min_validation_records: number }
  const traitOf = (meta: GenMeta, code: string): Row => meta.traits.find((t) => t.code === code) || { code, name: code, unit: '', higher_is_better: true };
  const signed = (v: unknown, d: number) => (v == null ? '–' : (Number(v) > 0 ? '+' : '') + fmt.num(v, d));
  const regList = (x: IIMS.FieldValue): string[] => (x ? String(x).split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : []);

  async function breeding(el: HTMLElement) {
    const meta = await get<GenMeta>(G + '/meta');
    el.appendChild(I.pageHead('heart', 'Breeding & Pairing', 'Pedigree-BLUP genetic evaluation, selection indices and optimised mating plans approved by a breeding specialist'));
    const kp = h('div', { class: 'kpis' });
    const loadKpis = async () => {
      const [s, plans] = await Promise.all([get(G + '/summary'), get<Row[]>(G + '/mating')]);
      const drafts = plans.filter((p) => p.status === 'draft').length;
      I.clear(kp);
      [kpi('Phenotype Records', fmt.num(s.phenotypes), 'scale', 'blue'),
        kpi('Evaluated Traits', fmt.num((s.current as Row[]).length), 'dna', 'purple', `${fmt.num(s.evaluations)} runs in total`),
        kpi('Selection Indices', fmt.num(s.indices), 'chart', 'teal', 'Active'),
        kpi('Defect Carriers / Affected', fmt.num(s.carriers), 'alert', s.carriers ? 'amber' : 'green'),
        kpi('Semen Doses in Stock', fmt.num(s.semen_doses), 'box', 'pink'),
        kpi('Mating Plans to Review', fmt.num(drafts), 'heart', drafts ? 'amber' : 'green', `${fmt.num(plans.length)} plans`)].forEach((k) => kp.appendChild(k));
    };
    await loadKpis();
    el.appendChild(kp);
    el.appendChild(tabbed('breeding', [
      { id: 'evaluation', label: 'Genetic evaluation', render: (o, c) => genEvaluation(o, c, meta) },
      { id: 'ebv', label: 'Breeding values', render: (o) => genValues(o, meta) },
      { id: 'phenotypes', label: 'Phenotypes', render: (o, c) => genPhenotypes(o, c, meta) },
      { id: 'indices', label: 'Selection indices', render: (o, c) => genIndices(o, c, meta) },
      { id: 'defects', label: 'Defects & semen', render: (o, c) => genDefectsSemen(o, c, meta) },
      { id: 'mating', label: 'Mating plans', render: (o, c) => genMating(o, c, meta) },
      { id: 'pair', label: 'Pair check', render: (o) => pairCheck(o) },
      { id: 'matings', label: 'Matings', render: (o, c) => reproMatings(o, c) },
      { id: 'births', label: 'Births & weaning', render: (o, c) => reproBirths(o, c) },
      { id: 'utilization', label: 'Reproduction stats', render: (o) => reproUtilization(o) }], () => { loadKpis().catch(() => undefined); }));
  }

  async function pairCheck(out: HTMLElement) {
    const a = h('input', { type: 'text', placeholder: 'Sire registration ID' }); const b = h('input', { type: 'text', placeholder: 'Dam registration ID' });
    const res = h('div');
    const check = async () => {
      I.clear(res);
      try {
        const [x, y] = await Promise.all([resolveReg(a.value.trim()), resolveReg(b.value.trim())]);
        const k = await get('/mes/kinship', { a: x, b: y });
        res.appendChild(h('div', { class: 'grid g2' },
          h('div', null, h('div', { style: { fontSize: '28px', fontWeight: 700 } }, fmt.pct(k.kinship, 3)), h('div', { class: 'muted' }, 'Kinship (coancestry) between the pair')),
          h('div', null, h('div', { style: { fontSize: '28px', fontWeight: 700 } }, k.offspring_inbreeding != null ? fmt.pct(k.offspring_inbreeding, 3) : '–'),
            h('div', { class: 'muted' }, 'Expected inbreeding of offspring'),
            k.offspring_inbreeding >= 0.0625 ? h('div', { style: { marginTop: '6px' } }, badge('⚠ At or above 6.25% (first-cousin level)', 'warn')) : k.offspring_inbreeding != null ? h('div', { style: { marginTop: '6px' } }, badge('✓ Below 6.25%', 'good')) : badge('Same sex: not a mating pair', 'idle'))));
        if (k.common_ancestors.length) res.appendChild(h('p', { class: 'muted' }, `Common ancestors: ${k.common_ancestors.length} (closest at ${k.common_ancestors[0].depthA} / ${k.common_ancestors[0].depthB} generations).`));
      } catch (e) { const err = e as IIMS.ApiError; res.appendChild(h('p', { class: 'err' }, err.status === 404 ? 'Animal not found. Use full registration IDs.' : err.message)); }
    };
    out.appendChild(h('div', { class: 'grid g2' },
      panel('Pair Check', 'dna', h('div', null, h('div', { class: 'filters' }, h('div', { class: 'field' }, h('label', null, 'Sire'), a), h('div', { class: 'field' }, h('label', null, 'Dam'), b), btn('Check pair', 'check', check, 'primary')), res)),
      panel('How mating plans use this', 'heart', h('p', { class: 'muted', style: { margin: 0 } }, 'Mating plans apply the same kinship calculation to every dam × sire pair: pairs whose offspring inbreeding exceeds the plan limit, or whose parents share an untested recessive defect, are never proposed. Use “Mating plans” to optimise a whole season.'))));
  }

  function validationCell(v: Row | null, meta: GenMeta): IIMS.Child {
    if (!v) return h('span', { class: 'muted' }, `Not run (needs ≥ ${meta.min_validation_records} records)`);
    const warns: string[] = v.warnings || [];
    return h('div', null,
      h('div', { class: 'nowrap' }, `slope ${fmt.num(v.slope_whole_on_partial, 3)} · corr ${fmt.num(v.corr_partial_whole, 3)} `, warns.length ? badge(`⚠ ${warns.length} warning${warns.length > 1 ? 's' : ''}`, 'warn') : badge('✓ OK', 'good')),
      warns.map((x) => h('div', { class: 'muted', style: { fontSize: '12px' } }, x)));
  }

  async function genEvaluation(out: HTMLElement, ctx: TabCtx, meta: GenMeta) {
    const [s, hist] = await Promise.all([get(G + '/summary'), get<Row[]>(G + '/evaluations')]);
    const cur: Row[] = s.current;
    const counts: Row[] = s.phenotype_counts;
    const tools = w() ? [btn('Run evaluation', 'play', () => runEvalForm(meta, ctx), 'small primary'), btn('Derive ADG from weighings', 'scale', () => deriveAdgForm(ctx), 'small')] : null;
    out.appendChild(panel('Current Evaluations (one per trait)', 'dna', table([
      { label: 'Trait', render: (e) => h('b', null, traitOf(meta, e.trait).name) },
      { label: 'h²', render: (e) => fmt.num(e.heritability, 2), num: true },
      { label: 'Records', render: (e) => fmt.num(e.n_records), num: true },
      { label: 'Animals', render: (e) => fmt.num(e.n_animals), num: true },
      { label: 'Reliability method', render: (e) => badge(e.reliability_method, e.reliability_method === 'exact' ? 'good' : 'info') },
      { label: 'Mean reliability', render: (e) => meterCell(e.summary && e.summary.mean_reliability) },
      { label: 'Validation (LR)', render: (e) => validationCell(e.validation, meta) },
      { label: 'Run', render: (e) => fmt.dt(e.created_at), nowrap: true },
      { label: '', render: (e) => btn('Details', 'eye', () => { evalDetail(e.id, meta).catch((x) => toast(errText(x), 'bad')); }, 'small') }], cur,
    { empty: 'No evaluation yet. Record phenotypes (or derive ADG from weighings), then “Run evaluation”.' }), tools));
    out.appendChild(h('div', { class: 'grid g-12 mt' },
      panel('Phenotype Records per Trait', 'scale', table([{ label: 'Trait', render: (r) => traitOf(meta, r.trait).name }, { label: 'Records', render: (r) => fmt.num(r.n), num: true },
        { label: 'Evaluated', render: (r) => (cur.some((e) => e.trait === r.trait) ? badge('Yes', 'good') : badge('No', 'idle')) }], counts, { empty: 'No phenotypes recorded' })),
      panel('Evaluation History', 'clock', table([
        { label: '#', key: 'id', num: true }, { label: 'Trait', render: (e) => traitOf(meta, e.trait).name }, { label: 'Status', render: (e) => st(e.status) },
        { label: 'h²', render: (e) => fmt.num(e.heritability, 2), num: true }, { label: 'Records', key: 'n_records', num: true },
        { label: 'Data', render: (e) => (e.summary && e.summary.same_data_as_previous ? badge('Same data as previous', 'idle') : h('span', { class: 'mono', title: e.dataset_sha256 }, String(e.dataset_sha256 || '').slice(0, 10))) },
        { label: 'By', key: 'username' }, { label: 'Run', render: (e) => fmt.dt(e.created_at), nowrap: true }], hist,
      { empty: 'No runs yet', onRow: (e) => { evalDetail(e.id, meta).catch((x) => toast(errText(x), 'bad')); } }))));
  }

  async function evalDetail(id: number, meta: GenMeta) {
    const e = await get(`${G}/evaluations/${id}`);
    const t = traitOf(meta, e.trait); const sm: Row = e.summary || {}; const v: Row | null = e.validation;
    const groupsRows: Row[] = sm.groups || [];
    modal({ title: `Evaluation #${e.id} — ${t.name}`, icon: 'dna', wide: true, body: h('div', null,
      h('div', { class: 'grid g2' },
        h('dl', { class: 'kv' },
          h('dt', null, 'Status'), h('dd', null, st(e.status)),
          h('dt', null, 'Model'), h('dd', null, e.model),
          h('dt', null, 'Heritability h²'), h('dd', null, fmt.num(e.heritability, 3)),
          h('dt', null, 'Phenotypic variance'), h('dd', null, fmt.num(e.phenotypic_variance, 4)),
          h('dt', null, 'Records / animals / groups'), h('dd', null, `${e.n_records} / ${e.n_animals} / ${e.n_groups}`),
          h('dt', null, 'Reliability'), h('dd', null, `${e.reliability_method}, mean ${fmt.pct(sm.mean_reliability, 1)}`),
          h('dt', null, 'Data set SHA-256'), h('dd', { class: 'mono' }, e.dataset_sha256),
          h('dt', null, 'Run'), h('dd', null, `${fmt.dt(e.created_at)} by ${e.username}`)),
        h('dl', { class: 'kv' },
          h('dt', null, `EBV mean ± SD (${t.unit})`), h('dd', null, `${fmt.num(sm.mean_ebv, 3)} ± ${fmt.num(sm.sd_ebv, 3)}`),
          h('dt', null, 'EBV range'), h('dd', null, `${fmt.num(sm.min_ebv, 3)} – ${fmt.num(sm.max_ebv, 3)}`),
          h('dt', null, 'Direction'), h('dd', null, t.higher_is_better ? 'Higher is better' : 'Lower is better'),
          h('dt', null, 'Same data as previous'), h('dd', null, sm.same_data_as_previous ? 'Yes' : 'No'),
          h('dt', null, 'Records without animal'), h('dd', null, fmt.num(sm.records_without_animal)),
          h('dt', null, 'Validation'), h('dd', null, v ? `${v.method}: ${v.n_training} training / ${v.n_validation} validation animals` : 'Not run'),
          v ? [h('dt', null, 'Slope / corr'), h('dd', null, `${fmt.num(v.slope_whole_on_partial, 3)} / ${fmt.num(v.corr_partial_whole, 3)} (ideal 1 / 1)`),
            h('dt', null, 'Predictive ability'), h('dd', null, `${fmt.num(v.predictive_ability, 3)}; accuracy ≈ ${fmt.num(v.accuracy_estimate, 3)}`)] : null)),
      v && (v.warnings || []).length ? h('div', { class: 'note warn', style: { marginTop: '10px' } }, (v.warnings as string[]).map((x) => h('div', null, '⚠ ' + x))) : null,
      sub(`Top 20 animals (${t.higher_is_better ? 'highest' : 'lowest'} EBV)`),
      table([{ label: 'Animal', key: 'reg_id' }, { label: 'Sex', render: (r) => fmt.sex(r.sex) }, { label: 'Group', key: 'group_code' }, { label: 'Status', render: (r) => statusBadge(r.status) },
        { label: `EBV (${t.unit})`, render: (r) => signed(r.ebv, 3), num: true }, { label: 'Reliability', render: (r) => meterCell(r.reliability) },
        { label: 'Records', key: 'n_records', num: true }, { label: 'Progeny', key: 'n_progeny', num: true }], e.top as Row[]),
      groupsRows.length ? [sub('Contemporary group effects'), table([{ label: 'Group', key: 'group' }, { label: 'Animals', key: 'n', num: true }, { label: `Effect (${t.unit})`, render: (g) => fmt.num(g.mean, 3), num: true }], groupsRows)] : null) });
  }

  function runEvalForm(meta: GenMeta, ctx: TabCtx) {
    formModal({
      title: 'Run genetic evaluation', icon: 'dna',
      intro: 'Pedigree BLUP animal model (contemporary group + animal). The new run becomes the trait’s current evaluation; the previous one is archived. Forward validation masks the youngest 20 % of recorded animals.',
      values: { trait: meta.traits[0].code, validate: true },
      fields: [
        { name: 'trait', label: 'Trait', type: 'select', required: true, full: true, options: meta.traits.map((t) => ({ value: t.code, label: `${t.name} (${t.unit}) — default h² ${t.h2}` })) },
        { name: 'heritability', label: 'Heritability h² (optional)', type: 'number', min: 0.01, max: 0.99, step: 'any', help: 'Empty = the trait default' },
        { name: 'validate', label: `Forward validation (≥ ${meta.min_validation_records} records)`, type: 'checkbox' }],
      submitLabel: 'Run evaluation',
      onSubmit: async (v) => { const r = await call('POST', G + '/evaluations', { trait: v.trait, heritability: v.heritability, validate: !!v.validate }); ctx.reload(); return r; },
      success: (r) => `Evaluated ${r.n_animals} animals from ${r.n_records} records (${r.reliability_method} reliabilities)`
    });
  }

  function deriveAdgForm(ctx: TabCtx) {
    formModal({
      title: 'Derive ADG from weighings', icon: 'scale',
      intro: 'ADG is the least-squares slope of weight on days per animal. Earlier weight-derived ADG records are replaced; manual ADG records are kept.',
      values: { min_days: 28 },
      fields: [{ name: 'from', label: 'Weighings from', type: 'date' }, { name: 'to', label: 'Weighings to', type: 'date' },
        { name: 'min_days', label: 'Minimum span (days)', type: 'number', min: 1, max: 3650, step: 1 }],
      submitLabel: 'Derive',
      onSubmit: async (v) => {
        const r = await call('POST', G + '/phenotypes/derive-adg', v);
        ctx.reload();
        const skipped: Row[] = r.skipped || [];
        if (skipped.length) modal({ title: `ADG derived for ${r.derived} animal(s); ${skipped.length} skipped`, icon: 'scale', body: table([{ label: 'Animal', key: 'reg_id' }, { label: 'Reason', key: 'reason' }], skipped) });
        return r;
      },
      success: (r) => `ADG derived for ${r.derived} animal(s)`
    });
  }

  async function genValues(out: HTMLElement, meta: GenMeta) {
    const q: Row = { trait: sessionStorage.getItem('mes.ebvTrait') || meta.traits[0].code, sex: '', live: '1', search: '', page: 1, pageSize: 15 };
    if (!meta.traits.some((t) => t.code === q.trait)) q.trait = meta.traits[0].code;
    const trait = h('select', null, meta.traits.map((t) => h('option', { value: t.code }, `${t.name} (${t.unit})`)));
    trait.value = q.trait;
    const sex = h('select', null, [['', 'All'], ['M', 'Male'], ['F', 'Female']].map((o) => h('option', { value: o[0] }, o[1])));
    const live = h('input', { type: 'checkbox', checked: true });
    const search = h('input', { type: 'search', placeholder: 'Registration ID contains…' });
    const info = h('div'); const box = h('div');
    const load = async () => {
      sessionStorage.setItem('mes.ebvTrait', String(q.trait));
      const r = await get(G + '/breeding-values', q);
      const t = traitOf(meta, q.trait);
      I.clear(info); I.clear(box);
      if (!r.evaluation) { box.appendChild(h('div', { class: 'empty' }, `No current evaluation for ${t.name}. Run one in the Genetic evaluation tab.`)); return; }
      const e: Row = r.evaluation;
      info.appendChild(h('p', { class: 'muted', style: { marginTop: 0 } }, `Evaluation #${e.id} · h² ${fmt.num(e.heritability, 2)} · ${e.n_records} records · ${e.n_animals} animals in the model · ${e.reliability_method} reliabilities · run ${fmt.dt(e.created_at)}. Sorted best first (${t.higher_is_better ? 'higher' : 'lower'} is better).`));
      const off = (r.page - 1) * r.pageSize;
      box.appendChild(table([
        { label: 'Rank', render: (_x, i) => off + i + 1, num: true },
        { label: 'Animal', render: (x) => h('a', { href: `#/registration/${x.animal_id}` }, x.reg_id), nowrap: true },
        { label: 'Sex', render: (x) => fmt.sex(x.sex), nowrap: true },
        { label: 'Group', key: 'group_code' },
        { label: 'Birth', render: (x) => fmt.date(x.birth_date), nowrap: true },
        { label: 'Status', render: (x) => statusBadge(x.status) },
        { label: `EBV (${t.unit})`, render: (x) => h('b', null, signed(x.ebv, 3)), num: true },
        { label: 'Reliability', render: (x) => meterCell(x.reliability) },
        { label: 'Own records', key: 'n_records', num: true },
        { label: 'Progeny', key: 'n_progeny', num: true }], r.rows as Row[], { empty: 'No animals match the filters' }));
      box.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load().catch((x) => toast(errText(x), 'bad')); }));
    };
    const apply = () => { q.trait = trait.value; q.sex = sex.value; q.live = live.checked ? '1' : ''; q.search = search.value.trim(); q.page = 1; load().catch((x) => toast(errText(x), 'bad')); };
    [trait, sex, live].forEach((x) => x.addEventListener('change', apply));
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    out.appendChild(panel('Estimated Breeding Values', 'chart', h('div', null,
      h('div', { class: 'filters' }, fld('Trait', trait), fld('Sex', sex), fld('Search', search), h('label', { class: 'check' }, live, 'Live animals only'), btn('Search', 'search', apply, 'primary')), info, box)));
    await load();
  }

  async function genPhenotypes(out: HTMLElement, ctx: TabCtx, meta: GenMeta) {
    const q: Row = { trait: '', animal: '', page: 1, pageSize: 15 };
    const trait = h('select', null, h('option', { value: '' }, 'All traits'), meta.traits.map((t) => h('option', { value: t.code }, t.name)));
    const animal = h('input', { type: 'search', placeholder: 'Registration ID (exact)' });
    const box = h('div');
    const load = async () => {
      I.clear(box);
      let r: Row;
      try { r = await get(G + '/phenotypes', q); } catch (e) { box.appendChild(h('p', { class: 'err' }, errText(e))); return; }
      box.appendChild(table([
        { label: 'Measured', render: (p) => fmt.date(p.measured_at), nowrap: true },
        { label: 'Animal', render: (p) => h('a', { href: `#/registration/${p.animal_id}` }, p.reg_id), nowrap: true },
        { label: 'Sex', render: (p) => fmt.sex(p.sex), nowrap: true },
        { label: 'Trait', render: (p) => traitOf(meta, p.trait).name },
        { label: 'Value', render: (p) => `${fmt.num(p.value, 3)} ${traitOf(meta, p.trait).unit}`, num: true },
        { label: 'Contemporary group', key: 'contemporary_group' },
        { label: 'Source', render: (p) => badge(p.source === 'weights' ? 'From weighings' : 'Manual', p.source === 'weights' ? 'info' : 'idle') },
        { label: 'Note', key: 'note' }, { label: 'By', key: 'username' },
        { label: '', render: (p) => (w() ? btn('', 'trash', async () => {
          if (!(await I.confirm('Delete phenotype', `Delete ${traitOf(meta, p.trait).name} = ${p.value} for ${p.reg_id}? The deletion is audited.`, 'Delete', true))) return;
          try { await call('DELETE', `${G}/phenotypes/${p.id}`); toast('Deleted', 'good'); ctx.changed(); await load(); } catch (_) { /* shown */ }
        }, 'small', { title: 'Delete', 'aria-label': 'Delete' }) : null) }], r.rows as Row[], { empty: 'No phenotype records' }));
      box.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
    };
    const apply = () => { q.trait = trait.value; q.animal = animal.value.trim(); q.page = 1; load(); };
    trait.addEventListener('change', apply);
    animal.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    const add = () => formModal({
      title: 'Record phenotype', icon: 'scale', values: { trait: meta.traits[0].code, measured_at: I.today() },
      fields: [
        { name: 'animal', label: 'Animal registration ID', required: true },
        { name: 'trait', label: 'Trait', type: 'select', required: true, options: meta.traits.map((t) => ({ value: t.code, label: `${t.name} (${t.unit}, ${t.min}–${t.max})` })) },
        { name: 'value', label: 'Value', type: 'number', required: true, step: 'any' },
        { name: 'measured_at', label: 'Measured on', type: 'date', required: true },
        { name: 'contemporary_group', label: 'Contemporary group (optional)', help: 'Default: production group | year' },
        { name: 'note', label: 'Note' }],
      submitLabel: 'Record',
      onSubmit: async (v) => { const r = await call('POST', G + '/phenotypes', v); ctx.changed(); await load(); return r; },
      success: 'Phenotype recorded'
    });
    out.appendChild(panel('Performance Records (Phenotypes)', 'scale', h('div', null,
      h('div', { class: 'filters' }, fld('Trait', trait), fld('Animal', animal), btn('Search', 'search', apply, 'primary')), box),
    w() ? [btn('Record phenotype', 'plus', add, 'small primary'), btn('Derive ADG', 'scale', () => deriveAdgForm(ctx), 'small')] : null));
    await load();
  }

  async function genIndices(out: HTMLElement, ctx: TabCtx, meta: GenMeta) {
    const ixs = await get<Row[]>(G + '/indices');
    const rank = h('div');
    const weightsText = (ix: Row) => Object.keys(ix.weights).map((k) => `${traitOf(meta, k).name} × ${fmt.num(ix.weights[k], 3)}`).join(' + ');
    const showRanking = async (ix: Row) => {
      const sex = h('select', null, [['', 'All'], ['M', 'Male'], ['F', 'Female']].map((o) => h('option', { value: o[0] }, o[1])));
      const live = h('input', { type: 'checkbox', checked: true });
      const box = h('div');
      const load = async () => {
        const r = await get(`${G}/indices/${ix.id}/ranking`, { sex: sex.value, live: live.checked ? '1' : '0', limit: 200 });
        const traits = Object.keys(ix.weights);
        I.clear(box).appendChild(table(([
          { label: 'Rank', key: 'rank', num: true },
          { label: 'Animal', render: (x) => h('a', { href: `#/registration/${x.id}` }, x.reg_id), nowrap: true },
          { label: 'Sex', render: (x) => fmt.sex(x.sex), nowrap: true },
          { label: 'Group', key: 'group_code' },
          { label: 'Index', render: (x) => h('b', null, signed(x.index, 3)), num: true },
          { label: 'Reliability', render: (x) => meterCell(x.reliability) }] as Column[]).concat(
          traits.map((k): Column => ({ label: `EBV ${traitOf(meta, k).name}`, render: (x) => signed(x.components[k], 3), num: true })),
          [{ label: 'Missing EBVs', render: (x) => ((x.missing as string[]).length ? badge((x.missing as string[]).join(', '), 'warn') : '–') }]), r.rows as Row[], { empty: 'No animal has a current EBV for the index traits' }));
        box.appendChild(h('p', { class: 'muted' }, `${r.total} animal(s) ranked; showing up to 200. A missing EBV counts as the base (0).`));
      };
      sex.addEventListener('change', load); live.addEventListener('change', load);
      I.clear(rank).appendChild(panel(`Ranking — ${ix.code} ${ix.name}`, 'chart', h('div', null,
        h('p', { class: 'muted', style: { marginTop: 0 } }, `I = ${weightsText(ix)} (${ix.species})`),
        h('div', { class: 'filters' }, fld('Sex', sex), h('label', { class: 'check' }, live, 'Live animals only')), box),
      [btn('Close', 'x', () => I.clear(rank), 'small')]));
      await load();
    };
    out.appendChild(panel('Selection Indices', 'chart', table([
      { label: 'Code', render: (ix) => h('b', null, ix.code), nowrap: true },
      { label: 'Name', key: 'name' }, { label: 'Species', key: 'species' },
      { label: 'Index = Σ weight × EBV', render: weightsText },
      { label: 'Objective', key: 'objective' }, { label: 'Status', render: (ix) => st(ix.status) },
      { label: '', render: (ix) => h('span', { style: { display: 'flex', gap: '6px' } }, btn('Ranking', 'chart', () => { showRanking(ix).catch((e) => toast(errText(e), 'bad')); }, 'small primary'),
        w() ? btn('Edit', 'edit', () => indexForm(meta, ix, ctx), 'small') : null) }], ixs,
    { empty: 'No selection indices yet' }), w() ? [btn('New index', 'plus', () => indexForm(meta, null, ctx), 'small primary')] : null));
    out.appendChild(h('div', { class: 'mt' }, rank));
  }

  function indexForm(meta: GenMeta, ix: Row | null, ctx: TabCtx) {
    const vals: Row = ix ? Object.assign({}, ix) : { species: 'Cattle', status: 'active' };
    if (ix) Object.keys(ix.weights).forEach((k) => { vals['w_' + k] = ix.weights[k]; });
    formModal({
      title: ix ? `Edit index ${ix.code}` : 'New selection index', icon: 'chart', wide: true, values: vals,
      intro: 'Index value I = Σ weight × EBV over the current evaluations. Use negative weights for traits where lower is better (e.g. birth weight).',
      fields: ([
        { name: 'code', label: 'Code', required: true, placeholder: 'e.g. TERMINAL' }, { name: 'name', label: 'Name', required: true },
        { name: 'species', label: 'Species', type: 'select', required: true, options: SPECIES },
        { name: 'status', label: 'Status', type: 'select', options: ['active', 'inactive'] },
        { name: 'objective', label: 'Breeding objective', type: 'textarea', full: true },
        { type: 'section', label: 'Economic weight per unit of EBV (empty or 0 = not in the index)' }] as IIMS.Field[]).concat(
        meta.traits.map((t): IIMS.Field => ({ name: 'w_' + t.code, label: `${t.name} (per ${t.unit}${t.higher_is_better ? '' : ', lower is better'})`, type: 'number', step: 'any' }))),
      onSubmit: async (v) => {
        const body: Row = { weights: {} };
        Object.keys(v).forEach((k) => { if (k.indexOf('w_') === 0) { if (v[k] != null) body.weights[k.slice(2)] = v[k]; } else body[k] = v[k]; });
        const r = ix ? await call('PUT', `${G}/indices/${ix.id}`, body) : await call('POST', G + '/indices', body);
        ctx.reload(); return r;
      },
      success: (r) => `Index ${r.code} saved`
    });
  }

  async function genDefectsSemen(out: HTMLElement, ctx: TabCtx, meta: GenMeta) {
    const [defects, semen] = await Promise.all([get<Row[]>(G + '/defects'), get<Row[]>(G + '/semen')]);
    const addDefect = () => formModal({
      title: 'Record genetic defect test', icon: 'alert', values: { status: 'carrier', tested_at: I.today() },
      intro: 'One status per animal and defect (re-entering updates it). Mating plans never pair two animals that may both carry the same recessive defect unless one is tested clear.',
      fields: [{ name: 'animal', label: 'Animal registration ID', required: true }, { name: 'defect', label: 'Defect code', required: true, placeholder: 'e.g. AM, NH, CA' },
        { name: 'status', label: 'Status', type: 'select', required: true, options: meta.defect_status }, { name: 'tested_at', label: 'Tested on', type: 'date' }],
      onSubmit: async (v) => { const r = await call('POST', G + '/defects', v); ctx.reload(); return r; },
      success: (r) => `${r.reg_id}: ${r.defect} ${r.status}`
    });
    const addSemen = () => formModal({
      title: 'Frozen semen stock', icon: 'box', values: { collected_at: I.today() },
      intro: 'One record per sire and batch (re-entering a batch updates its doses). Semen makes a sire usable in mating plans even after it left the herd.',
      fields: [{ name: 'sire', label: 'Sire registration ID', required: true }, { name: 'batch', label: 'Batch', required: true },
        { name: 'doses', label: 'Doses in stock', type: 'number', required: true, min: 0, step: 1 }, { name: 'cost_per_dose', label: 'Cost per dose', type: 'number', min: 0, step: 'any' },
        { name: 'storage', label: 'Storage (tank / canister)' }, { name: 'collected_at', label: 'Collected on', type: 'date' }],
      onSubmit: async (v) => { const r = await call('POST', G + '/semen', v); ctx.reload(); return r; },
      success: (r) => `${r.reg_id} batch ${r.batch}: ${r.doses} doses`
    });
    out.appendChild(h('div', { class: 'grid g2' },
      panel('Genetic Defects', 'alert', table([
        { label: 'Defect', render: (d) => h('b', null, d.defect) },
        { label: 'Animal', render: (d) => h('a', { href: `#/registration/${d.animal_id}` }, d.reg_id), nowrap: true },
        { label: 'Sex', render: (d) => fmt.sex(d.sex), nowrap: true },
        { label: 'Result', render: (d) => st(d.status) },
        { label: 'Tested', render: (d) => fmt.date(d.tested_at), nowrap: true },
        { label: 'Animal status', render: (d) => statusBadge(d.animal_status) }, { label: 'By', key: 'username' }], defects,
      { empty: 'No defect tests recorded' }), w() ? [btn('Record test', 'plus', addDefect, 'small primary')] : null),
      panel('Frozen Semen Stock', 'box', table([
        { label: 'Sire', render: (m) => h('a', { href: `#/registration/${m.sire_id}` }, m.reg_id), nowrap: true },
        { label: 'Species', key: 'species' }, { label: 'Batch', key: 'batch' },
        { label: 'Doses', render: (m) => h('b', null, fmt.num(m.doses)), num: true },
        { label: 'Cost / dose', render: (m) => fmt.num(m.cost_per_dose, 2), num: true },
        { label: 'Storage', key: 'storage' }, { label: 'Collected', render: (m) => fmt.date(m.collected_at), nowrap: true },
        { label: 'Sire status', render: (m) => statusBadge(m.sire_status) }], semen,
      { empty: 'No semen in stock' }), w() ? [btn('Add / update batch', 'plus', addSemen, 'small primary')] : null)));
  }

  async function genMating(out: HTMLElement, ctx: TabCtx, meta: GenMeta) {
    const plans = await get<Row[]>(G + '/mating');
    const open = async (id: number) => matingDetail(await get(`${G}/mating/${id}`), ctx);
    out.appendChild(panel('Mating Plans', 'heart', h('div', null,
      h('p', { class: 'muted', style: { marginTop: 0, fontSize: '12.5px' } }, `Plans are optimised exactly (min-cost flow) under hard constraints and re-checked before they are stored. A plan is usable only after a breeding specialist other than the planner approves it; approval re-checks the herd and semen stock. ${hasSpec('breeding') ? 'You hold the breeding specialty.' : 'Your account does not hold the breeding specialty.'}`),
      table([
        { label: 'Code', render: (p) => h('b', null, p.code), nowrap: true },
        { label: 'Name', key: 'name' },
        { label: 'Status', render: (p) => st(p.status) },
        { label: 'Dams served', render: (p) => (p.stats ? `${p.stats.assigned} / ${p.stats.dams}` : '–'), num: true },
        { label: 'Sires', render: (p) => (p.stats ? p.stats.sires : '–'), num: true },
        { label: 'Mean F', render: (p) => (p.stats ? fmt.pct(p.stats.mean_offspring_f, 2) : '–'), num: true },
        { label: 'Max F', render: (p) => (p.stats ? fmt.pct(p.stats.max_offspring_f, 2) : '–'), num: true },
        { label: 'Mean score', render: (p) => (p.stats ? fmt.num(p.stats.mean_score, 1) : '–'), num: true },
        { label: 'Semen cost', render: (p) => (p.stats ? fmt.num(p.stats.total_semen_cost, 2) : '–'), num: true },
        { label: 'Planned', render: (p) => `${p.planned_by}, ${fmt.date(p.created_at)}`, nowrap: true },
        { label: 'Reviewed', render: (p) => (p.reviewed_by ? `${p.reviewed_by}, ${fmt.date(p.reviewed_at)}` : '–'), nowrap: true },
        { label: '', render: (p) => (p.status === 'draft' && w() ? reviewBtns(`mating plan ${p.code}`, `${G}/mating/${p.id}/review`, 'breeding', ctx.reload) : null) }], plans,
      { empty: 'No mating plans yet', onRow: (p) => { open(p.id).catch((e) => toast(errText(e), 'bad')); } })),
    w() ? [btn('New mating plan', 'plus', () => { matingForm(meta, ctx).catch((e) => toast(errText(e), 'bad')); }, 'small primary')] : null));
  }

  async function matingForm(meta: GenMeta, ctx: TabCtx) {
    const [gs, ixs] = await Promise.all([groups(true), get<Row[]>(G + '/indices')]);
    formModal({
      title: 'New mating plan', icon: 'heart', wide: true,
      intro: 'Hard constraints are never relaxed: same species, eligible dams and sires, offspring inbreeding limit, shared recessive defects, sire capacity and semen doses. Leave dams and sires empty to use every eligible animal of the species.',
      values: { species: 'Cattle', max_offspring_f: 0.0625, sire_capacity: 25, w_genetic: 0.6, w_inbreeding: 0.3, w_cost: 0.1 },
      fields: [
        { name: 'name', label: 'Plan name', placeholder: 'e.g. Spring AI season' },
        { name: 'species', label: 'Species', type: 'select', required: true, options: SPECIES },
        { type: 'section', label: 'Animals' },
        { name: 'dam_group', label: 'Dam group', type: 'select', placeholder: '— all Seed Female groups —', options: gs.filter((g) => g.group_type === 'Seed Female' && g.status === 'active').map((g) => ({ value: g.code, label: `${g.name} (${g.code}, ${g.animals} head)` })) },
        { name: 'dams', label: 'Or a dam list (registration IDs)', type: 'textarea', help: 'One per line or comma-separated; overrides the group' },
        { name: 'sires', label: 'Sire list (optional)', type: 'textarea', full: true, help: 'Empty = all Seed Male sires plus sires with semen in stock' },
        { type: 'section', label: 'Merit and limits' },
        { name: 'index_id', label: 'Selection index', type: 'select', placeholder: '— none —', options: ixs.filter((i) => i.status === 'active').map((i) => ({ value: i.id, label: `${i.code} — ${i.name} (${i.species})` })) },
        { name: 'trait', label: 'Or a single trait EBV', type: 'select', placeholder: '— none —', options: meta.traits.map((t) => ({ value: t.code, label: t.name })), help: 'Used only when no index is chosen' },
        { name: 'max_offspring_f', label: 'Maximum offspring inbreeding F', type: 'number', min: 0, max: 0.5, step: 'any', help: '0.0625 = first-cousin level' },
        { name: 'sire_capacity', label: 'Sire capacity (dams per sire)', type: 'number', min: 1, max: 10000, step: 1, help: 'Semen sires are also limited by doses in stock' },
        { type: 'section', label: 'Score weights (normalised to sum to 1)' },
        { name: 'w_genetic', label: 'Genetic merit', type: 'number', min: 0, step: 'any' },
        { name: 'w_inbreeding', label: 'Low inbreeding', type: 'number', min: 0, step: 'any' },
        { name: 'w_cost', label: 'Low semen cost', type: 'number', min: 0, step: 'any' }],
      submitLabel: 'Optimise plan',
      onSubmit: async (v) => {
        const dams = regList(v.dams); const sires = regList(v.sires);
        const body: Row = { name: v.name, species: v.species, max_offspring_f: v.max_offspring_f, sire_capacity: v.sire_capacity,
          weights: { genetic: v.w_genetic == null ? 0 : v.w_genetic, inbreeding: v.w_inbreeding == null ? 0 : v.w_inbreeding, cost: v.w_cost == null ? 0 : v.w_cost } };
        if (dams.length) body.dams = dams; else if (v.dam_group) body.dam_group = v.dam_group;
        if (sires.length) body.sires = sires;
        if (v.index_id) body.index_id = Number(v.index_id); else if (v.trait) body.trait = v.trait;
        const r = await call('POST', G + '/mating', body);
        ctx.reload();
        setTimeout(() => matingDetail(r, ctx), 0);
        return r;
      },
      success: (r) => `Plan ${r.code}: ${r.result.stats.assigned} of ${r.result.stats.dams} dams assigned (draft, awaiting review)`
    });
  }

  function matingDetail(sc: Row, ctx: TabCtx) {
    const r: Row = sc.result; const s: Row = r.stats; const p: Row = sc.params;
    const wts: Row = p.weights || {};
    const byDam = new Map<string, { main?: Row; aux?: Row }>();
    (sc.assignments as Row[]).forEach((a) => { const e = byDam.get(a.dam_reg_id) || {}; if (a.role === 'main') e.main = a; else e.aux = a; byDam.set(a.dam_reg_id, e); });
    const rows: Row[] = [];
    byDam.forEach((e, dam) => { if (e.main) rows.push({ dam, main: e.main, aux: e.aux || null }); });
    const excl: Row = r.excluded || { dams: [], sires: [] };
    const exclRows: Row[] = (excl.dams as Row[]).map((x) => Object.assign({ role: 'Dam' }, x)).concat((excl.sires as Row[]).map((x) => Object.assign({ role: 'Sire' }, x)));
    const ref: { close: () => void } = { close: () => undefined };
    ref.close = modal({ title: `Mating plan ${sc.code} — ${sc.name}`, icon: 'heart', wide: true, body: h('div', null,
      h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '10px' } }, st(sc.status),
        h('span', { class: 'muted' }, `Planned by ${sc.planned_by}, ${fmt.dt(sc.created_at)}${sc.reviewed_by ? ` · reviewed by ${sc.reviewed_by}, ${fmt.dt(sc.reviewed_at)}${sc.review_note ? ' — ' + sc.review_note : ''}` : ''}`),
        sc.status === 'draft' && w() ? reviewBtns(`mating plan ${sc.code}`, `${G}/mating/${sc.id}/review`, 'breeding', ctx.reload, () => ref.close()) : null),
      h('div', { class: 'kpis' },
        kpi('Dams Served', `${s.assigned} / ${s.dams}`, 'heart', s.unassigned ? 'amber' : 'green', s.unassigned ? `${s.unassigned} unassigned` : 'All dams served'),
        kpi('Eligible Sires', fmt.num(s.sires), 'cow', 'blue'),
        kpi('Feasible Pairs', `${fmt.num(s.pairs_feasible)} / ${fmt.num(s.pairs_considered)}`, 'grid', 'teal', `Forbidden: ${s.forbidden.inbreeding} inbreeding, ${s.forbidden.defect} defect`),
        kpi('Mean Offspring F', fmt.pct(s.mean_offspring_f, 2), 'dna', 'purple', `Max ${fmt.pct(s.max_offspring_f, 2)} (limit ${fmt.pct(p.max_offspring_f, 2)})`),
        kpi('Mean Score', fmt.num(s.mean_score, 1), 'chart', 'blue', `Merit: ${p.merit}; mean ${fmt.num(s.mean_expected_merit, 3)}`),
        kpi('Semen Cost', fmt.num(s.total_semen_cost, 2), 'dollar', 'pink')),
      h('p', { class: 'muted' }, `Species ${p.species} · dams: ${p.dams ? `${p.dams.length} listed` : p.dam_group ? `group ${p.dam_group}` : 'all Seed Female groups'} · sires: ${p.sires ? `${p.sires.length} listed` : 'all eligible'} · capacity ${p.sire_capacity} per sire · score weights genetic ${fmt.pct(wts.genetic, 0)}, inbreeding ${fmt.pct(wts.inbreeding, 0)}, cost ${fmt.pct(wts.cost, 0)} · ${r.solver}`),
      sub('Constraint checks'),
      table([{ label: 'Check', key: 'item' }, { label: 'Result', render: (c) => statusBadge(c.result) }, { label: 'Note', key: 'note' }], r.checks as Row[]),
      sub(`Assignments (${rows.length})`),
      table([
        { label: 'Dam', render: (x) => h('b', null, x.dam), nowrap: true },
        { label: 'Main sire', render: (x) => x.main.sire_reg_id, nowrap: true },
        { label: 'Offspring F', render: (x) => fmt.pct(x.main.offspring_f, 2), num: true },
        { label: 'Score', render: (x) => fmt.num(x.main.score, 1), num: true },
        { label: 'Expected merit', render: (x) => fmt.num(x.main.expected_index, 3), num: true },
        { label: 'Semen', render: (x) => (x.main.use_semen ? badge('Yes (AI)', 'info') : badge('No (natural)', 'idle')) },
        { label: 'Cost', render: (x) => fmt.num(x.main.cost, 2), num: true },
        { label: 'Auxiliary sire', render: (x) => (x.aux ? `${x.aux.sire_reg_id} (F ${fmt.pct(x.aux.offspring_f, 2)}${x.aux.use_semen ? ', semen' : ''})` : '–'), nowrap: true }], rows,
      { empty: 'No dam could be assigned' }),
      (r.unassigned as Row[]).length ? [sub(`Unassigned dams (${(r.unassigned as Row[]).length})`), h('div', { class: 'note warn' }, table([{ label: 'Dam', key: 'reg_id' }, { label: 'Reason', key: 'reason' }], r.unassigned as Row[]))] : null,
      exclRows.length ? [sub(`Excluded animals (${exclRows.length})`), table([{ label: 'Role', key: 'role' }, { label: 'Animal', key: 'reg_id' }, { label: 'Reason', key: 'reason' }], exclRows)] : null,
      sub('Sire load'),
      table([
        { label: 'Sire', render: (x) => h('b', null, x.reg_id), nowrap: true },
        { label: 'Mode', render: (x) => badge(x.mode === 'semen' ? 'Frozen semen' : 'Natural service', x.mode === 'semen' ? 'info' : 'idle') },
        { label: 'Used / capacity', render: (x) => meterCell(x.capacity ? x.used / x.capacity : 0, `${x.used} / ${x.capacity}`) },
        { label: 'Doses in stock', render: (x) => (x.mode === 'semen' ? fmt.num(x.doses) : '–'), num: true },
        { label: 'Merit', render: (x) => signed(x.merit, 3), num: true }], r.sire_load as Row[])) });
  }
  // ================================================================== Reproduction (Breeding & Pairing tabs)
  const R = '/mes/reproduction';
  const CHECK_METHODS = ['ultrasound', 'rectal palpation', 'blood test', 'non-return', 'other'];
  const daysBetween = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86400000);
  const showWarnings = (r: Row) => { const ws: string[] = r.warnings || []; if (ws.length) toast(h('div', null, h('b', null, 'Recorded with warnings'), ws.map((x) => h('div', null, '⚠ ' + x))), 'warn'); };
  const regAnchor = (id: number | null | undefined, reg: string | null | undefined) => (reg ? (id ? h('a', { href: `#/registration/${id}` }, reg) : reg) : '–');

  /** Reproduction KPIs (last 12 months unless stated). */
  function reproStrip(s: Row): HTMLElement {
    return h('div', { class: 'kpis' },
      kpi('Matings (12 m)', fmt.num(s.matings_12m), 'heart', 'purple', `${fmt.num(s.repeat_services_12m)} repeat service(s)`),
      kpi('Awaiting Pregnancy Check', fmt.num(s.awaiting_check), 'clock', s.awaiting_check ? 'amber' : 'teal', 'Open services'),
      kpi('Pregnant', fmt.num(s.pregnant), 'check', 'green', `${fmt.num((s.due_soon as Row[]).length)} due within 30 days`),
      kpi('Conception Rate (12 m)', s.conception_rate_12m == null ? '–' : fmt.pct(s.conception_rate_12m, 1), 'chart', 'blue', 'Conceptions / diagnosed services'),
      kpi('Births (12 m)', fmt.num(s.births_12m), 'cow', 'teal', `${fmt.num(s.live_born_12m)} live born`),
      kpi('Abortions (12 m)', fmt.num(s.abortions_12m), 'alert', s.abortions_12m ? 'red' : 'green'));
  }

  async function reproMatings(out: HTMLElement, ctx: TabCtx) {
    const [s, semen] = await Promise.all([get(R + '/summary'), get<Row[]>(G + '/semen')]);
    const batchOf = new Map(semen.map((x): [number, string] => [x.id, x.batch]));
    out.appendChild(reproStrip(s));
    const q: Row = { status: sessionStorage.getItem('mes.mtStatus') || '', dam: '' };
    const status = h('select', null, [['', 'All'], ['open', 'Open (awaiting check)'], ['pregnant', 'Pregnant'], ['not_pregnant', 'Not pregnant'], ['calved', 'Calved'], ['aborted', 'Aborted']].map((o) => h('option', { value: o[0] }, o[1])));
    status.value = q.status;
    const dam = h('input', { type: 'search', placeholder: 'Dam registration ID' });
    const box = h('div');
    const load = async () => {
      sessionStorage.setItem('mes.mtStatus', String(q.status));
      I.clear(box);
      let rows: Row[];
      try { rows = await get<Row[]>(R + '/matings', { status: q.status, dam: q.dam }); } catch (e) { box.appendChild(h('p', { class: 'err' }, errText(e))); return; }
      box.appendChild(table([
        { label: 'Code', render: (m) => h('b', null, m.code), nowrap: true },
        { label: 'Date', render: (m) => fmt.date(m.mating_date), nowrap: true },
        { label: 'Dam', render: (m) => regAnchor(m.dam_id, m.dam_reg_id), nowrap: true },
        { label: 'Sire', render: (m) => regAnchor(m.sire_id, m.sire_reg_id), nowrap: true },
        { label: 'Method', render: (m) => badge(m.method === 'ai' ? 'AI' : 'Natural', m.method === 'ai' ? 'info' : 'idle') },
        { label: 'Semen batch', render: (m) => m.semen_batch || (m.semen_stock_id ? batchOf.get(m.semen_stock_id) || '#' + m.semen_stock_id : '–') },
        { label: 'Service', render: (m) => (m.service_no > 1 ? h('span', null, `#${m.service_no} `, badge('repeat', 'warn')) : '#' + (m.service_no || 1)), nowrap: true },
        { label: 'Offspring F', render: (m) => (m.offspring_f == null ? '–' : m.offspring_f >= 0.0625 ? badge(fmt.pct(m.offspring_f, 2), 'warn') : fmt.pct(m.offspring_f, 2)), num: true },
        { label: 'Expected due', render: (m) => fmt.date(m.expected_due), nowrap: true },
        { label: 'Status', render: (m) => st(m.status) },
        { label: 'Plan', render: (m) => (m.scenario_id ? badge('#' + m.scenario_id, 'purple') : '–') },
        { label: '', render: (m) => (!w() ? null : m.status === 'open' ? btn('Pregnancy check', 'check', () => checkForm(m, ctx.reload), 'small primary')
          : m.status === 'pregnant' ? h('span', { style: { display: 'flex', gap: '6px' } }, btn('Record birth', 'cow', () => { birthModal({ dam: m.dam_reg_id, mating_id: m.id }, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small primary'),
            btn('Re-check', 'check', () => checkForm(m, ctx.reload), 'small')) : null) }], rows,
      { empty: 'No matings recorded', onRow: (m) => { matingRecord(m.id, ctx).catch((e) => toast(errText(e), 'bad')); } }));
      if (rows.length >= 500) box.appendChild(h('p', { class: 'muted' }, 'Showing the latest 500 matings.'));
    };
    const apply = () => { q.status = status.value; q.dam = dam.value.trim(); load(); };
    status.addEventListener('change', apply);
    dam.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    const due: Row[] = s.due_soon;
    out.appendChild(h('div', { class: 'grid g-21' },
      panel('Matings & Services', 'heart', h('div', null,
        h('div', { class: 'filters' }, fld('Status', status), fld('Dam', dam), btn('Search', 'search', apply, 'primary'),
          h('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'A new service within 120 days of an unconfirmed one is a repeat service; the earlier one is then marked not pregnant. AI draws one dose from the semen batch.')), box),
      w() ? [btn('Record mating', 'plus', () => { matingRecordForm(ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small primary')] : null),
      panel('Due Within 30 Days', 'clock', table([
        { label: 'Due', render: (m) => (m.expected_due < I.today() ? badge(fmt.date(m.expected_due) + ' overdue', 'bad') : fmt.date(m.expected_due)), nowrap: true },
        { label: 'Dam', key: 'dam_reg_id', nowrap: true }, { label: 'Sire', key: 'sire_reg_id', nowrap: true },
        { label: '', render: (m) => (w() ? btn('Birth', 'cow', () => { birthModal({ dam: m.dam_reg_id, mating_id: m.id }, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small') : null) }], due,
      { empty: 'No confirmed pregnancy is due in the next 30 days' }))));
    await load();
  }

  async function matingRecord(id: number, ctx: TabCtx) {
    const m = await get(`${R}/matings/${id}`);
    const ref: { close: () => void } = { close: () => undefined };
    ref.close = modal({ title: `Mating ${m.code}`, icon: 'heart', wide: true, body: h('div', null,
      h('div', { class: 'grid g2' },
        h('dl', { class: 'kv' },
          h('dt', null, 'Status'), h('dd', null, st(m.status)),
          h('dt', null, 'Dam × sire'), h('dd', null, regAnchor(m.dam_id, m.dam_reg_id), ' × ', regAnchor(m.sire_id, m.sire_reg_id)),
          h('dt', null, 'Date / method'), h('dd', null, `${fmt.date(m.mating_date)} · ${m.method === 'ai' ? 'AI' + (m.semen_batch ? ', batch ' + m.semen_batch : '') : 'natural service'}`),
          h('dt', null, 'Service no.'), h('dd', null, String(m.service_no), m.service_no > 1 ? [' ', badge('repeat', 'warn')] : null)),
        h('dl', { class: 'kv' },
          h('dt', null, 'Expected offspring F'), h('dd', null, fmt.pct(m.offspring_f, 2)),
          h('dt', null, 'Expected due'), h('dd', null, fmt.date(m.expected_due)),
          h('dt', null, 'Mating plan'), h('dd', null, m.scenario_id ? '#' + m.scenario_id : '–'),
          h('dt', null, 'Technician'), h('dd', null, m.technician || '–'),
          h('dt', null, 'Recorded'), h('dd', null, `${m.username}, ${fmt.dt(m.created_at)}`),
          h('dt', null, 'Note'), h('dd', null, m.note || '–'))),
      sub('Pregnancy checks'),
      table([{ label: 'Date', render: (c) => fmt.date(c.check_date), nowrap: true }, { label: 'Result', render: (c) => st(c.result === 'open' ? 'not_pregnant' : c.result) },
        { label: 'Method', key: 'method' }, { label: 'Note', key: 'note' }, { label: 'By', key: 'username' }], m.checks as Row[], { empty: 'No checks yet' }),
      w() && ['open', 'pregnant'].indexOf(m.status) >= 0 ? h('div', { style: { marginTop: '12px', display: 'flex', gap: '8px' } },
        btn('Pregnancy check', 'check', () => { ref.close(); checkForm(m, ctx.reload); }, 'primary'),
        btn('Record birth / abortion', 'cow', () => { ref.close(); birthModal({ dam: m.dam_reg_id, mating_id: m.id }, ctx.reload).catch((e) => toast(errText(e), 'bad')); })) : null) });
  }

  async function matingRecordForm(after: () => void) {
    const plans = (await get<Row[]>(G + '/mating')).filter((p) => p.status === 'approved');
    formModal({
      title: 'Record mating', icon: 'heart', wide: true, values: { mating_date: I.today(), method: 'natural' },
      intro: 'A mating that happened is always recorded; problems (related pair, dam outside a Seed Female group) are returned as warnings. When an approved mating plan is cited, the sire must be the plan’s main or auxiliary sire for this dam.',
      fields: [
        { name: 'dam', label: 'Dam registration ID', required: true },
        { name: 'sire', label: 'Sire registration ID', required: true },
        { name: 'mating_date', label: 'Mating date', type: 'date', required: true },
        { name: 'method', label: 'Method', type: 'select', required: true, options: [{ value: 'natural', label: 'Natural service' }, { value: 'ai', label: 'Artificial insemination (AI)' }] },
        { name: 'semen_batch', label: 'Semen batch (AI)', help: 'Empty = the sire’s oldest batch with doses' },
        { name: 'scenario_id', label: 'Approved mating plan', type: 'select', placeholder: plans.length ? '— none —' : '— no approved plans —', options: plans.map((p) => ({ value: p.id, label: `${p.code} — ${p.name}` })) },
        { name: 'technician', label: 'Technician' },
        { name: 'note', label: 'Note', full: true }],
      submitLabel: 'Record mating',
      onSubmit: async (v) => {
        const body: Row = Object.assign({}, v);
        if (body.method !== 'ai') delete body.semen_batch;
        body.scenario_id = v.scenario_id ? Number(v.scenario_id) : null;
        const r = await call('POST', R + '/matings', body);
        showWarnings(r); after(); return r;
      },
      success: (r) => `Mating ${r.code} recorded (service #${r.service_no}${r.expected_due ? ', due ' + r.expected_due : ''})`
    });
  }

  function checkForm(m: Row, after: () => void) {
    formModal({
      title: `Pregnancy check — ${m.dam_reg_id} (${m.code})`, icon: 'check', values: { check_date: I.today(), result: 'pregnant', method: 'ultrasound' },
      intro: `Mated ${fmt.date(m.mating_date)} (${daysBetween(m.mating_date, I.today())} days ago). “Open” marks the service not pregnant; “uncertain” keeps it awaiting a further check.`,
      fields: [
        { name: 'result', label: 'Result', type: 'select', required: true, options: [{ value: 'pregnant', label: 'Pregnant' }, { value: 'open', label: 'Open (not pregnant)' }, { value: 'uncertain', label: 'Uncertain' }] },
        { name: 'check_date', label: 'Check date', type: 'date', required: true },
        { name: 'method', label: 'Method', type: 'select', options: CHECK_METHODS },
        { name: 'note', label: 'Note', full: true }],
      submitLabel: 'Record check',
      onSubmit: async (v) => { const r = await call('POST', `${R}/matings/${m.id}/checks`, v); after(); return r; },
      success: (r) => `Check recorded: ${r.code} is now ${String(r.status).replace(/_/g, ' ')}`
    });
  }

  /** Birth or abortion with a dynamic offspring list (custom dialog: formModal has fixed fields). */
  async function birthModal(prefill: Row, after: () => void) {
    const gs = (await groups(true)).filter((g) => g.status === 'active');
    const young = gs.filter((g) => g.group_type === 'Young');
    const head = I.formFields([
      { name: 'dam', label: 'Dam registration ID', required: true },
      { name: 'outcome', label: 'Outcome', type: 'select', required: true, options: [{ value: 'birth', label: 'Birth' }, { value: 'abortion', label: 'Abortion' }] },
      { name: 'birth_date', label: 'Date', type: 'date', required: true },
      { name: 'calving_ease', label: 'Calving ease', type: 'select', placeholder: '— not scored —', options: [{ value: 1, label: '1 — unassisted' }, { value: 2, label: '2 — easy pull' }, { value: 3, label: '3 — hard pull' }, { value: 4, label: '4 — malpresentation' }, { value: 5, label: '5 — caesarean' }] },
      { name: 'mating_id', label: 'Mating record no. (optional)', type: 'number', min: 1, step: 1, help: 'Empty = the dam’s latest pregnant / open service' },
      { name: 'sire', label: 'Sire registration ID (no mating on record)', help: 'Used only when there is no mating' },
      { name: 'group_code', label: 'Offspring group', type: 'select', options: (young.length ? young : gs).map((g) => ({ value: g.code, label: `${g.name} (${g.code}, ${g.group_type})` })) },
      { name: 'note', label: 'Note' }], Object.assign({ outcome: 'birth', birth_date: I.today(), group_code: young.length ? young[0].code : '' }, prefill));
    interface OffRow { el: HTMLElement; no: HTMLInputElement; sex: HTMLSelectElement; bw: HTMLInputElement; rfid: HTMLInputElement; name: HTMLInputElement; still: HTMLInputElement }
    const rows: OffRow[] = [];
    const list = h('div');
    const tbody = h('tbody');
    const addRow = () => {
      const r: OffRow = {
        el: h('div'), no: h('input', { type: 'text', placeholder: 'e.g. 2481', 'aria-label': 'Individual number' }),
        sex: h('select', { 'aria-label': 'Sex' }, h('option', { value: '' }, '—'), h('option', { value: 'F' }, '♀ Female'), h('option', { value: 'M' }, '♂ Male')),
        bw: h('input', { type: 'number', min: 0, step: '0.1', placeholder: 'kg', 'aria-label': 'Birth weight (kg)' }),
        rfid: h('input', { type: 'text', 'aria-label': 'RFID' }), name: h('input', { type: 'text', 'aria-label': 'Name' }),
        still: h('input', { type: 'checkbox', 'aria-label': 'Stillborn' })
      };
      r.el = h('tr', null, h('td', null, r.no), h('td', null, r.sex), h('td', null, r.bw), h('td', null, r.rfid), h('td', null, r.name), h('td', { style: { textAlign: 'center' } }, r.still),
        h('td', null, btn('', 'trash', () => { if (rows.length > 1) { rows.splice(rows.indexOf(r), 1); r.el.remove(); } }, 'small', { title: 'Remove', 'aria-label': 'Remove offspring' })));
      rows.push(r); tbody.appendChild(r.el);
    };
    const offTable = h('div', { class: 'table-wrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, ['Individual no. *', 'Sex *', 'Birth weight (kg)', 'RFID', 'Name', 'Stillborn', ''].map((x) => h('th', null, x)))), tbody));
    addRow();
    const offSection = h('div', null, sub('Offspring (live and stillborn)'),
      h('p', { class: 'muted', style: { marginTop: 0, fontSize: '12.5px' } }, 'Live offspring are registered through normal MES registration (ID, pedigree, inbreeding and duplicate checks) in the chosen group. Birth weights become phenotypes for genetic evaluation. Stillborn offspring are kept only in the birth record.'),
      offTable, h('div', { style: { marginTop: '8px' } }, btn('Add offspring', 'plus', addRow, 'small')));
    list.appendChild(offSection);
    const outcome = head.inputs.outcome as HTMLSelectElement;
    const syncOutcome = () => { offSection.style.display = outcome.value === 'birth' ? '' : 'none'; };
    outcome.addEventListener('change', syncOutcome); syncOutcome();
    const err = h('div', { class: 'err', role: 'alert' });
    let busy = false;
    const submit = async (close: () => void) => {
      if (busy) return;
      err.textContent = '';
      const v = head.read();
      if (!v.dam || !v.birth_date) { err.textContent = 'Please fill in: dam and date'; return; }
      const body: Row = { dam: v.dam, outcome: v.outcome, birth_date: v.birth_date, calving_ease: v.calving_ease ? Number(v.calving_ease) : null, mating_id: v.mating_id || null, sire: v.sire, group_code: v.group_code, note: v.note };
      if (v.outcome === 'birth') {
        const off = rows.map((r) => ({ individual_no: r.no.value.trim(), sex: r.sex.value, birth_weight: r.bw.value === '' ? null : Number(r.bw.value), rfid: r.rfid.value.trim() || null, name: r.name.value.trim() || null, stillborn: r.still.checked }));
        const bad = off.findIndex((o) => !o.individual_no || !o.sex);
        if (bad >= 0) { err.textContent = `Offspring row ${bad + 1}: individual number and sex are required`; return; }
        body.offspring = off;
      }
      busy = true;
      try {
        const r = await call('POST', R + '/births', body);
        close();
        const regd = (r.offspring as Row[]).filter((o) => !o.stillborn);
        toast(r.outcome === 'birth' ? `Birth recorded for ${r.dam_reg_id}: ${r.live_born} of ${r.litter_size} live${regd.length ? ' — registered ' + regd.map((o) => o.reg_id).join(', ') : ''}` : `Abortion recorded for ${r.dam_reg_id}`, 'good');
        if (regd.some((o) => o.duplicates)) toast('Possible duplicate registrations were flagged for review (Duplicate Review).', 'warn');
        showWarnings(r); groupsCache = null; after();
      } catch (e) { err.textContent = (e as Error).message; } finally { busy = false; }
    };
    modal({ title: 'Record birth / abortion', icon: 'cow', wide: true, body: h('div', null, head.el, list, err),
      actions: [{ label: 'Cancel', onClick: (c) => c() }, { label: 'Record', kind: 'primary', onClick: submit }] });
  }

  async function weanForm(prefill: Row, after: () => void) {
    const gs = (await groups(true)).filter((g) => g.status === 'active');
    formModal({
      title: 'Record weaning', icon: 'scale', values: Object.assign({ wean_date: I.today() }, prefill),
      intro: 'The weight is stored as a manual weighing. For cattle weaned at 160–250 days a 200-day adjusted weaning weight (BIF) becomes a phenotype for genetic evaluation.',
      fields: [
        { name: 'animal', label: 'Animal registration ID', required: true },
        { name: 'weight_kg', label: 'Weaning weight (kg)', type: 'number', required: true, min: 0, step: '0.1' },
        { name: 'wean_date', label: 'Weaning date', type: 'date', required: true },
        { name: 'to_group', label: 'Move to group', type: 'select', placeholder: '— stay in current group —', options: gs.map((g) => ({ value: g.code, label: `${g.name} (${g.code}, ${g.group_type})` })) }],
      submitLabel: 'Record weaning',
      onSubmit: async (v) => { const r = await call('POST', R + '/weanings', v); groupsCache = null; after(); return r; },
      success: (r) => `${r.reg_id} weaned at ${r.age_days} days, ${fmt.num(r.weight_kg, 1)} kg${r.adjusted_200d != null ? ` (200-day adjusted ${fmt.num(r.adjusted_200d, 1)} kg)` : ''}`
    });
  }

  async function promoteForm(prefill: Row, after: () => void) {
    const gs = (await groups(true)).filter((g) => g.status === 'active' && ['Candidate', 'Seed Female', 'Seed Male'].indexOf(g.group_type) >= 0);
    formModal({
      title: 'Promote animal', icon: 'layers', values: Object.assign({ to_group: gs.length ? gs[0].code : '' }, prefill),
      intro: 'Moves a weaned young animal (or a candidate) to a Candidate or Seed group. Recorded as a group transfer in the animal’s history.',
      fields: [
        { name: 'animal', label: 'Animal registration ID', required: true },
        { name: 'to_group', label: 'To group', type: 'select', required: true, options: gs.map((g) => ({ value: g.code, label: `${g.name} (${g.code}, ${g.group_type})` })) }],
      submitLabel: 'Promote',
      onSubmit: async (v) => { const r = await call('POST', R + '/promotions', v); groupsCache = null; after(); return r; },
      success: (r) => `${r.reg_id} moved to ${r.group_code}`
    });
  }

  async function reproBirths(out: HTMLElement, ctx: TabCtx) {
    const [s, births] = await Promise.all([get(R + '/summary'), get<Row[]>(R + '/births')]);
    out.appendChild(reproStrip(s));
    const offCell = (b: Row) => {
      const off: Row[] = b.offspring || [];
      if (!off.length) return '–';
      return h('span', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, off.map((o) => (o.stillborn
        ? h('span', { class: 'muted', title: 'Stillborn' }, `${o.individual_no} ${o.sex === 'M' ? '♂' : '♀'} †`)
        : h('a', { href: `#/registration/${o.id}`, title: o.birth_weight != null ? `${o.birth_weight} kg at birth` : '' }, `${o.sex === 'M' ? '♂' : '♀'} ${o.reg_id}`))));
    };
    const toWean: Row[] = s.to_wean;
    out.appendChild(h('div', { class: 'grid g-21' },
      panel('Births & Abortions', 'cow', table([
        { label: 'Date', render: (b) => fmt.date(b.birth_date), nowrap: true },
        { label: 'Dam', render: (b) => regAnchor(b.dam_id, b.dam_reg_id), nowrap: true },
        { label: 'Sire', render: (b) => regAnchor(b.sire_id, b.sire_reg_id), nowrap: true },
        { label: 'Outcome', render: (b) => (b.outcome === 'birth' ? (b.live_born < b.litter_size ? badge('Birth (losses)', 'warn') : badge('Birth', 'good')) : badge('Abortion', 'bad')) },
        { label: 'Litter / live', render: (b) => `${b.litter_size} / ${b.live_born}`, num: true },
        { label: 'Gestation (d)', render: (b) => fmt.num(b.gestation_days), num: true },
        { label: 'Ease', render: (b) => (b.calving_ease == null ? '–' : b.calving_ease >= 3 ? badge(String(b.calving_ease), 'warn') : String(b.calving_ease)), num: true },
        { label: 'Offspring', render: offCell },
        { label: 'By', key: 'username' }], births,
      { empty: 'No births recorded yet' }),
      w() ? [btn('Record birth', 'plus', () => { birthModal({}, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small primary'),
        btn('Weaning', 'scale', () => { weanForm({}, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small'),
        btn('Promote', 'layers', () => { promoteForm({}, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small')] : null),
      panel('To Wean (Young, ≥ 180 days)', 'scale', table([
        { label: 'Animal', render: (a) => regAnchor(a.id, a.reg_id), nowrap: true },
        { label: 'Born', render: (a) => fmt.date(a.birth_date), nowrap: true },
        { label: 'Age (d)', render: (a) => fmt.num(daysBetween(a.birth_date, I.today())), num: true },
        { label: 'Group', key: 'group_code' },
        { label: '', render: (a) => (w() ? btn('Wean', 'scale', () => { weanForm({ animal: a.reg_id }, ctx.reload).catch((e) => toast(errText(e), 'bad')); }, 'small primary') : null) }], toWean,
      { empty: 'No unweaned young animals of 180 days or older' }))));
  }

  async function reproUtilization(out: HTMLElement) {
    const [s, u] = await Promise.all([get(R + '/summary'), get(R + '/utilization')]);
    out.appendChild(reproStrip(s));
    const bm: Row[] = s.births_by_month;
    out.appendChild(h('div', { class: 'grid g2' },
      panel('Sire Utilization', 'cow', h('div', null,
        h('p', { class: 'muted', style: { marginTop: 0, fontSize: '12.5px' } }, `Services since ${fmt.date(u.since)}. Conception rate = conceptions / services with a known outcome.`),
        table([
          { label: 'Sire', render: (x) => h('b', null, x.reg_id), nowrap: true },
          { label: 'Status', render: (x) => statusBadge(x.status) },
          { label: 'Services', key: 'services', num: true },
          { label: 'AI', key: 'ai_services', num: true },
          { label: 'Diagnosed', key: 'diagnosed', num: true },
          { label: 'Conceptions', key: 'conceptions', num: true },
          { label: 'Conception rate', render: (x) => meterCell(x.conception_rate) },
          { label: 'Live offspring', key: 'live_offspring', num: true }], u.sires as Row[], { empty: 'No services in the period' }))),
      panel('Births by Month (12 months)', 'chart', bm.length ? I.bars(bm.map((m) => m.month), [
        { name: 'Live born', color: 'var(--s1)', values: bm.map((m) => Number(m.live)) },
        { name: 'Lost (stillborn / aborted)', color: 'var(--s7)', values: bm.map((m) => Number(m.lost)) }], { stacked: true, title: 'Births by month' }) : h('div', { class: 'empty' }, 'No births in the last 12 months'))));
    out.appendChild(h('div', { class: 'mt' }, panel('Dam Performance', 'heart', table([
      { label: 'Dam', render: (x) => h('b', null, x.reg_id), nowrap: true },
      { label: 'Services', key: 'services', num: true },
      { label: 'Conceptions', key: 'conceptions', num: true },
      { label: 'Services / conception', render: (x) => (x.services_per_conception == null ? '–' : x.services_per_conception > 2 ? badge(fmt.num(x.services_per_conception, 2), 'warn') : fmt.num(x.services_per_conception, 2)), num: true },
      { label: 'Births', key: 'births', num: true },
      { label: 'Live born', key: 'live_born', num: true },
      { label: 'Last birth', render: (x) => fmt.date(x.last_birth), nowrap: true },
      { label: 'Mean interval (d)', render: (x) => fmt.num(x.mean_interval_days), num: true }], u.dams as Row[], { empty: 'No dams served in the period' }))));
  }

  // ================================================================== Veterinary & Disease
  const V = '/mes/health';
  interface VetMeta { record_types: string[]; needs_vet: string[]; vital_kinds: Record<string, Row>; normal_temperature: Record<string, number[]>; model: Row }
  const REC_LABEL: Record<string, string> = { vaccination: 'Vaccination', treatment: 'Treatment', diagnosis: 'Diagnosis', mortality: 'Mortality', observation: 'Observation', biosecurity: 'Biosecurity', anti_epizootic: 'Anti-epizootic' };
  const REC_KIND: Record<string, string> = { vaccination: 'info', treatment: 'purple', diagnosis: 'warn', mortality: 'bad', observation: 'idle', biosecurity: 'good', anti_epizootic: 'good' };
  const recBadge = (t: string) => badge(REC_LABEL[t] || t, REC_KIND[t] || 'idle');
  const VITAL_LABEL: Record<string, string> = { body_temperature: 'Body temperature', activity: 'Activity', intake: 'Feed intake', rumination: 'Rumination' };
  const decisionBadge = (d: string) => (d === 'alert' ? badge('Alert', 'bad') : d === 'abstain' ? badge('Manual review', 'warn') : d === 'no_alert' ? badge('No alert', 'good') : badge('No data', 'idle'));
  const isVetUser = () => hasSpec('veterinary');
  const vetNote = () => (isVetUser() ? 'You hold the veterinary specialty.' : 'Your account does not hold the veterinary specialty, so the server will refuse.');

  /** Risk point estimate with its plausible range: a shaded band (low–high) and a marker. */
  function riskCell(x: Row): IIMS.Child {
    if (x.risk == null) return '–';
    const p = (v: unknown) => Math.max(0, Math.min(100, Number(v) * 100));
    const lo = p(x.risk_low); const hi = p(x.risk_high); const r = p(x.risk);
    const color = x.decision === 'alert' ? '#dc2626' : x.decision === 'abstain' ? '#f59e0b' : 'var(--s1)';
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' }, title: `Estimate ${fmt.pct(x.risk, 1)}; plausible range ${fmt.pct(x.risk_low, 1)} – ${fmt.pct(x.risk_high, 1)} (wider when data quality is low)` },
      h('span', { class: 'meter', style: { width: '90px', display: 'inline-block', position: 'relative' } },
        h('i', { style: { position: 'absolute', top: '0', left: lo + '%', width: Math.max(hi - lo, 1) + '%', opacity: '0.35', background: color } }),
        h('i', { style: { position: 'absolute', top: '0', left: `calc(${r}% - 1.5px)`, width: '3px', borderRadius: '1px', background: color } })),
      h('span', { class: 'nowrap' }, h('b', null, fmt.pct(x.risk, 0)), h('span', { class: 'muted' }, ` (${fmt.pct(x.risk_low, 0)}–${fmt.pct(x.risk_high, 0)})`)));
  }
  const prelimNote = (x: Row) => h('div', { class: 'note warn', style: { margin: '0 0 12px' } },
    h('b', null, '⚠ Preliminary screen — not a diagnosis. '),
    `Produced by ${x.model_version || 'the screening model'}${x.model_note ? ': ' + x.model_note : '.'} Only a veterinarian confirms or dismisses an alert; “manual review” means the screen abstained because its inputs were implausible or insufficient.`);
  const inputText = (k: string, v: unknown): string => {
    if (Array.isArray(v)) return v.join(' – ');
    if (v && typeof v === 'object') { const o = v as Row; return o.recent != null ? `recent ${fmt.num(o.recent, 2)} vs baseline ${fmt.num(o.baseline, 2)}` : JSON.stringify(o); }
    return k === 'body_temperature' ? `${v} °C` : String(v);
  };
  /** A screen result (live assessment or stored alert): risk, range, quality, reasons and their logit contributions. */
  function screenView(x: Row, meta: VetMeta): HTMLElement {
    const reasons: Row[] = x.reasons || []; const missing: string[] = x.missing || []; const ood: string[] = x.out_of_distribution || [];
    const inputs: Row = x.inputs || {};
    const intercept = Number(meta.model.weights.intercept);
    const z = reasons.reduce((s2, r) => s2 + Number(r.logit || 0), intercept);
    return h('div', null,
      prelimNote(x),
      h('div', { class: 'grid g2' },
        h('dl', { class: 'kv' },
          h('dt', null, 'Risk (range)'), h('dd', null, riskCell(x)),
          h('dt', null, 'Data quality'), h('dd', null, meterCell(x.data_quality), Number(x.data_quality) < Number(meta.model.abstain_below_quality) ? [' ', badge('below abstain threshold', 'warn')] : null),
          h('dt', null, 'Screen decision'), h('dd', null, decisionBadge(x.decision))),
        h('dl', { class: 'kv' },
          h('dt', null, 'Model version'), h('dd', { class: 'mono' }, x.model_version || '–'),
          h('dt', null, 'As of'), h('dd', null, fmt.dt(x.as_of || x.generated_at)),
          h('dt', null, 'Logit z'), h('dd', null, `≈ ${fmt.num(z, 2)} (intercept ${fmt.num(intercept, 2)} + contributions)`))),
      ood.length ? h('div', { class: 'note warn', style: { marginTop: '10px' } }, h('b', null, 'Out of distribution — the screen abstains: '), ood.map((o) => h('div', null, '• ' + o))) : null,
      sub('Reasons (largest contribution first)'),
      table([{ label: 'Factor', render: (r) => h('b', null, r.factor) }, { label: 'Evidence', key: 'text' }, { label: 'Logit contribution', render: (r) => signed(r.logit, 2), num: true }], reasons, { empty: 'No risk factor found in the available data' }),
      missing.length ? [sub('Missing inputs (lower the data quality and widen the range)'), h('ul', { class: 'muted', style: { margin: 0, fontSize: '12.5px' } }, missing.map((m) => h('li', null, m)))] : null,
      Object.keys(inputs).length ? [sub('Inputs used'), table([{ label: 'Input', key: 'k' }, { label: 'Value', key: 'v' }], Object.keys(inputs).map((k) => ({ k: k.replace(/_/g, ' '), v: inputText(k, inputs[k]) })))] : null);
  }

  async function vetPage(el: HTMLElement) {
    const meta = await get<VetMeta>(V + '/meta');
    el.appendChild(I.pageHead('thermo', 'Veterinary & Disease', 'Vaccination, treatment, diagnosis, mortality, quarantine and biosecurity records; preliminary risk screen confirmed by a veterinarian'));
    const kp = h('div', { class: 'kpis' });
    const loadKpis = async () => {
      const s = await get(V + '/summary');
      I.clear(kp);
      [kpi('Pending Approvals', fmt.num(s.pending_approval), 'clock', s.pending_approval ? 'amber' : 'green', 'Diagnoses, treatments, causes of death'),
        kpi('Open Health Alerts', fmt.num(s.open_alerts), 'alert', s.open_alerts ? 'red' : 'green', 'Awaiting a veterinarian'),
        kpi('Manual Review', fmt.num(s.open_abstentions), 'eye', s.open_abstentions ? 'amber' : 'teal', 'Screen abstained'),
        kpi('Open Quarantines', fmt.num(s.open_quarantines), 'lock', s.open_quarantines ? 'purple' : 'teal'),
        kpi('In Withdrawal', fmt.num(s.in_withdrawal), 'shield', s.in_withdrawal ? 'amber' : 'blue', 'Sale & slaughter blocked'),
        kpi('Deaths (30 d)', fmt.num(s.deaths_30d), 'heart', s.deaths_30d ? 'red' : 'green')].forEach((k) => kp.appendChild(k));
    };
    await loadKpis();
    el.appendChild(kp);
    el.appendChild(tabbed('vet', [
      { id: 'alerts', label: 'Health alerts', render: (o, c) => vetAlerts(o, c, meta) },
      { id: 'records', label: 'Records', render: (o, c) => vetRecords(o, c, meta) },
      { id: 'quarantine', label: 'Quarantine', render: (o, c) => vetQuarantine(o, c) },
      { id: 'card', label: 'Animal health card', render: (o, c) => vetCard(o, c, meta) },
      { id: 'reports', label: 'Campaigns & reports', render: (o) => vetReports(o) }], () => { loadKpis().catch(() => undefined); }));
  }
  /** Open the animal health card tab for an animal. */
  const openCard = (ref: string) => { sessionStorage.setItem('mes.vetAnimal', ref); sessionStorage.setItem('mes.tab.vet', 'card'); if (location.hash === '#/veterinary') I.refresh(); else I.go('veterinary'); };

  async function vetAlerts(out: HTMLElement, ctx: TabCtx, meta: VetMeta) {
    const gs = (await groups(true)).filter((g) => g.status === 'active');
    const grp = h('select', null, h('option', { value: '' }, 'All live animals'), gs.map((g) => h('option', { value: g.code }, `${g.name} (${g.code})`)));
    const status = h('select', null, [['open', 'Open'], ['confirmed', 'Confirmed'], ['dismissed', 'Dismissed'], ['superseded', 'Superseded'], ['', 'All']].map((o) => h('option', { value: o[0] }, o[1])));
    status.value = sessionStorage.getItem('mes.alertStatus') || 'open';
    const res = h('div'); const box = h('div');
    const scan = async () => {
      try {
        const r = await call('POST', V + '/scan', grp.value ? { group_code: grp.value } : {});
        I.clear(res).appendChild(h('p', { class: 'note' }, `Screened ${r.scanned} animal(s) with ${r.model_version}: ${r.alerts} alert(s), ${r.abstained} manual review(s), ${r.no_alert} without alert, ${r.no_data} without enough data. New results replace each animal’s open alert.`));
        toast(`Screen finished: ${r.alerts} alert(s), ${r.abstained} for manual review`, r.alerts || r.abstained ? 'warn' : 'good');
        ctx.changed(); await load();
      } catch (_) { /* shown by call() */ }
    };
    const load = async () => {
      sessionStorage.setItem('mes.alertStatus', status.value);
      const rows = await get<Row[]>(V + '/alerts', { status: status.value });
      I.clear(box).appendChild(table([
        { label: 'Generated', render: (a) => fmt.dt(a.generated_at), nowrap: true },
        { label: 'Animal', render: (a) => h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); openCard(a.reg_id); } }, a.reg_id), nowrap: true },
        { label: 'Group', key: 'group_code' },
        { label: 'Risk (range)', render: (a) => riskCell(a) },
        { label: 'Data quality', render: (a) => meterCell(a.data_quality) },
        { label: 'Decision / model', render: (a) => h('div', null, decisionBadge(a.decision), h('div', { class: 'mono muted', style: { fontSize: '11px', marginTop: '4px' } }, a.model_version)), nowrap: true },
        { label: 'Top reasons', render: (a) => h('div', { style: { minWidth: '260px', maxWidth: '420px' } }, (a.out_of_distribution as string[]).length ? h('span', { class: 'err', style: { margin: 0 } }, (a.out_of_distribution as string[])[0]) : (a.reasons as Row[]).slice(0, 2).map((r) => r.text).join('; ') || '–') },
        { label: 'Status', render: (a) => st(a.status) },
        { label: '', render: (a) => h('span', { style: { display: 'flex', gap: '4px' } },
          h('button', { class: 'icon-btn', title: 'Details', onclick: (e: MouseEvent) => { e.stopPropagation(); alertDetail(a.id, meta, ctx.reload).catch((x) => toast(errText(x), 'bad')); } }, I.icon('eye', 16)),
          a.status === 'open' && w() ? alertBtns(a, ctx.reload, undefined, true) : null) }], rows,
      { empty: status.value === 'open' ? 'No open alerts. Run the health screen to check live animals.' : 'Nothing here', onRow: (a) => { alertDetail(a.id, meta, ctx.reload).catch((e) => toast(errText(e), 'bad')); } }));
    };
    status.addEventListener('change', () => { load().catch((e) => toast(errText(e), 'bad')); });
    out.appendChild(panel('Health Alerts', 'alert', h('div', null,
      h('div', { class: 'note warn', style: { marginBottom: '10px' } }, h('b', null, 'Preliminary triage only. '), `Each result shows the risk with its range, the data quality and its reasons. A veterinarian must confirm or dismiss every alert. ${vetNote()}`),
      h('div', { class: 'filters' }, w() ? [fld('Screen group (optional)', grp), btn('Run health screen', 'play', scan, 'primary')] : null, fld('Status', status)),
      res, box)));
    const m: Row = meta.model; const wts: Row = m.weights; const qs: Row = m.quality_shares;
    const temps = Object.keys(meta.normal_temperature);
    out.appendChild(h('div', { class: 'grid g2 mt' },
      panel('About the Screen', 'brain', h('div', null,
        h('dl', { class: 'kv' },
          h('dt', null, 'Model version'), h('dd', { class: 'mono' }, m.version),
          h('dt', null, 'Method'), h('dd', null, m.note),
          h('dt', null, 'Alert when'), h('dd', null, `risk ≥ ${fmt.pct(m.alert_at_risk, 0)} and data quality ≥ ${fmt.pct(m.abstain_below_quality, 0)}`),
          h('dt', null, 'Abstain (manual review)'), h('dd', null, `data quality < ${fmt.pct(m.abstain_below_quality, 0)} with a risk signal, or any physiologically implausible input`),
          h('dt', null, 'Range'), h('dd', null, 'sigmoid(z ± (0.4 + 3 × (1 − data quality)))')),
        sub('Logit weights (risk = sigmoid(z))'),
        table([{ label: 'Term', key: 'k' }, { label: 'Weight', render: (r) => signed(r.v, 2), num: true }], Object.keys(wts).map((k) => ({ k: k.replace(/_/g, ' '), v: wts[k] }))))),
      h('div', { class: 'grid' },
        panel('Data-quality Shares', 'chart', table([{ label: 'Input', key: 'k' }, { label: 'Share of evidence', render: (r) => meterCell(r.v) }], Object.keys(qs).map((k) => ({ k, v: qs[k] })))),
        panel('Normal Rectal Temperature', 'thermo', table([{ label: 'Species', key: 'k' }, { label: 'Range (°C)', render: (r) => `${fmt.num(r.v[0], 1)} – ${fmt.num(r.v[1], 1)}` }], temps.map((k) => ({ k, v: meta.normal_temperature[k] })))))));
    await load();
  }

  function alertBtns(a: Row, after: () => void, before?: () => void, compact = false): HTMLElement {
    const open = (decision: 'confirm' | 'dismiss') => {
      if (before) before();
      formModal({
        title: `${decision === 'confirm' ? 'Confirm' : 'Dismiss'} alert — ${a.reg_id}`, icon: decision === 'confirm' ? 'check' : 'x', danger: decision === 'dismiss',
        intro: `Screen risk ${fmt.pct(a.risk, 0)} (range ${fmt.pct(a.risk_low, 0)}–${fmt.pct(a.risk_high, 0)}, data quality ${fmt.pct(a.data_quality, 0)}). Only a veterinarian can act on alerts. ${vetNote()}${decision === 'confirm' ? ' Entering a disease or diagnosis also creates an approved diagnosis record.' : ''}`,
        fields: decision === 'confirm'
          ? [{ name: 'disease', label: 'Disease (optional)' }, { name: 'diagnosis', label: 'Diagnosis (optional)' }, { name: 'note', label: 'Note', type: 'textarea', full: true }]
          : [{ name: 'note', label: 'Reason for dismissing', type: 'textarea', full: true, required: true }],
        submitLabel: decision === 'confirm' ? 'Confirm' : 'Dismiss',
        onSubmit: async (v) => { const r = await call('POST', `${V}/alerts/${a.id}/review`, Object.assign({ decision }, v)); after(); return r; },
        success: (r) => (decision === 'confirm' ? `Alert confirmed${r.health_record_id ? '; diagnosis record created' : ''}` : 'Alert dismissed')
      });
    };
    if (compact) {
      return h('span', { style: { display: 'flex', gap: '4px' } },
        h('button', { class: 'icon-btn', title: 'Confirm (veterinarian)', onclick: (e: MouseEvent) => { e.stopPropagation(); open('confirm'); } }, I.icon('check', 16)),
        h('button', { class: 'icon-btn', title: 'Dismiss (veterinarian, reason required)', onclick: (e: MouseEvent) => { e.stopPropagation(); open('dismiss'); } }, I.icon('x', 16)));
    }
    return h('span', { style: { display: 'flex', gap: '6px' } }, btn('Confirm', 'check', () => open('confirm'), 'small primary'), btn('Dismiss', 'x', () => open('dismiss'), 'small danger'));
  }

  async function alertDetail(id: number, meta: VetMeta, after: () => void) {
    const a = await get(`${V}/alerts/${id}`);
    const ref: { close: () => void } = { close: () => undefined };
    ref.close = modal({ title: `Health alert #${a.id} — ${a.reg_id}`, icon: 'alert', wide: true, body: h('div', null,
      h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '10px' } }, st(a.status), decisionBadge(a.decision),
        h('span', { class: 'muted' }, `Group ${a.group_code || '–'} · generated ${fmt.dt(a.generated_at)}${a.reviewed_by ? ` · reviewed by ${a.reviewed_by}, ${fmt.dt(a.reviewed_at)}${a.review_note ? ' — ' + a.review_note : ''}` : ''}${a.health_record_id ? ` · diagnosis record #${a.health_record_id}` : ''}`)),
      screenView(a, meta),
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '14px', flexWrap: 'wrap' } },
        a.status === 'open' && w() ? alertBtns(a, after, () => ref.close()) : null,
        btn('Animal health card', 'eye', () => { ref.close(); openCard(a.reg_id); }, 'small'))) });
  }

  // ---------------------------------------------------------------- records
  const subjectCell = (r: Row) => (r.reg_id ? h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); openCard(r.reg_id); } }, r.reg_id)
    : h('span', null, r.group_code ? `Group ${r.group_code}` : r.unit_code ? `Site ${r.unit_code}` : '–'));
  const withdrawalCell = (r: Row) => (!r.withdrawal_until ? '–' : r.withdrawal_until > I.today() ? badge(`${fmt.date(r.withdrawal_until)} (active)`, 'warn') : fmt.date(r.withdrawal_until));
  const medCell = (r: Row) => [r.medicine, r.dose, r.route].filter(Boolean).join(' · ') || '–';
  const whatCell = (r: Row) => [r.disease, r.diagnosis].filter(Boolean).join(' — ') || '–';

  async function vetRecords(out: HTMLElement, ctx: TabCtx, meta: VetMeta) {
    const q: Row = { type: '', status: sessionStorage.getItem('mes.vetStatus') || '', animal: '', from: '', to: '', page: 1, pageSize: 15 };
    const type = h('select', null, h('option', { value: '' }, 'All types'), meta.record_types.map((t) => h('option', { value: t }, REC_LABEL[t] || t)));
    const status = h('select', null, [['', 'All'], ['pending', 'Pending (needs a veterinarian)'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['recorded', 'Recorded (no approval needed)']].map((o) => h('option', { value: o[0] }, o[1])));
    status.value = q.status;
    const animal = h('input', { type: 'search', placeholder: 'Registration ID' });
    const from = h('input', { type: 'date' }); const to = h('input', { type: 'date' });
    const box = h('div');
    const load = async () => {
      sessionStorage.setItem('mes.vetStatus', String(q.status));
      I.clear(box);
      let r: Row;
      try { r = await get(V + '/records', q); } catch (e) { box.appendChild(h('p', { class: 'err' }, errText(e))); return; }
      box.appendChild(table(recordCols(ctx.reload), r.rows as Row[], { empty: 'No health records match', onRow: (x) => { recordDetail(x.id, ctx.reload).catch((e) => toast(errText(e), 'bad')); } }));
      box.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
    };
    const apply = () => { q.type = type.value; q.status = status.value; q.animal = animal.value.trim(); q.from = from.value; q.to = to.value; q.page = 1; load(); };
    [type, status, from, to].forEach((x) => x.addEventListener('change', apply));
    animal.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    out.appendChild(panel('Health Records', 'file', h('div', null,
      h('div', { class: 'filters' }, fld('Type', type), fld('Status', status), fld('Animal', animal), fld('From', from), fld('To', to), btn('Search', 'search', apply, 'primary')),
      h('p', { class: 'muted', style: { marginTop: 0, fontSize: '12.5px' } }, `Diagnoses, treatments and causes of death are pending until a veterinarian other than the author approves them; a veterinarian’s own entry counts as approved. Active withdrawal periods and open quarantines block sale and slaughter. ${vetNote()}`),
      box), w() ? [btn('New record', 'plus', () => { recordChooser(meta, {}, ctx.reload); }, 'small primary')] : null));
    await load();
  }
  function recordCols(after: () => void): Column[] {
    return [
      { label: 'Code', render: (r) => h('b', null, r.code), nowrap: true },
      { label: 'Date', render: (r) => fmt.date(r.event_date), nowrap: true },
      { label: 'Type', render: (r) => recBadge(r.record_type) },
      { label: 'Animal / group / site', render: (r) => h('span', null, subjectCell(r), r.campaign ? h('div', { class: 'muted', style: { fontSize: '12px' } }, r.campaign) : null) },
      { label: 'Disease / diagnosis', render: whatCell },
      { label: 'Medicine & dose', render: medCell },
      { label: 'Withdrawal until', render: withdrawalCell, nowrap: true },
      { label: 'Status', render: (r) => st(r.status) },
      { label: 'Recorded / approved', render: (r) => `${r.recorded_by}${r.approved_by ? ' / ' + r.approved_by : ''}` },
      { label: '', render: (r) => (r.status === 'pending' && w() ? reviewBtns(`${REC_LABEL[r.record_type] || r.record_type} ${r.code}`, `${V}/records/${r.id}/review`, 'veterinary', after) : null) }];
  }
  async function recordDetail(id: number, after: () => void) {
    const r = await get(`${V}/records/${id}`);
    const d: Row = r.detail || {};
    const ref: { close: () => void } = { close: () => undefined };
    ref.close = modal({ title: `${REC_LABEL[r.record_type] || r.record_type} ${r.code}`, icon: 'file', wide: true, body: h('div', null,
      h('div', { class: 'grid g2' },
        h('dl', { class: 'kv' },
          h('dt', null, 'Type / status'), h('dd', null, recBadge(r.record_type), ' ', st(r.status)),
          h('dt', null, 'Date'), h('dd', null, fmt.date(r.event_date)),
          h('dt', null, 'Subject'), h('dd', null, r.reg_id || (r.group_code ? `Group ${r.group_code}` : r.unit_code ? `Site ${r.unit_code}` : '–'), r.campaign ? ` · campaign ${r.campaign}` : ''),
          h('dt', null, 'Disease'), h('dd', null, r.disease || '–'),
          h('dt', null, 'Diagnosis / measure'), h('dd', null, r.diagnosis || '–')),
        h('dl', { class: 'kv' },
          h('dt', null, 'Medicine / dose / route'), h('dd', null, medCell(r)),
          h('dt', null, 'Withdrawal'), h('dd', null, r.withdrawal_days ? `${r.withdrawal_days} days, until ` : '', withdrawalCell(r)),
          h('dt', null, 'Recorded'), h('dd', null, `${r.recorded_by}, ${fmt.dt(r.created_at)}`),
          h('dt', null, 'Review'), h('dd', null, r.approved_by ? `${r.approved_by}, ${fmt.dt(r.approved_at)}${r.review_note ? ' — ' + r.review_note : ''}` : r.status === 'pending' ? 'Awaiting a veterinarian' : '–'),
          h('dt', null, 'Details'), h('dd', null, Object.keys(d).length ? Object.keys(d).map((k) => `${k}: ${typeof d[k] === 'object' ? JSON.stringify(d[k]) : d[k]}`).join('; ') : '–'))),
      r.status === 'pending' && w() ? h('div', { style: { marginTop: '12px' } }, reviewBtns(`${REC_LABEL[r.record_type]} ${r.code}`, `${V}/records/${r.id}/review`, 'veterinary', after, () => ref.close())) : null) });
  }

  interface RecKind { id: string; type: string; label: string; text: string; target: 'animal' | 'group' | 'site' }
  const REC_KINDS: RecKind[] = [
    { id: 'vaccination', type: 'vaccination', label: 'Vaccination — one animal', text: 'Vaccine given to a single animal.', target: 'animal' },
    { id: 'campaign', type: 'vaccination', label: 'Vaccination campaign — whole group', text: 'One record per live animal of the group, under one campaign code.', target: 'group' },
    { id: 'treatment', type: 'treatment', label: 'Treatment', text: 'Medicine with dose, route and withdrawal period. Needs veterinary approval.', target: 'animal' },
    { id: 'diagnosis', type: 'diagnosis', label: 'Diagnosis', text: 'Disease or clinical finding. Needs veterinary approval.', target: 'animal' },
    { id: 'mortality', type: 'mortality', label: 'Mortality', text: 'Records the death (animal leaves inventory now); the cause needs veterinary approval.', target: 'animal' },
    { id: 'observation', type: 'observation', label: 'Observation', text: 'Clinical observation without a decision.', target: 'animal' },
    { id: 'biosecurity', type: 'biosecurity', label: 'Biosecurity measure', text: 'Disinfection, access control, pest control … for a site or group.', target: 'site' },
    { id: 'anti_epizootic', type: 'anti_epizootic', label: 'Anti-epizootic measure', text: 'Official disease-control measure for a site or group.', target: 'site' }];
  function recordChooser(meta: VetMeta, prefill: Row, after: () => void) {
    const kinds = REC_KINDS.filter((k) => !prefill.animal || k.target === 'animal');
    const close = modal({ title: prefill.animal ? `New health record — ${prefill.animal}` : 'New health record', icon: 'plus', body: h('div', { class: 'list-rows' }, kinds.map((k) => h('div', null,
      h('div', { class: 'grow' }, h('b', null, k.label), ' ', meta.needs_vet.indexOf(k.type) >= 0 ? badge('vet approval', 'warn') : null, h('div', { class: 'muted' }, k.text)),
      btn('Choose', null, () => { close(); recordForm(k, prefill, after).catch((e) => toast(errText(e), 'bad')); }, 'small primary')))) });
  }
  async function recordForm(k: RecKind, prefill: Row, after: () => void) {
    const [gs, us] = await Promise.all([groups(true), units(true)]);
    const gopts = gs.filter((g) => g.status === 'active').map((g) => ({ value: g.code, label: `${g.name} (${g.code}, ${g.animals} head)` }));
    const fields: IIMS.Field[] = [];
    if (k.target === 'animal') fields.push({ name: 'animal', label: 'Animal registration ID', required: true });
    if (k.target === 'group') fields.push({ name: 'group_code', label: 'Group', type: 'select', required: true, options: gopts });
    if (k.target === 'site') fields.push({ name: 'unit_code', label: 'Site (production unit)', type: 'select', required: true, options: us.map((u) => ({ value: u.unit_code, label: `${u.unit_code} — ${u.name}` })) },
      { name: 'group_code', label: 'Group (optional)', type: 'select', placeholder: '— whole site —', options: gopts });
    fields.push({ name: 'event_date', label: 'Date', type: 'date', required: true });
    const T = k.type;
    if (T === 'vaccination') fields.push({ name: 'disease', label: 'Against disease' }, { name: 'medicine', label: 'Vaccine', required: true }, { name: 'dose', label: 'Dose', placeholder: 'e.g. 2 ml' }, { name: 'route', label: 'Route', type: 'select', placeholder: '—', options: ['SC', 'IM', 'IN', 'oral', 'other'] }, { name: 'withdrawal_days', label: 'Withdrawal (days)', type: 'number', min: 0, max: 730, step: 1 });
    if (T === 'treatment') fields.push({ name: 'disease', label: 'Disease' }, { name: 'diagnosis', label: 'Diagnosis' }, { name: 'medicine', label: 'Medicine', required: true }, { name: 'dose', label: 'Dose', placeholder: 'e.g. 20 mg/kg' }, { name: 'route', label: 'Route', type: 'select', placeholder: '—', options: ['IM', 'IV', 'SC', 'oral', 'topical', 'intramammary', 'other'] }, { name: 'withdrawal_days', label: 'Withdrawal (days)', type: 'number', min: 0, max: 730, step: 1, help: 'Blocks sale and slaughter until the end date' });
    if (T === 'diagnosis') fields.push({ name: 'disease', label: 'Disease' }, { name: 'diagnosis', label: 'Diagnosis / finding', help: 'Give a disease or a description' });
    if (T === 'mortality') fields.push({ name: 'disease', label: 'Cause (disease)' }, { name: 'diagnosis', label: 'Cause (description)', help: 'Give the (suspected) cause' });
    if (T === 'observation') fields.push({ name: 'diagnosis', label: 'Finding' });
    if (T === 'biosecurity' || T === 'anti_epizootic') fields.push({ name: 'diagnosis', label: 'Measure', required: true, placeholder: 'e.g. Footbath and vehicle disinfection' }, { name: 'disease', label: 'Target disease' }, { name: 'medicine', label: 'Agent / product' }, { name: 'dose', label: 'Concentration / amount' });
    fields.push({ name: 'detail', label: 'Notes', type: 'textarea', full: true });
    const needsVet = (['treatment', 'diagnosis', 'mortality'] as string[]).indexOf(T) >= 0;
    formModal({
      title: k.label + (prefill.animal ? ` — ${prefill.animal}` : ''), icon: T === 'mortality' ? 'alert' : 'file', wide: true, danger: T === 'mortality',
      values: Object.assign({ event_date: I.today() }, prefill),
      intro: k.text + (needsVet ? (isVetUser() ? ' Your entry counts as approved (veterinary specialty).' : ' It stays pending until a veterinarian approves it.') : ''),
      fields, submitLabel: T === 'mortality' ? 'Record death' : 'Save record',
      onSubmit: async (v) => {
        const body: Row = Object.assign({ record_type: T }, v);
        if (T === 'diagnosis' || T === 'mortality') { if (!v.disease && !v.diagnosis) throw new Error('Give a disease or a description'); }
        const r = await call('POST', V + '/records', body);
        groupsCache = null; after(); return r;
      },
      success: (r) => (r.campaign ? `Campaign ${r.campaign}: ${r.animals} animal(s) vaccinated` : `Record ${r.code} saved${r.status === 'pending' ? ' — pending veterinary approval' : ''}${r.withdrawal_until ? `; withdrawal until ${r.withdrawal_until}` : ''}`)
    });
  }

  // ---------------------------------------------------------------- quarantine
  function quarantineForm(prefill: Row, after: () => void) {
    formModal({
      title: 'Start quarantine', icon: 'lock', values: Object.assign({ start_date: I.today() }, prefill),
      intro: 'An animal in quarantine cannot be sold or slaughtered. Release needs a veterinarian.',
      fields: [{ name: 'animal', label: 'Animal registration ID', required: true }, { name: 'start_date', label: 'Start date', type: 'date', required: true },
        { name: 'reason', label: 'Reason', required: true, full: true }, { name: 'location', label: 'Location / pen', full: true }],
      submitLabel: 'Start quarantine',
      onSubmit: async (v) => { const r = await call('POST', V + '/quarantines', v); after(); return r; },
      success: (r) => `${r.reg_id} is in quarantine`
    });
  }
  async function vetQuarantine(out: HTMLElement, ctx: TabCtx) {
    const all = await get<Row[]>(V + '/quarantines');
    const open = all.filter((q) => q.status === 'open'); const past = all.filter((q) => q.status !== 'open');
    const release = (q: Row) => formModal({
      title: `Release ${q.reg_id} from quarantine`, icon: 'check', values: { end_date: I.today() },
      intro: `In quarantine since ${fmt.date(q.start_date)} (${q.reason}). Only a veterinarian can release. ${vetNote()}`,
      fields: [{ name: 'end_date', label: 'End date', type: 'date', required: true }, { name: 'note', label: 'Release note', type: 'textarea', full: true }],
      submitLabel: 'Release',
      onSubmit: async (v) => { const r = await call('POST', `${V}/quarantines/${q.id}/release`, v); ctx.reload(); return r; },
      success: (r) => `${r.reg_id} released`
    });
    const animalLink = (q: Row) => h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); openCard(q.reg_id); } }, q.reg_id);
    out.appendChild(panel(`Open Quarantines (${open.length})`, 'lock', table([
      { label: 'Animal', render: animalLink, nowrap: true },
      { label: 'Group', key: 'group_code' },
      { label: 'Since', render: (q) => fmt.date(q.start_date), nowrap: true },
      { label: 'Days', render: (q) => fmt.num(daysBetween(q.start_date, I.today())), num: true },
      { label: 'Reason', key: 'reason' }, { label: 'Location', key: 'location' }, { label: 'Started by', key: 'started_by' },
      { label: '', render: (q) => (w() ? btn('Release', 'check', () => release(q), 'small primary') : null) }], open,
    { empty: 'No animal is in quarantine' }), w() ? [btn('Start quarantine', 'plus', () => quarantineForm({}, ctx.reload), 'small primary')] : null));
    out.appendChild(h('div', { class: 'mt' }, panel('Past Quarantines', 'clock', table([
      { label: 'Animal', render: animalLink, nowrap: true },
      { label: 'Period', render: (q) => `${fmt.date(q.start_date)} – ${fmt.date(q.end_date)}`, nowrap: true },
      { label: 'Days', render: (q) => (q.end_date ? fmt.num(daysBetween(q.start_date, q.end_date)) : '–'), num: true },
      { label: 'Reason', key: 'reason' }, { label: 'Location', key: 'location' },
      { label: 'Status', render: (q) => st(q.status) },
      { label: 'Released by', render: (q) => `${q.released_by || '–'}${q.release_note ? ': ' + q.release_note : ''}` }], past, { empty: 'No past quarantines' }))));
  }

  // ---------------------------------------------------------------- animal health card
  async function vetCard(out: HTMLElement, ctx: TabCtx, meta: VetMeta) {
    const input = h('input', { type: 'text', placeholder: 'Registration ID', style: { width: '260px' }, value: sessionStorage.getItem('mes.vetAnimal') || '' });
    const box = h('div');
    const show = () => { const v = input.value.trim(); if (!v) return; sessionStorage.setItem('mes.vetAnimal', v); load(v).catch((e) => { I.clear(box).appendChild(panel(null, null, h('p', { class: 'err' }, errText(e)))); }); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') show(); });
    out.appendChild(h('div', { class: 'filters' }, fld('Animal', input), btn('Show health card', 'search', show, 'primary')));
    out.appendChild(box);
    const load = async (ref: string) => {
      const d = await get(`${V}/animals/${encodeURIComponent(ref)}`);
      const a: Row = d.animal; const vitals: Row[] = d.vitals; const records: Row[] = d.records; const alerts: Row[] = d.alerts;
      const reload = () => { ctx.changed(); load(a.reg_id).catch((e) => toast(errText(e), 'bad')); };
      I.clear(box);
      const banners: HTMLElement[] = [];
      if (a.status !== 'active') banners.push(h('div', { class: 'note warn' }, h('b', null, `Animal is ${a.status}. `), 'No live assessment is made.'));
      if (d.withdrawal) banners.push(h('div', { class: 'note warn' }, h('b', null, `⚠ In withdrawal until ${fmt.date(d.withdrawal.withdrawal_until)} `), `(${d.withdrawal.medicine}, record ${d.withdrawal.code}). Sale and slaughter are blocked.`));
      if (d.quarantine) banners.push(h('div', { class: 'note warn' }, h('b', null, `⚠ In quarantine since ${fmt.date(d.quarantine.start_date)}: `), `${d.quarantine.reason}${d.quarantine.location ? ' · ' + d.quarantine.location : ''}. Sale and slaughter are blocked; a veterinarian must release it.`));
      const tools = w() && a.status === 'active' ? [btn('Add vital sign', 'thermo', () => vitalForm(a, meta, reload), 'small primary'), btn('New record', 'plus', () => recordChooser(meta, { animal: a.reg_id }, reload), 'small'),
        d.quarantine ? null : btn('Quarantine', 'lock', () => quarantineForm({ animal: a.reg_id }, reload), 'small')] : null;
      box.appendChild(panel(h('span', null, `${a.reg_id} `, h('span', { class: 'muted', style: { fontWeight: 400 } }, `${a.species} · ${fmt.sex(a.sex)} · ${a.group_code || '–'} · ${fmt.age(a.birth_date)}`), ' ', statusBadge(a.status)), 'heart',
        banners.length ? h('div', { style: { display: 'grid', gap: '8px' } }, banners) : h('p', { class: 'muted', style: { margin: 0 } }, 'No active withdrawal period and not in quarantine.'),
        [tools, h('a', { href: `#/registration/${a.id}`, style: { fontSize: '13px' } }, 'Registration →')]));
      const kinds = Object.keys(meta.vital_kinds).filter((k) => vitals.some((v) => v.kind === k));
      const charts = kinds.map((k, i) => {
        const vs = vitals.filter((v) => v.kind === k); const unit = meta.vital_kinds[k].unit;
        const series: IIMS.Series[] = [{ name: `${VITAL_LABEL[k] || k} (${unit})`, color: I.slot(i), values: vs.map((v) => Number(v.value)) }];
        const nt = meta.normal_temperature[a.species] || meta.normal_temperature.Other;
        if (k === 'body_temperature' && nt) series.push({ name: 'Normal upper limit', color: 'var(--axis)', values: vs.map(() => nt[1]) });
        return h('div', null, h('b', { style: { fontSize: '13px' } }, `${VITAL_LABEL[k] || k} (${vs.length} reading${vs.length > 1 ? 's' : ''})`),
          I.lines(vs.map((v) => fmt.dt(v.measured_at).slice(5, 16)), series, { zero: false, height: 150, title: VITAL_LABEL[k] || k, fmt: (x) => `${fmt.num(x, 1)} ${unit}` }));
      });
      box.appendChild(h('div', { class: 'grid g2 mt' },
        panel('Current Screen (live assessment)', 'brain', d.assessment ? screenView(d.assessment, meta) : h('div', { class: 'empty' }, 'No assessment for animals that are not active')),
        panel('Vital Signs (last 60 days)', 'activity', charts.length ? h('div', { style: { display: 'grid', gap: '14px' } }, charts) : h('div', { class: 'empty' }, 'No vital signs in the last 60 days. CPS devices forward body temperature, activity and intake automatically; add manual readings with “Add vital sign”.'))));
      box.appendChild(h('div', { class: 'mt' }, panel(`Health Records (${records.length})`, 'file', table(recordCols(reload).filter((c) => c.label !== 'Animal / group / site'), records.map((r) => Object.assign({ reg_id: a.reg_id }, r)),
        { empty: 'No health records', onRow: (x) => { recordDetail(x.id, reload).catch((e) => toast(errText(e), 'bad')); } }))));
      box.appendChild(h('div', { class: 'mt' }, panel('Screen History (latest 20)', 'alert', table([
        { label: 'Generated', render: (x) => fmt.dt(x.generated_at), nowrap: true },
        { label: 'Risk (range)', render: (x) => riskCell(x) },
        { label: 'Data quality', render: (x) => meterCell(x.data_quality) },
        { label: 'Decision', render: (x) => decisionBadge(x.decision) },
        { label: 'Top reason', render: (x) => ((x.reasons as Row[])[0] ? (x.reasons as Row[])[0].text : '–') },
        { label: 'Status', render: (x) => st(x.status) },
        { label: 'Reviewed', render: (x) => (x.reviewed_by ? `${x.reviewed_by}${x.review_note ? ': ' + x.review_note : ''}` : '–') }], alerts,
      { empty: 'No screen results stored for this animal', onRow: (x) => { alertDetail(x.id, meta, reload).catch((e) => toast(errText(e), 'bad')); } }))));
    };
    if (input.value) show(); else box.appendChild(panel(null, null, h('div', { class: 'empty' }, 'Enter a registration ID to show the animal’s health card.')));
  }
  function vitalForm(a: Row, meta: VetMeta, after: () => void) {
    const ks = Object.keys(meta.vital_kinds);
    const now = new Date(); const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    formModal({
      title: `Add vital sign — ${a.reg_id}`, icon: 'thermo', values: { kind: 'body_temperature', measured_at: local },
      intro: 'Manual reading. Implausible values are refused; the risk screen uses the latest 48 hours and the 7 days before.',
      fields: [{ name: 'kind', label: 'Vital sign', type: 'select', required: true, options: ks.map((k) => ({ value: k, label: `${VITAL_LABEL[k] || k} (${meta.vital_kinds[k].unit}, ${meta.vital_kinds[k].min}–${meta.vital_kinds[k].max})` })) },
        { name: 'value', label: 'Value', type: 'number', required: true, step: 'any' },
        { name: 'measured_at', label: 'Measured at', type: 'datetime-local', required: true }],
      submitLabel: 'Add reading',
      onSubmit: async (v) => { const r = await call('POST', V + '/vitals', { animal: a.reg_id, kind: v.kind, value: v.value, measured_at: new Date(String(v.measured_at)).toISOString() }); after(); return r; },
      success: (r) => `${VITAL_LABEL[r.kind] || r.kind}: ${r.value} ${r.unit} recorded`
    });
  }

  // ---------------------------------------------------------------- campaigns & reports
  async function vetReports(out: HTMLElement) {
    const s = await get(V + '/summary');
    const byType: Row[] = s.by_type_30d; const monthly: Row[] = s.monthly; const camps: Row[] = s.campaigns;
    const types = Object.keys(REC_LABEL);
    const months = Array.from(new Set(monthly.map((m) => m.month as string))).sort();
    const present = types.filter((t) => monthly.some((m) => m.record_type === t));
    const openCampaign = async (c: Row) => {
      const r = await get(V + '/records', { campaign: c.campaign, pageSize: 200 });
      modal({ title: `Campaign ${c.campaign} — ${c.medicine}`, icon: 'shield', wide: true, body: h('div', null,
        h('p', { class: 'muted', style: { marginTop: 0 } }, `Group ${c.group_code} · ${fmt.date(c.event_date)} · ${c.animals} animal(s)`),
        table([{ label: 'Code', key: 'code' }, { label: 'Animal', key: 'reg_id' }, { label: 'Dose', render: medCell }, { label: 'Withdrawal until', render: withdrawalCell }, { label: 'By', key: 'recorded_by' }], r.rows as Row[])) });
    };
    out.appendChild(h('div', { class: 'grid g2' },
      panel('Vaccination Campaigns', 'shield', table([
        { label: 'Campaign', render: (c) => h('b', null, c.campaign), nowrap: true },
        { label: 'Date', render: (c) => fmt.date(c.event_date), nowrap: true },
        { label: 'Vaccine', key: 'medicine' }, { label: 'Group', key: 'group_code' },
        { label: 'Animals', key: 'animals', num: true }], camps,
      { empty: 'No group vaccination campaigns yet', onRow: (c) => { openCampaign(c).catch((e) => toast(errText(e), 'bad')); } })),
      panel('Records by Type (last 30 days)', 'chart', byType.length ? I.bars(byType.map((r) => REC_LABEL[r.record_type] || r.record_type), [{ name: 'Records', color: 'var(--s1)', values: byType.map((r) => Number(r.n)) }], { title: 'Records by type, last 30 days' }) : h('div', { class: 'empty' }, 'No records in the last 30 days'))));
    out.appendChild(h('div', { class: 'mt' }, panel('Monthly Records by Type (12 months)', 'activity', months.length
      ? I.bars(months, present.map((t) => ({ name: REC_LABEL[t], color: I.slot(types.indexOf(t)), values: months.map((m) => { const x = monthly.find((y) => y.month === m && y.record_type === t); return x ? Number(x.n) : 0; }) })), { stacked: true, title: 'Monthly health records by type' })
      : h('div', { class: 'empty' }, 'No records in the last 12 months'))));
  }

  // ================================================================== Duplicates
  async function duplicates(el: HTMLElement) {
    el.appendChild(I.pageHead('alert', 'Duplicate Review', 'Possible duplicate registrations. Only a person decides; nothing is merged automatically.'));
    const tabs = h('div', { class: 'tabs' }); const out = h('div');
    const show = async (status: string) => {
      Array.from(tabs.children).forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.s === status));
      const rows = await get<Row[]>('/mes/duplicates', { status });
      I.clear(out).appendChild(table([
        { label: 'Flagged', render: (f) => fmt.dt(f.created_at), nowrap: true },
        { label: 'New record', render: (f) => h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); animalDetail(f.animal_id); } }, f.animal.reg_id) },
        { label: 'Possible duplicate of', render: (f) => h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); animalDetail(f.candidate_id); } }, f.candidate.reg_id) },
        { label: 'Reason', key: 'reason' },
        { label: 'Compare', render: (f) => `${f.animal.sex}/${f.candidate.sex} · ${f.animal.birth_date || '?'} vs ${f.candidate.birth_date || '?'} · ${f.animal.rfid || '–'} vs ${f.candidate.rfid || '–'}` },
        { label: status === 'open' ? 'Decision' : 'Resolution', render: (f) => (status === 'open' ? (sup() ? h('span', { style: { display: 'flex', gap: '6px' } }, btn('Distinct', null, () => resolve(f, 'distinct'), 'small'), btn('Merge…', null, () => resolve(f, 'merge'), 'small primary')) : h('span', { class: 'muted' }, 'Manager/Admin decides')) : h('span', null, statusBadge(f.status), ' ', f.resolved_by || '')) }], rows, { empty: status === 'open' ? 'No open duplicate flags' : 'Nothing here' }));
    };
    ['open', 'merged', 'distinct', 'superseded'].forEach((s) => tabs.appendChild(h('button', { 'data-s': s, onclick: () => show(s) }, s[0].toUpperCase() + s.slice(1))));
    el.appendChild(panel(null, null, h('div', null, tabs, out)));
    function resolve(f: Row, action: 'distinct' | 'merge') {
      if (action === 'distinct') {
        formModal({ title: 'Confirm distinct animals', fields: [{ name: 'note', label: 'Note', full: true }], submitLabel: 'Mark distinct', onSubmit: async (v) => { await api('POST', `/mes/duplicates/${f.id}/resolve`, { action, note: v.note }); show('open'); }, success: 'Marked as distinct' });
        return;
      }
      formModal({
        title: 'Merge duplicate records', icon: 'alert', danger: true,
        intro: 'Offspring, events and weights of the retired record are reassigned to the kept record first. The retired record is marked “merged”, not deleted. Inbreeding is recalculated for all affected descendants.',
        fields: [{ name: 'keep_id', label: 'Keep record', type: 'select', required: true, full: true, options: [{ value: f.candidate_id, label: `${f.candidate.reg_id} (older)` }, { value: f.animal_id, label: `${f.animal.reg_id} (newer)` }] }, { name: 'note', label: 'Justification', required: true, full: true }],
        submitLabel: 'Merge',
        onSubmit: async (v) => { const r = await api('POST', `/mes/duplicates/${f.id}/resolve`, { action, keep_id: Number(v.keep_id), note: v.note }); show('open'); return r; },
        success: (r) => `Merged. ${r.offspring_reassigned} offspring reassigned, ${r.recalculated} coefficients recalculated.`
      });
    }
    await show('open');
  }

  // ================================================================== Weight & conformation
  async function weights(el: HTMLElement) {
    el.appendChild(I.pageHead('scale', 'Weight & Conformation', 'Official weight records from CPS scales and manual entry'));
    const q = { page: 1, pageSize: 15 }; const out = h('div');
    const load = async () => {
      const r = await get('/mes/weights', q);
      I.clear(out).appendChild(table([{ label: 'Measured', render: (x) => fmt.dt(x.measured_at), nowrap: true }, { label: 'Animal', render: (x) => h('a', { href: `#/registration/${x.animal_id}` }, x.reg_id) },
        { label: 'Group', key: 'group_code' }, { label: 'Sex', render: (x) => fmt.sex(x.sex) }, { label: 'Weight (kg)', render: (x) => fmt.num(x.weight_kg, 1), num: true },
        { label: 'Previous (kg)', render: (x) => fmt.num(x.previous_kg, 1), num: true }, { label: 'ADG (kg/day)', render: (x) => fmt.num(x.adg, 2), num: true },
        { label: 'Source', render: (x) => badge(x.source === 'cps' ? 'CPS device' : 'Manual', x.source === 'cps' ? 'info' : 'idle') }, { label: 'Device', key: 'device_code' }], r.rows as Row[], { empty: 'No weights yet. CPS scale readings appear here automatically.' }));
      out.appendChild(pager(r.total, r.page, r.pageSize, (p) => { q.page = p; load(); }));
    };
    el.appendChild(panel('Measurement Records', 'scale', out));
    el.appendChild(h('div', { style: { marginTop: '16px' } }, I.planned('Conformation scoring & growth models', 'a later release', 'MES-07, VIS-02, VIS-03', ['Body dimensions and conformation scores', 'Gompertz / Richards / Logistic growth curves', 'Calibrated vision measurement'])));
    await load();
    I.on('mes.weight', () => load());
  }

  // ================================================================== Data transfer
  async function transfer(el: HTMLElement) {
    el.appendChild(I.pageHead('swap', 'Data Transfer', 'Signed offline packages to and from higher units (registration, culling and sales events)'));
    const [pk, keys, us] = await Promise.all([get<Row[]>('/mes/transfer/packages'), get('/mes/transfer/keys'), units(true)]);
    const exportPanel = w() ? panel('Export package', 'upload', h('div', null,
      h('p', { class: 'muted', style: { marginTop: 0 } }, 'Includes animals of the unit with events in the range, their parent links, and transfer/culling/sales events. Signed with this server’s key; optional passphrase encryption.'),
      btn('Create export…', 'download', () => formModal({
        title: 'Export transfer package', icon: 'upload', values: { date_from: I.today().slice(0, 4) + '-01-01', date_to: I.today() },
        fields: [{ name: 'source_unit', label: 'Source unit', type: 'select', required: true, options: us.map((u) => ({ value: u.unit_code, label: `${u.unit_code} — ${u.name}` })) }, { name: 'dest_unit', label: 'Destination (higher unit ID)', required: true },
          { name: 'date_from', label: 'From', type: 'date', required: true }, { name: 'date_to', label: 'To', type: 'date', required: true },
          { name: 'passphrase', label: 'Encryption passphrase (optional)', type: 'password', full: true, help: 'Share it with the receiving unit separately.' }],
        submitLabel: 'Export',
        onSubmit: async (v) => { const r = await api('POST', '/mes/transfer/export', v); I.download(r.filename, r.package); I.refresh(); return r; },
        success: 'Package exported and downloaded'
      }), 'primary'))) : null;
    const file = h('input', { type: 'file', accept: '.json,application/json' });
    const pass = h('input', { type: 'password', placeholder: 'Passphrase (if encrypted)' });
    const res = h('div');
    const doImport = async (trust: boolean) => {
      I.clear(res);
      const chosen = file.files && file.files[0];
      if (!chosen) { toast('Choose a package file', 'warn'); return; }
      let pkg: unknown; try { pkg = JSON.parse(await chosen.text()); } catch (_) { res.appendChild(h('p', { class: 'err' }, 'File is not valid JSON')); return; }
      try {
        const r = await api('POST', '/mes/transfer/import', { package: pkg, passphrase: pass.value || undefined, trust_signer: !!trust });
        if (r.status === 'already_imported') { res.appendChild(h('p', { class: 'note' }, 'This package was already imported. Nothing changed.')); return; }
        const rep = r.report;
        const conflicts: Row[] = rep.conflicts;
        res.appendChild(h('div', { class: 'note' }, `Imported: ${rep.inserted} new animals, ${rep.unchanged} unchanged, ${rep.events_added} events added (${rep.events_skipped} already present).`));
        if (conflicts.length) res.appendChild(h('div', { class: 'note warn', style: { marginTop: '8px' } }, h('b', null, `${conflicts.length} conflicting record(s) were NOT applied. `), 'Corrections need explicit approval (use Pedigree correction / Edit identity).',
          table([{ label: 'Reg. ID', key: 'reg_id' }, { label: 'Fields', render: (c) => c.fields.join(', ') }, { label: 'Incoming', render: (c) => JSON.stringify(c.incoming) }, { label: 'Current', render: (c) => JSON.stringify(c.current) }], conflicts)));
        if (rep.missing_parents.length) res.appendChild(h('p', { class: 'muted' }, `${rep.missing_parents.length} parent link(s) could not be resolved (parent not in this database).`));
        I.refresh();
      } catch (e) {
        const err = e as IIMS.ApiError;
        if (err.data && err.data.code === 'UNTRUSTED_SIGNER') {
          res.appendChild(h('div', { class: 'note warn' }, `Package signature is valid, but signer ${err.data.signer} is not trusted yet. Verify the fingerprint with the sending unit before trusting it. `,
            I.state.user!.role === 'Administrator' ? btn('Trust signer and import', 'shield', () => doImport(true), 'small primary') : 'An Administrator must approve it.'));
        } else res.appendChild(h('p', { class: 'err' }, err.message));
      }
    };
    const importPanel = w() ? panel('Import package', 'download', h('div', null,
      h('p', { class: 'muted', style: { marginTop: 0 } }, 'Checksum and signature are verified before anything is written. Re-importing the same package changes nothing; existing records are never overwritten.'),
      h('div', { class: 'filters' }, file, pass, btn('Verify & import', 'check', () => doImport(false), 'primary')), res)) : null;
    el.appendChild(h('div', { class: 'grid g2' }, exportPanel, importPanel));
    el.appendChild(h('div', { class: 'grid g-21 mt' },
      panel('Transfer log', 'log', table([{ label: 'Time', render: (p) => fmt.dt(p.created_at), nowrap: true }, { label: 'Direction', render: (p) => badge(p.direction, p.direction === 'export' ? 'info' : 'good') },
        { label: 'Source', key: 'source_unit' }, { label: 'Destination', key: 'dest_unit' }, { label: 'Period', render: (p) => `${p.date_from} – ${p.date_to}` }, { label: 'Records', key: 'record_count', num: true },
        { label: 'Encrypted', render: (p) => (p.encrypted ? 'Yes' : 'No') }, { label: 'Status', render: (p) => statusBadge(p.status) }, { label: 'By', key: 'username' }], pk, { empty: 'No transfers yet' })),
      panel('Signing keys', 'key', h('div', null, h('dl', { class: 'kv' }, h('dt', null, 'This server'), h('dd', { class: 'mono' }, keys.fingerprint)),
        btn('Copy public key', 'copy', () => { navigator.clipboard.writeText(keys.public_key).then(() => toast('Public key copied', 'good'), () => I.download('iims_transfer_public_key.pem', keys.public_key, 'text/plain')); }, 'small'),
        h('h3', { style: { fontSize: '13px', margin: '14px 0 6px' } }, 'Trusted units'),
        table([{ label: 'Label', key: 'label' }, { label: 'Fingerprint', render: (k) => h('span', { class: 'mono' }, k.fingerprint) }, { label: 'Added', render: (k) => fmt.date(k.added_at) }], keys.trusted as Row[], { empty: 'None yet' }),
        sup() ? h('div', { style: { marginTop: '8px' } }, btn('Add trusted key', 'plus', () => formModal({ title: 'Trust a unit’s public key', fields: [{ name: 'label', label: 'Label', required: true, full: true }, { name: 'public_key', label: 'PEM public key', type: 'textarea', required: true, full: true }], onSubmit: async (v) => { await api('POST', '/mes/transfer/keys/trust', v); I.refresh(); }, success: 'Key trusted' }), 'small')) : null))));
  }

  // ================================================================== Reports
  async function reports(el: HTMLElement) {
    el.appendChild(I.pageHead('chart', 'MES Reports', 'Exports of official records (CSV)'));
    const all = async (q: Record<string, string>): Promise<Row[]> => { const rows: Row[] = []; let page = 1; for (;;) { const r = await get('/mes/animals', Object.assign({ page, pageSize: 200 }, q)); rows.push.apply(rows, r.rows); if (rows.length >= r.total || !r.rows.length) break; page++; } return rows; };
    const from = h('input', { type: 'date', value: I.today().slice(0, 4) + '-01-01' }); const to = h('input', { type: 'date', value: I.today() });
    const items: [string, string, () => Promise<void>][] = [
      ['Animal register', 'All live and historical registrations with identity, parentage and status.', async () => I.csv('animal_register.csv', CSV_COLS, await all({}))],
      ['Live inventory', 'Active animals in production groups (pedigree-only ancestors excluded).', async () => I.csv('live_inventory.csv', CSV_COLS, await all({ status: 'active' }))],
      ['Pedigree-only ancestors', 'Ancestors held for genealogy, outside inventory.', async () => I.csv('pedigree_only.csv', CSV_COLS, await all({ pedigreeOnly: '1' }))],
      ['Inventory movement', 'Per-group registrations, transfers and exits for the chosen period.', async () => { const rows = await get<Row[]>('/mes/inventory', { from: from.value, to: to.value }); I.csv(`inventory_${from.value}_${to.value}.csv`, Object.keys(rows[0]).map((k) => ({ key: k, label: k })), rows); }],
      ['Inbreeding list', 'Live animals sorted by inbreeding coefficient.', async () => { const rows = (await all({ status: 'active' })).sort((a, b) => (b.inbreeding_f || 0) - (a.inbreeding_f || 0)); I.csv('inbreeding.csv', CSV_COLS, rows); }]];
    el.appendChild(h('div', { class: 'grid g-21' },
      panel('Report Exports', 'file', h('div', { class: 'list-rows' }, items.map((it) => h('div', null, h('div', { class: 'grow' }, h('b', null, it[0]), h('div', { class: 'muted' }, it[1])), btn('CSV', 'download', () => it[2]().catch((e: Error) => toast(e.message, 'bad')), 'small'))))),
      panel('Period (movement report)', 'clock', h('div', { class: 'filters' }, h('div', { class: 'field' }, h('label', null, 'From'), from), h('div', { class: 'field' }, h('label', null, 'To'), to)))));
    el.appendChild(h('div', { class: 'mt' }, I.planned('Reproduction, nutrition, health and quality-control reports', 'a later release', 'MES-09')));
  }

  I.boot({
    app: 'mes', system: 'MES', theme: 'mes', icon: 'cow', subtitle: 'Manufacturing Execution System', brandSub: 'Manufacturing Execution System',
    nav: [
      { id: 'dashboard', label: 'Dashboard', icon: 'home', render: dashboard },
      { id: 'registration', label: 'Livestock Registration', icon: 'tag', render: (el, p) => { const g = sessionStorage.getItem('mes.groupFilter'); sessionStorage.removeItem('mes.groupFilter'); return registration(el, p, g); } },
      { id: 'groups', label: 'Production Groups', icon: 'layers', render: groupsPage },
      { id: 'breeding', label: 'Breeding & Pairing', icon: 'heart', render: breeding },
      { id: 'pedigree', label: 'Pedigree', icon: 'tree', render: pedigreePage },
      { id: 'duplicates', label: 'Duplicate Review', icon: 'alert', render: duplicates },
      { id: 'feed', label: 'Feed & Nutrition', icon: 'feed', render: feedPage },
      { id: 'veterinary', label: 'Veterinary & Disease', icon: 'thermo', render: vetPage },
      { id: 'weights', label: 'Weight & Conformation', icon: 'scale', render: weights },
      { id: 'transfer', label: 'Data Transfer', icon: 'swap', render: transfer },
      { id: 'reports', label: 'Reports', icon: 'chart', render: reports },
      { id: 'units', label: 'Production Units', icon: 'building', render: unitsPage }
    ]
  });
})();
