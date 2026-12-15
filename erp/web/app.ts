/* ERP client: organization, farms, feed & material. Livestock numbers come from MES. */
(function () {
  'use strict';
  const I = IIMS;
  const { h, fmt, api, get, panel, kpi, table, btn, badge, statusBadge, formModal, toast } = I;
  type Row = IIMS.Row;
  type Field = IIMS.Field;
  /** An organization unit flattened from the tree, with its depth. */
  type OrgNode = Row & { depth: number };

  const GT = ['Seed Female', 'Seed Male', 'Candidate', 'Fattening', 'Nurturing', 'Young'];
  const gtColor = (t: string) => I.slot(Math.max(GT.indexOf(t), 0));
  const w = () => I.can('erp', 'write');
  const CAT_COLOR: Record<string, number> = { Concentrate: 0, Roughage: 2, 'By-product': 5, Additive: 3, Premix: 6, Medicine: 1, Material: 4 };

  // ================================================================== Dashboard
  async function dashboard(el: HTMLElement) {
    const d = await get('/erp/dashboard');
    const monthly: Row[] = d.monthly; const lowStock: Row[] = d.lowStock; const expired: Row[] = d.expired;
    el.appendChild(I.pageHead('chart', 'ERP Dashboard', 'Enterprise overview: livestock figures are read from MES official records'));
    el.appendChild(h('div', { class: 'kpis' },
      kpi('Total Livestock', fmt.num(d.livestock), 'cow', 'green'), kpi('Total Farms', fmt.num(d.farms), 'farm', 'blue'),
      kpi('Total Feed Stock', `${fmt.num(d.feedTonnes, 1)} t`, 'feed', 'purple'), kpi('Stock Value', fmt.money(d.stockValue), 'dollar', 'amber'),
      kpi('Low-stock Items', fmt.num(lowStock.length), 'alert', 'red')));
    const months: string[] = Array.from(new Set(monthly.map((m) => m.month as string))).sort();
    const reg = months.map((m) => monthly.filter((x) => x.month === m && x.event_type === 'register').reduce((a, x) => a + x.n, 0));
    const exits = months.map((m) => monthly.filter((x) => x.month === m && ['cull', 'death', 'slaughter', 'sale'].includes(x.event_type)).reduce((a, x) => a + x.n, 0));
    el.appendChild(h('div', { class: 'grid g3' },
      panel('Livestock Intake vs Exits (6 months)', 'chart', months.length ? I.bars(months, [{ name: 'Registered', color: 'var(--s1)', values: reg }, { name: 'Exits (cull/death/slaughter/sale)', color: 'var(--s2)', values: exits }]) : h('div', { class: 'empty' }, 'No MES events yet')),
      panel('Livestock by Group', 'layers', I.donut(GT.map((t) => ({ label: t, value: d.byGroupType[t] || 0, color: gtColor(t) })), fmt.num(d.livestock), 'Head')),
      panel('Quick Actions', 'activity', h('div', { class: 'list-rows' },
        w() ? h('div', null, btn('Add Feed Stock', 'feed', () => I.go('feed'), 'primary')) : null,
        h('div', null, btn('Organization', 'users', () => I.go('organization'))),
        h('div', null, btn('Farms', 'farm', () => I.go('farms'))),
        h('div', null, h('a', { class: 'btn', href: '/mes/' }, I.icon('cow', 16), 'Open MES'))))));
    const alerts: [string, string][] = [];
    lowStock.forEach((i) => alerts.push(['warn', `Low stock: ${i.name} (${fmt.num(i.qty)} ${i.unit}, reorder at ${fmt.num(i.reorder)})`]));
    expired.forEach((i) => alerts.push(['bad', `Expired: ${i.name} (${i.expiry})`]));
    if (d.openDuplicates) alerts.push(['warn', `${d.openDuplicates} possible duplicate registration(s) awaiting review in MES`]);
    el.appendChild(h('div', { class: 'grid g3 mt' },
      panel('Feed & Material Summary', 'box', h('div', { class: 'list-rows' },
        h('div', null, I.icon('feed'), h('span', { class: 'grow' }, 'Feed stock'), h('b', null, `${fmt.num(d.feedTonnes, 1)} t`)),
        h('div', null, I.icon('heart'), h('span', { class: 'grow' }, 'Medicine stock'), h('b', null, `${fmt.num(d.medicineKg, 1)} kg`)),
        h('div', null, I.icon('box'), h('span', { class: 'grow' }, 'Material items'), h('b', null, fmt.num(d.materialItems))))),
      panel('Livestock by Farm', 'farm', table([{ label: 'Farm', key: 'farm' }, { label: 'Unit', key: 'unit_code' }, { label: 'Head', render: (r) => fmt.num(r.n), num: true }], d.byFarm as Row[], { empty: 'No livestock registered' })),
      panel('Key Alerts', 'alert', alerts.length ? h('div', { class: 'list-rows' }, alerts.map((a) => h('div', null, badge(a[0] === 'bad' ? 'Critical' : 'Warning', a[0]), h('span', { class: 'grow' }, a[1])))) : h('div', { class: 'empty' }, '✓ No alerts'))));
  }

  // ================================================================== Organization
  async function organization(el: HTMLElement, params: string[]) {
    const [tree, meta] = await Promise.all([get<Row[]>('/erp/org'), get('/erp/meta')]);
    const flat: OrgNode[] = []; const walk = (n: Row, depth: number) => { flat.push(Object.assign(n, { depth })); (n.children as Row[]).forEach((c) => walk(c, depth + 1)); }; tree.forEach((n) => walk(n, 0));
    const sel = flat.find((n) => String(n.id) === params[0]) || flat[0];
    el.appendChild(I.pageHead('users', 'Organization Management', 'Units, regional offices and farms',
      w() ? [btn('Add Organization', 'plus', () => orgForm(null, flat, meta, sel), 'primary'), sel ? btn('Edit', 'edit', () => orgForm(sel, flat, meta)) : null,
        sel ? btn('Delete', 'trash', async () => { if (await I.confirm('Delete unit', `Delete ${sel.name}? Units with sub-units or farms cannot be deleted.`, 'Delete', true)) { await api('DELETE', `/erp/org/${sel.id}`).then(() => { toast('Deleted', 'good'); I.go('organization'); }, (e: Error) => toast(e.message, 'bad')); } }) : null] : null));
    const treeEl = h('div', { class: 'list-rows' }, flat.length ? flat.map((n) => h('div', { style: { paddingLeft: 8 + n.depth * 20 + 'px' } },
      h('a', { href: `#/organization/${n.id}`, style: { fontWeight: n === sel ? 700 : 400, textDecoration: 'none' } }, I.icon(n.unit_type === 'Farm' ? 'farm' : 'building', 16), ' ', n.name),
      n.farms.length ? h('span', { class: 'muted', style: { fontSize: '12px' } }, `${n.farms.length} farm(s)`) : null)) : h('div', { class: 'empty' }, 'No organization units yet'));
    const info = sel ? h('div', null,
      h('dl', { class: 'kv' }, h('dt', null, 'Code'), h('dd', null, sel.code), h('dt', null, 'Name'), h('dd', null, sel.name), h('dt', null, 'Type'), h('dd', null, sel.unit_type),
        h('dt', null, 'Parent'), h('dd', null, (flat.find((x) => x.id === sel.parent_id) || ({} as Row)).name || '–'), h('dt', null, 'Contact'), h('dd', null, sel.contact || '–'),
        h('dt', null, 'Phone'), h('dd', null, sel.phone || '–'), h('dt', null, 'Email'), h('dd', null, sel.email || '–'), h('dt', null, 'Address'), h('dd', null, sel.address || '–'),
        h('dt', null, 'Status'), h('dd', null, statusBadge(sel.status)), h('dt', null, 'Description'), h('dd', null, sel.description || '–')),
      h('h3', { style: { fontSize: '14px', margin: '18px 0 8px' } }, `Subordinate Units (${sel.children.length})`),
      table([{ label: 'Unit', render: (c) => h('a', { href: `#/organization/${c.id}` }, c.name) }, { label: 'Type', key: 'unit_type' }, { label: 'Contact', key: 'contact' }, { label: 'Phone', key: 'phone' }, { label: 'Status', render: (c) => statusBadge(c.status) }], sel.children as Row[], { empty: 'None' }),
      h('h3', { style: { fontSize: '14px', margin: '18px 0 8px' } }, `Farms (${sel.farms.length})`),
      table([{ label: 'Farm', render: (f) => h('a', { href: `#/farms/${f.id}` }, f.name) }, { label: 'Code', key: 'code' }, { label: 'Type', key: 'farm_type' }, { label: 'Status', render: (f) => statusBadge(f.status) }], sel.farms as Row[], { empty: 'None' })) : h('div', { class: 'empty' }, 'Create the enterprise unit first.');
    el.appendChild(h('div', { class: 'grid g-12' }, panel('Structure', 'building', treeEl), panel('Organization Information', 'file', info)));
  }
  function orgForm(u: OrgNode | null, flat: OrgNode[], meta: Row, parent?: OrgNode) {
    formModal({
      title: u ? `Edit ${u.name}` : 'Add organization unit', icon: 'building', values: u || { unit_type: flat.length ? 'Department' : 'Enterprise', parent_id: parent ? parent.id : '' },
      fields: [{ name: 'code', label: 'Code', required: true }, { name: 'name', label: 'Name', required: true }, { name: 'unit_type', label: 'Type', type: 'select', required: true, options: meta.unitTypes },
        { name: 'parent_id', label: 'Parent unit', type: 'select', placeholder: '— top level —', options: flat.filter((x) => !u || x.id !== u.id).map((x) => ({ value: x.id, label: '  '.repeat(x.depth) + x.name })) },
        { name: 'contact', label: 'Contact person' }, { name: 'phone', label: 'Phone' }, { name: 'email', label: 'Email' }, { name: 'address', label: 'Address' },
        { name: 'status', label: 'Status', type: 'select', options: ['active', 'inactive'] }, { name: 'description', label: 'Description', type: 'textarea', full: true }],
      onSubmit: async (v) => { const r = u ? await api('PUT', `/erp/org/${u.id}`, v) : await api('POST', '/erp/org', v); I.go('organization/' + r.id); },
      success: 'Saved'
    });
  }

  // ================================================================== Farms
  async function farms(el: HTMLElement, params: string[]) {
    const list = await get<Row[]>('/erp/farms');
    const sel = params[0] ? await get('/erp/farms/' + params[0]) : list[0] ? await get('/erp/farms/' + list[0].id) : null;
    el.appendChild(I.pageHead('farm', 'Farm Management', 'Facilities, capacity and live population (from MES)',
      w() ? [btn('Add Farm', 'plus', () => farmForm(null), 'primary'), sel ? btn('Edit', 'edit', () => farmForm(sel)) : null,
        sel ? btn('Delete', 'trash', async () => { if (await I.confirm('Delete farm', `Delete ${sel.name}?`, 'Delete', true)) { await api('DELETE', `/erp/farms/${sel.id}`); toast('Deleted', 'good'); I.go('farms'); } }) : null] : null));
    const listEl = table([{ label: 'Farm', render: (f) => h('a', { href: `#/farms/${f.id}`, style: { fontWeight: sel && f.id === sel.id ? 700 : 400 } }, f.name) }, { label: 'Type', key: 'farm_type' }, { label: 'Head', render: (f) => (f.livestock == null ? '–' : fmt.num(f.livestock)), num: true }], list, { empty: 'No farms yet' });
    let detail = h('div', { class: 'empty' }, 'Select or add a farm');
    if (sel) {
      const by: Row[] = sel.byGroup || [];
      const util: number | null = sel.capacity ? sel.livestock / sel.capacity : null;
      detail = h('div', null,
        h('dl', { class: 'kv' }, h('dt', null, 'Farm ID'), h('dd', null, sel.code), h('dt', null, 'Type'), h('dd', null, sel.farm_type || '–'), h('dt', null, 'Belongs to'), h('dd', null, sel.org_name || '–'),
          h('dt', null, 'Manager'), h('dd', null, `${sel.manager || '–'} ${sel.phone ? '· ' + sel.phone : ''}`), h('dt', null, 'Address'), h('dd', null, sel.address || '–'),
          h('dt', null, 'Area'), h('dd', null, sel.area_ha != null ? `${fmt.num(sel.area_ha, 1)} ha` : '–'), h('dt', null, 'Capacity'), h('dd', null, sel.capacity != null ? `${fmt.num(sel.capacity)} head` : '–'),
          h('dt', null, 'MES production unit'), h('dd', null, sel.production_unit_code || h('span', { class: 'muted' }, 'not linked: livestock figures unavailable')), h('dt', null, 'Status'), h('dd', null, statusBadge(sel.status))),
        h('div', { class: 'kpis mt' }, kpi('Current Livestock', fmt.num(sel.livestock), 'cow', 'green'), GT.slice(0, 2).concat(['Fattening']).map((t, i) => kpi(t, fmt.num((by.find((x) => x.group_type === t) || ({} as Row)).n || 0), 'layers', ['purple', 'blue', 'amber'][i])),
          kpi('Capacity Used', util == null ? '–' : fmt.pct(util), 'farm', util != null && util > 0.95 ? 'red' : 'teal')),
        sel.livestock ? I.donut(by.map((x) => ({ label: x.group_type, value: x.n, color: gtColor(x.group_type) })), fmt.num(sel.livestock), 'Head') : null);
    }
    el.appendChild(h('div', { class: 'grid g-12' }, panel('Farms', 'farm', listEl), panel(sel ? `Farm Information — ${sel.name}` : 'Farm Information', 'file', detail)));
  }
  async function farmForm(f: Row | null) {
    const [tree, punits] = await Promise.all([get<Row[]>('/erp/org'), get<Row[]>('/erp/production-units')]);
    const flat: { id: number; name: string }[] = []; const walk = (n: Row, d: number) => { flat.push({ id: n.id, name: '  '.repeat(d) + n.name }); (n.children as Row[]).forEach((c) => walk(c, d + 1)); }; tree.forEach((n) => walk(n, 0));
    formModal({
      title: f ? `Edit ${f.name}` : 'Add farm', icon: 'farm', wide: true, values: f || { status: 'active' },
      fields: [{ name: 'code', label: 'Farm ID', required: true }, { name: 'name', label: 'Name', required: true },
        { name: 'org_unit_id', label: 'Belongs to', type: 'select', placeholder: '—', options: flat.map((x) => ({ value: x.id, label: x.name })) },
        { name: 'farm_type', label: 'Farm type', type: 'select', placeholder: '—', options: ['Dairy', 'Beef Production', 'Breeding', 'Fattening', 'Mixed', 'Other'] },
        { name: 'production_unit_code', label: 'MES production unit', type: 'select', placeholder: '— not linked —', options: punits.map((u) => ({ value: u.unit_code, label: `${u.unit_code} — ${u.name}` })), help: 'Links the farm to MES livestock records' },
        { name: 'manager', label: 'Manager' }, { name: 'phone', label: 'Phone' }, { name: 'email', label: 'Email' }, { name: 'address', label: 'Address' },
        { name: 'area_ha', label: 'Area (ha)', type: 'number', min: 0, step: '0.1' }, { name: 'capacity', label: 'Capacity (head)', type: 'number', min: 0 },
        { name: 'status', label: 'Status', type: 'select', options: ['active', 'inactive'] }, { name: 'description', label: 'Description', type: 'textarea', full: true }],
      onSubmit: async (v) => { const r = f ? await api('PUT', `/erp/farms/${f.id}`, v) : await api('POST', '/erp/farms', v); I.go('farms/' + r.id); },
      success: 'Farm saved'
    });
  }

  // ================================================================== Livestock overview
  async function livestock(el: HTMLElement) {
    const d = await get('/erp/dashboard');
    const byFarm: Row[] = d.byFarm;
    el.appendChild(I.pageHead('cow', 'Livestock Overview', 'Read-only view of MES official records'));
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total Livestock', fmt.num(d.livestock), 'cow', 'green'),
      GT.map((t, i) => kpi(t, fmt.num(d.byGroupType[t] || 0), 'layers', ['blue', 'teal', 'purple', 'amber', 'green', 'pink'][i]))));
    const total: number = d.livestock || 0;
    el.appendChild(h('div', { class: 'grid g3' },
      panel('Livestock by Production Group', 'layers', I.donut(GT.map((t) => ({ label: t, value: d.byGroupType[t] || 0, color: gtColor(t) })), fmt.num(total), 'Head')),
      panel('Livestock by Species', 'cow', table([{ label: 'Species', key: 'species' }, { label: 'Head', render: (r) => fmt.num(r.n), num: true }, { label: 'Share', render: (r) => fmt.pct(total ? r.n / total : 0), num: true }], d.bySpecies as Row[], { empty: 'No livestock' })),
      panel('Distribution by Farm', 'farm', byFarm.length ? h('div', { class: 'list-rows' }, byFarm.map((f) => h('div', null, h('span', { style: { width: '40%' } }, f.farm),
        h('div', { class: 'meter grow' }, h('i', { style: { width: (total ? (f.n / total) * 100 : 0) + '%' } })), h('span', { class: 'num', style: { width: '90px', textAlign: 'right' } }, `${fmt.num(f.n)} (${fmt.pct(total ? f.n / total : 0)})`)))) : h('div', { class: 'empty' }, 'No livestock'))));
    el.appendChild(h('div', { class: 'mt' }, I.planned('Population and production forecasts', 'Phase 3', 'ERP-03, AI-01')));
  }

  // ================================================================== Feed & material
  async function feed(el: HTMLElement) {
    const [items, meta] = await Promise.all([get<Row[]>('/erp/items'), get('/erp/meta')]);
    el.appendChild(I.pageHead('box', 'Feed & Material Management', 'Stock, lots, expiry and movements', w() ? [btn('Add Item', 'plus', () => itemForm(null, meta), 'primary')] : null));
    const feedItems = items.filter((i) => !['Medicine', 'Material'].includes(i.category));
    const tonnes = feedItems.reduce((a, i) => a + (i.unit === 't' ? i.stock_qty : i.unit === 'kg' ? i.stock_qty / 1000 : 0), 0);
    el.appendChild(h('div', { class: 'kpis' }, kpi('Total Feed Stock', `${fmt.num(tonnes, 1)} t`, 'feed', 'green'),
      kpi('Medicine Items', fmt.num(items.filter((i) => i.category === 'Medicine').length), 'heart', 'blue'),
      kpi('Material Items', fmt.num(items.filter((i) => i.category === 'Material').length), 'box', 'purple'),
      kpi('Total Value', fmt.money(items.reduce((a, i) => a + i.value, 0)), 'dollar', 'amber'),
      kpi('Below Reorder Level', fmt.num(items.filter((i) => i.low).length), 'alert', 'red')));
    const byCat = (meta.feedCategories as string[]).filter((c) => !['Medicine', 'Material'].includes(c)).map((c) => ({ label: c, value: Math.round(feedItems.filter((i) => i.category === c).reduce((a, i) => a + (i.unit === 't' ? i.stock_qty : i.unit === 'kg' ? i.stock_qty / 1000 : 0), 0) * 10) / 10, color: I.slot(CAT_COLOR[c]) }));
    const q = h('input', { type: 'search', placeholder: 'Search by name or code' });
    const listEl = h('div');
    const render = (rows: Row[]) => I.clear(listEl).appendChild(table([
      { label: 'Code', key: 'code' }, { label: 'Name', render: (i) => h('b', null, i.name) }, { label: 'Category', key: 'category' }, { label: 'Unit', key: 'unit' },
      { label: 'Stock', render: (i) => fmt.num(i.stock_qty, 2), num: true }, { label: 'Unit price', render: (i) => fmt.money(i.unit_price), num: true }, { label: 'Value', render: (i) => fmt.money(i.value), num: true },
      { label: 'Lot / expiry', render: (i) => `${i.lot || '–'} / ${i.expiry || '–'}` },
      { label: 'Status', render: (i) => (i.expired ? badge('Expired', 'bad') : i.low ? badge('Low stock', 'warn') : statusBadge(i.status)) },
      { label: '', render: (i) => h('span', { style: { display: 'flex', gap: '4px' } }, w() ? h('button', { class: 'icon-btn', title: 'Stock movement', onclick: () => moveForm(i) }, I.icon('swap', 16)) : null,
        h('button', { class: 'icon-btn', title: 'Movements', onclick: () => movements(i) }, I.icon('log', 16)), w() ? h('button', { class: 'icon-btn', title: 'Edit', onclick: () => itemForm(i, meta) }, I.icon('edit', 16)) : null) }], rows, { empty: 'No items' }));
    q.addEventListener('input', () => { const t = q.value.toLowerCase(); render(items.filter((i) => !t || i.name.toLowerCase().includes(t) || i.code.toLowerCase().includes(t))); });
    render(items);
    el.appendChild(h('div', { class: 'grid g-12' }, panel('Feed Stock by Category (t)', 'chart', I.donut(byCat, fmt.num(tonnes, 1) + ' t', 'Total')),
      panel('Stock Details', 'log', h('div', null, h('div', { class: 'filters' }, q, btn('Export CSV', 'download', () => I.csv('stock.csv', ['code', 'name', 'category', 'unit', 'stock_qty', 'unit_price', 'value', 'reorder_level', 'lot', 'expiry'].map((k) => ({ key: k, label: k })), items))), listEl))));
    el.appendChild(h('div', { class: 'mt' }, I.planned('Feed formulation, prescriptions and demand prediction', 'Phase 2–3', 'ERP-04, NUT-02, AI-01')));
  }
  function itemForm(i: Row | null, meta: Row) {
    const fields: (Field | null)[] = [{ name: 'code', label: 'Item code', required: true }, { name: 'name', label: 'Item name', required: true },
      { name: 'category', label: 'Category', type: 'select', required: true, options: meta.feedCategories }, { name: 'unit', label: 'Unit', type: 'select', required: true, options: ['t', 'kg', 'L', 'dose', 'pcs'] },
      i ? null : { name: 'stock_qty', label: 'Opening stock', type: 'number', min: 0, step: 'any' },
      { name: 'unit_price', label: 'Unit price ($)', type: 'number', min: 0, step: '0.01' }, { name: 'reorder_level', label: 'Reorder level', type: 'number', min: 0, step: 'any' },
      { name: 'lot', label: 'Lot' }, { name: 'expiry', label: 'Expiry', type: 'date' }];
    formModal({
      title: i ? `Edit ${i.name}` : 'Add item', icon: 'box', values: i || { unit: 't', category: 'Concentrate' },
      intro: i ? 'Stock quantity changes go through stock movements so the ledger stays complete.' : null,
      fields: fields.filter((f): f is Field => !!f),
      onSubmit: async (v) => { if (i) await api('PUT', `/erp/items/${i.id}`, v); else await api('POST', '/erp/items', v); I.refresh(); },
      success: 'Item saved'
    });
  }
  function moveForm(i: Row) {
    formModal({
      title: `Stock movement — ${i.name}`, icon: 'swap', intro: `Current balance: ${fmt.num(i.stock_qty, 2)} ${i.unit}. Adjustments may be negative.`,
      values: { kind: 'receipt' },
      fields: [{ name: 'kind', label: 'Type', type: 'select', required: true, options: [{ value: 'receipt', label: 'Receipt (in)' }, { value: 'issue', label: 'Issue (out)' }, { value: 'adjustment', label: 'Adjustment (±)' }] },
        { name: 'qty', label: `Quantity (${i.unit})`, type: 'number', required: true, step: 'any' }, { name: 'ref', label: 'Reference (PO, delivery note…)' }, { name: 'note', label: 'Note' }],
      onSubmit: async (v) => { await api('POST', `/erp/items/${i.id}/movements`, v); I.refresh(); },
      success: 'Movement recorded'
    });
  }
  async function movements(i: Row) {
    const rows = await get<Row[]>(`/erp/items/${i.id}/movements`);
    I.modal({ title: `Movements — ${i.name}`, icon: 'log', wide: true, body: table([{ label: 'Time', render: (m) => fmt.dt(m.ts) }, { label: 'Type', key: 'kind' }, { label: 'Qty', render: (m) => (m.qty > 0 ? '+' : '') + fmt.num(m.qty, 3), num: true }, { label: 'Balance', render: (m) => fmt.num(m.balance_after, 3), num: true }, { label: 'Ref', key: 'ref' }, { label: 'Note', key: 'note' }, { label: 'By', key: 'username' }], rows, { empty: 'No movements' }) });
  }

  const plannedPage = (title: string, iconName: string, phase: string, refs: string, items: string[]) => (el: HTMLElement) => { el.appendChild(I.pageHead(iconName, title)); el.appendChild(I.planned(title, phase, refs, items)); };

  I.boot({
    app: 'erp', system: 'ERP', theme: 'erp', icon: 'building', subtitle: 'Enterprise Resource Planning', brandSub: 'Enterprise Resource Planning',
    nav: [
      { id: 'dashboard', label: 'Dashboard', icon: 'home', render: dashboard },
      { id: 'organization', label: 'Organization', icon: 'users', render: organization },
      { id: 'farms', label: 'Farm Management', icon: 'farm', render: farms },
      { id: 'livestock', label: 'Livestock Overview', icon: 'cow', render: livestock },
      { id: 'feed', label: 'Feed & Material', icon: 'box', render: feed },
      { id: 'procurement', label: 'Procurement', icon: 'cart', tag: 'P2+', render: plannedPage('Procurement', 'cart', 'a later phase', 'ERP-05', ['Purchase orders, receiving and suppliers', 'Receipts post stock movements to Feed & Material']) },
      { id: 'sales', label: 'Sales & Marketing', icon: 'bag', tag: 'P2+', render: plannedPage('Sales & Marketing', 'bag', 'a later phase', 'ERP-06', ['Sales orders linked to MES sale events', 'Pricing and profitability']) },
      { id: 'finance', label: 'Finance & Accounting', icon: 'dollar', tag: 'P2+', render: plannedPage('Finance & Accounting', 'dollar', 'a later phase', 'ERP-07', ['Financial records and production costs', 'Anomaly detection']) },
      { id: 'hr', label: 'Human Resources', icon: 'users', tag: 'P2+', render: plannedPage('Human Resources', 'users', 'a later phase', 'ERP-08', ['Staff, assignments and scheduling']) },
      { id: 'reports', label: 'Reports', icon: 'file', tag: 'P2+', render: plannedPage('ERP Reports', 'file', 'a later phase', 'ERP-09', ['Local business intelligence and approved report export']) }
    ]
  });
})();
