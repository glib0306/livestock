// Loads DEMONSTRATION data (fictitious units, farms, animals and devices) so the
// screens can be reviewed. Goes through the same service functions as the API, so
// every business rule and audit entry applies. Run on an empty database only.
//   npm run seed            (refuses if animals already exist)
//   npm run seed -- --force (adds demo data anyway)
import config from '../src/config';
import { createApp } from '../src/app';
import type { Row } from '../src/db';
import type { RegisterInput } from '../../mes/api/service';
import type { SessionUser } from '../src/core/auth';

const U = 'seed-demo';
let rnd = 42;
const rand = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd / 2147483648; };
const pick = <T>(a: T[]): T => a[Math.floor(rand() * a.length)];
const daysAgo = (n: number): string => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

(async () => {
  const s = await createApp(Object.assign({}, config), { quiet: true });
  const { mes, cps, erp, nutrition, genetics, mating, health, repro } = s.ctx;
  if (s.initialAdmin) console.log(`Administrator created: admin / ${s.initialAdmin.password} (change at first login)`);
  const existing = (await mes.listAnimals({ pageSize: 1, pedigreeOnly: 'any' })).total;
  if (existing && !process.argv.includes('--force')) { console.log(`MES already has ${existing} animals; not seeding. Use --force to add demo data anyway.`); process.exit(0); }

  // ---------------------------------------------------------------- ERP
  const ent = (await erp.saveOrg(null, { code: 'ORG-0001', name: 'Livestock Enterprise (demo)', unit_type: 'Enterprise', contact: 'Demo Contact', address: '100 Farm Road', description: 'Head enterprise for livestock production and management.' }, U))!;
  await erp.saveOrg(null, { code: 'ORG-0002', name: 'Head Office', unit_type: 'Department', parent_id: ent.id }, U);
  const north = (await erp.saveOrg(null, { code: 'ORG-0003', name: 'Regional Office – North', unit_type: 'Regional Office', parent_id: ent.id }, U))!;
  const south = (await erp.saveOrg(null, { code: 'ORG-0004', name: 'Regional Office – South', unit_type: 'Regional Office', parent_id: ent.id }, U))!;

  // ---------------------------------------------------------------- MES units (fictitious licence numbers)
  await mes.createUnit({ unit_code: '025983460', name: 'Farm B (Beef)', species: 'Cattle' }, U);
  await mes.createUnit({ unit_code: '025983461', name: 'Farm C (Breeding)', species: 'Cattle' }, U);
  await erp.saveFarm(null, { code: 'FARM-002', name: 'Farm B (Beef)', org_unit_id: north.id, farm_type: 'Beef Production', manager: 'Farm Manager B', area_ha: 120.5, capacity: 400, production_unit_code: '025983460', description: 'Beef cattle production farm.' }, U);
  await erp.saveFarm(null, { code: 'FARM-003', name: 'Farm C (Breeding)', org_unit_id: south.id, farm_type: 'Breeding', manager: 'Farm Manager C', area_ha: 86, capacity: 250, production_unit_code: '025983461' }, U);

  // ---------------------------------------------------------------- feed & material
  const items = [['FI-001', 'Corn Grain', 'Concentrate', 't', 260, 260, 40], ['FI-002', 'Soybean Meal', 'Concentrate', 't', 120, 540, 30], ['FI-003', 'Alfalfa Hay', 'Roughage', 't', 350, 120, 50],
    ['FI-004', 'Wheat Bran', 'By-product', 't', 22, 180, 25], ['AD-001', 'Vitamin Premix', 'Premix', 'kg', 80, 8.5, 20], ['AD-002', 'Limestone', 'Additive', 't', 6, 60, 2],
    ['MD-001', 'FMD Vaccine', 'Medicine', 'dose', 300, 1.2, 100], ['MT-001', 'Ear Tags (RFID)', 'Material', 'pcs', 420, 0.9, 100]];
  for (const i of items) await erp.saveItem(null, { code: i[0], name: i[1], category: i[2], unit: i[3], stock_qty: i[4], unit_price: i[5], reorder_level: i[6], lot: 'L2026-01', expiry: i[2] === 'Medicine' ? daysAgo(-200) : null }, U);

  // ---------------------------------------------------------------- animals with a real multi-generation pedigree
  const reg = async (b: Partial<RegisterInput> & Record<string, unknown>): Promise<Row> => (await mes.register(Object.assign({ species: 'Cattle', breed: 'Angus', strain: 'Angus' }, b) as RegisterInput, U)).animal!;
  let n = 100;
  const next = () => String(++n);
  // Pedigree-only ancestors (G4) registered with their original numbers.
  const anc: Row[] = [];
  for (let i = 0; i < 8; i++) anc.push(await reg({ unit_code: '025983461', individual_no: next(), sex: i % 2 ? 'F' : 'M', birth_date: `201${2 + (i % 2)}-0${1 + i % 8}-15`, is_pedigree_only: 1, external_reg_id: `HB-ANG-${1000 + i}` }));
  // Founders / G3 in Farm C, then breeding stock and offspring.
  const g3: Row[] = [];
  for (let i = 0; i < 4; i++) g3.push(await reg({ unit_code: '025983461', individual_no: next(), sex: i % 2 ? 'F' : 'M', birth_date: `2016-0${2 + i}-10`, sire_id: anc[i * 2].id, dam_id: anc[i * 2 + 1].id, is_pedigree_only: 1, reg_date: '2016-06-01' }));
  const sires: Row[] = []; const dams: Row[] = [];
  for (let i = 0; i < 4; i++) sires.push(await reg({ unit_code: '025983461', individual_no: next(), sex: 'M', birth_date: `2019-0${1 + i}-20`, sire_id: g3[0].id, dam_id: g3[1].id, group_code: 'PG-SM-001', rfid: `RF-SM-${i + 1}`, reg_date: '2019-08-01' }));
  for (let i = 0; i < 14; i++) dams.push(await reg({ unit_code: '025983461', individual_no: next(), sex: 'F', birth_date: `2019-${String(1 + (i % 12)).padStart(2, '0')}-05`, sire_id: g3[2].id, dam_id: i % 3 ? g3[3].id : g3[1].id, group_code: 'PG-SF-001', rfid: `RF-SF-${i + 1}`, reg_date: '2019-12-01' }));
  // Offspring born over the last ~3 years in Farm B; a few related matings to show inbreeding.
  const kids: Row[] = [];
  for (let i = 0; i < 90; i++) {
    const sex = rand() < 0.5 ? 'M' : 'F';
    const ageDays = 60 + Math.floor(rand() * 900);
    const grp = ageDays < 200 ? 'PG-YG-001' : ageDays < 420 ? 'PG-NT-001' : ageDays < 600 && sex === 'F' ? 'PG-CD-001' : 'PG-FT-001';
    kids.push(await reg({ unit_code: '025983460', individual_no: next(), sex, birth_date: daysAgo(ageDays), entry_date: daysAgo(ageDays - 1), reg_date: daysAgo(Math.max(ageDays - 3, 0)), sire_id: pick(sires).id, dam_id: pick(dams).id, group_code: grp, rfid: `RF-${String(n).padStart(5, '0')}`, name: i < 10 ? pick(['Bora', 'Miro', 'Luma', 'Reno', 'Tana', 'Kimo', 'Zena', 'Beto', 'Nara', 'Poro']) : null }));
  }
  // Events: transfers, culls, sales, deaths across the past months.
  const live = kids.filter((k) => k.group_code === 'PG-FT-001');
  for (let i = 0; i < 14; i++) await mes.applyEvent(live[i].id, { event_type: 'sale', event_date: daysAgo(5 + i * 9), buyer: 'Demo Buyer', price: 1200 + i * 10 }, U);
  for (let i = 14; i < 18; i++) await mes.applyEvent(live[i].id, { event_type: 'cull', event_date: daysAgo(10 + i * 5), cause: 'Low growth' }, U);
  await mes.applyEvent(live[18].id, { event_type: 'death', event_date: daysAgo(33), cause: 'Pneumonia' }, U);
  const nurt = kids.filter((k) => k.group_code === 'PG-NT-001');
  for (let i = 0; i < Math.min(8, nurt.length); i++) await mes.applyEvent(nurt[i].id, { event_type: 'transfer', to_group: 'PG-FT-001', event_date: daysAgo(3 + i * 12) }, U);
  // A deliberate possible duplicate for the review queue.
  await reg({ unit_code: '025983460', individual_no: kids[20].individual_no, sex: kids[20].sex, birth_date: kids[20].birth_date, group_code: kids[20].group_code });

  // ---------------------------------------------------------------- CPS devices and readings
  const devs = [['DEV-RFID-001', 'RFID Reader #1', 'RFID', 'TCP/IP', '192.168.1.101:502', 'Barn A - Entrance'], ['DEV-WEI-001', 'Weighing Scale #1', 'Weighing', 'RS232', 'COM3', 'Barn A'],
    ['DEV-WEI-002', 'Weighing Scale #2', 'Weighing', 'Modbus TCP', '192.168.1.112:502', 'Barn B'], ['DEV-FEE-001', 'Auto Feeder #1', 'Feeding', 'Modbus TCP', '192.168.1.103:502', 'Barn B'],
    ['DEV-TH-001', 'Env Sensor #1', 'Environment', 'MQTT', '192.168.1.104', 'Barn A'], ['DEV-CAM-001', 'Camera #1', 'Camera', 'TCP/IP', '192.168.1.105:554', 'Barn A - Entrance']];
  for (const d of devs) await cps.createDevice({ device_code: d[0], name: d[1], category: d[2], protocol: d[3], address: d[4], location: d[5], calibrated_at: daysAgo(40) }, U);
  // Historic weights over the last 6 months for growth curves.
  const weighed = kids.filter((k) => k.status === 'active').slice(0, 40);
  for (const k of weighed) {
    const age = (Date.now() - new Date(k.birth_date).getTime()) / 86400000;
    for (let m = 5; m >= 0; m--) {
      const a = age - m * 30; if (a < 20) continue;
      const kg = Math.round((40 + a * (0.85 + rand() * 0.25)) * 10) / 10;
      const at = new Date(Date.now() - m * 30 * 86400000 - Math.floor(rand() * 8) * 3600000).toISOString();
      await cps.ingest({ event_uid: `seed-${k.reg_id}-${m}`, device_code: pick(['DEV-WEI-001', 'DEV-WEI-002']), data_type: 'weight', value: kg, animal_rfid: k.rfid, captured_at: at }, 'seed');
    }
  }
  const t = Date.now();
  for (let i = 0; i < 30; i++) {
    const at = new Date(t - i * 900000).toISOString();
    await cps.ingest({ event_uid: `seed-env-${i}`, device_code: 'DEV-TH-001', data_type: 'temperature', value: Math.round((18 + rand() * 6) * 10) / 10, captured_at: at }, 'seed');
    await cps.ingest({ event_uid: `seed-hum-${i}`, device_code: 'DEV-TH-001', data_type: 'humidity', value: Math.round(55 + rand() * 20), captured_at: at }, 'seed');
    await cps.ingest({ event_uid: `seed-rfid-${i}`, device_code: 'DEV-RFID-001', data_type: 'animal_id', value: pick(kids).rfid, captured_at: at }, 'seed');
    if (i % 3 === 0) await cps.ingest({ event_uid: `seed-feed-${i}`, device_code: 'DEV-FEE-001', data_type: 'feed_amount', value: Math.round(200 + rand() * 900), captured_at: at }, 'seed');
  }
  await cps.ingest({ event_uid: 'seed-unknown-tag', device_code: 'DEV-WEI-001', data_type: 'weight', value: 455.5, animal_rfid: 'RF-UNKNOWN-9', captured_at: new Date().toISOString() }, 'seed');
  let r;
  do { r = await cps.forwardPending(500); } while (!r.skipped && r.processed);

  // ---------------------------------------------------------------- nutrition (Phase 2)
  // Typical book values for illustration (DM basis); review before real use.
  const feeds = [
    { code: 'CORN', name: 'Corn grain', category: 'Concentrate', dm_pct: 88, price_per_kg: 0.26, max_inclusion_pct: 80, composition: { NEm: 2.24, NEg: 1.55, CP: 9.4, NDF: 9.5, ADF: 3.4, EE: 4.2, Ca: 0.03, P: 0.3 } },
    { code: 'SBM', name: 'Soybean meal', category: 'Protein', dm_pct: 89, price_per_kg: 0.54, max_inclusion_pct: 30, composition: { NEm: 2.07, NEg: 1.4, CP: 49.9, NDF: 10, ADF: 6, EE: 1.6, Ca: 0.4, P: 0.71 } },
    { code: 'HAY', name: 'Alfalfa hay', category: 'Roughage', dm_pct: 90, price_per_kg: 0.12, max_inclusion_pct: 100, composition: { NEm: 1.24, NEg: 0.68, CP: 18, NDF: 45, ADF: 35, EE: 2.5, Ca: 1.4, P: 0.26 } },
    { code: 'CSIL', name: 'Corn silage', category: 'Silage', dm_pct: 35, price_per_kg: 0.045, max_inclusion_pct: 70, composition: { NEm: 1.6, NEg: 1.02, CP: 8.1, NDF: 45, ADF: 28, EE: 3.1, Ca: 0.25, P: 0.22 } },
    { code: 'WBRAN', name: 'Wheat bran', category: 'By-product', dm_pct: 89, price_per_kg: 0.18, max_inclusion_pct: 25, composition: { NEm: 1.67, NEg: 1.07, CP: 17.4, NDF: 42.5, ADF: 15, EE: 4.3, Ca: 0.13, P: 1.18 } },
    { code: 'LIME', name: 'Limestone', category: 'Mineral', dm_pct: 99, price_per_kg: 0.06, max_inclusion_pct: 2, composition: { NEm: 0, NEg: 0, CP: 0, NDF: 0, EE: 0, Ca: 38, P: 0.02 } },
    { code: 'DCP', name: 'Dicalcium phosphate', category: 'Mineral', dm_pct: 97, price_per_kg: 0.8, max_inclusion_pct: 2, composition: { NEm: 0, NEg: 0, CP: 0, NDF: 0, EE: 0, Ca: 22, P: 19.3 } }
  ];
  const ingIds: number[] = [];
  for (const fd of feeds) {
    try { ingIds.push((await nutrition.saveIngredient(null, fd, U)).id); } catch (e) { console.log(`Ingredient ${fd.code} skipped: ${(e as Error).message}`); }
  }
  const reqm = await nutrition.saveRequirement({ name: 'Fattening steers 350 kg, 1.3 kg/d', standard: 'NASEM-BEEF-2016/growing-v1', target_type: 'group', target_code: 'PG-FT-001',
    inputs: { body_weight_kg: 350, adg_kg: 1.3, final_weight_kg: 600, intact_male: 0 } }, U);
  const run = await nutrition.formulate({ name: 'Fattening ration', requirement_id: reqm.id, ingredient_ids: ingIds, bounds: { NDF: { min: 20, max: 40 }, EE: { max: 6 } } }, U);
  if (run.status === 'optimal') await nutrition.createPrescription({ run_id: run.id, target_type: 'group', target_code: 'PG-FT-001', start_date: daysAgo(-1), batches_per_day: 2 }, U);
  else console.log(`Demo formulation is ${run.status}; no prescription created.`);

  // ---------------------------------------------------------------- genetics and mating (Phase 2)
  // Simulated weaning weights with a sire effect, ADG from the weighings above, then BLUP.
  const sireEffect = new Map(sires.map((x, i): [number, number] => [x.id, [12, -6, 4, -10][i]]));
  const kidRows = await Promise.all(kids.map((k) => mes.getAnimal(k.id)));
  for (const k of kidRows) {
    if (!k || !k.birth_date) continue;
    const at = new Date(new Date(k.birth_date).getTime() + 200 * 86400000).toISOString().slice(0, 10);
    if (at > daysAgo(0)) continue;
    const g = rand() * 2 - 1 + rand() * 2 - 1 + rand() * 2 - 1;
    const v = Math.round((215 + (k.sex === 'M' ? 15 : 0) + (sireEffect.get(k.sire_id) || 0) + g * 14) * 10) / 10;
    await genetics.addPhenotype({ animal: k.id, trait: 'weaning_weight', value: v, measured_at: at, contemporary_group: `${k.sex}|${at.slice(0, 4)}` }, U);
  }
  await genetics.deriveAdg({ min_days: 60 }, U);
  await genetics.evaluate({ trait: 'weaning_weight' }, U);
  try { await genetics.evaluate({ trait: 'adg' }, U); } catch (e) { console.log(`ADG evaluation skipped: ${(e as Error).message}`); }
  const ix = await genetics.saveIndex(null, { code: 'GROWTH', name: 'Growth index', species: 'Cattle', weights: { weaning_weight: 1, adg: 40 }, objective: 'Heavier calves at weaning and faster gain (demo weights).' }, U);
  await genetics.setDefect({ animal: sires[1].id, defect: 'AM', status: 'carrier', tested_at: daysAgo(400) }, U);
  for (const d of dams.slice(0, 3)) await genetics.setDefect({ animal: d.id, defect: 'AM', status: 'carrier', tested_at: daysAgo(380) }, U);
  for (const d of dams.slice(3, 6)) await genetics.setDefect({ animal: d.id, defect: 'AM', status: 'clear', tested_at: daysAgo(380) }, U);
  await mes.applyEvent(sires[3].id, { event_type: 'cull', event_date: daysAgo(90), cause: 'Age' }, U);
  await genetics.addSemen({ sire: sires[3].id, batch: 'SM4-2024', doses: 6, cost_per_dose: 25, storage: 'Tank 1', collected_at: daysAgo(500) }, U);
  await genetics.addSemen({ sire: sires[0].id, batch: 'SM1-2025', doses: 10, cost_per_dose: 18, storage: 'Tank 1', collected_at: daysAgo(200) }, U);
  await mating.plan({ name: 'Spring breeding (demo)', species: 'Cattle', dam_group: 'PG-SF-001', index_id: ix.id, sire_capacity: 5, max_offspring_f: 0.0625 }, U);

  // ---------------------------------------------------------------- reproduction (MES-03)
  // Recent services of the Seed Females that are not yet calved; one repeat; checks.
  const liveSires = sires.slice(0, 3);
  for (let i = 0; i < 8; i++) {
    const d = dams[i + 3];
    try {
      const ai = i % 4 === 3; // AI uses the stored semen of sire 1
      const m = await repro.addMating({ dam: d.id, sire: ai ? sires[0].id : liveSires[i % 3].id, mating_date: daysAgo(60 + i * 9), method: ai ? 'ai' : 'natural', technician: 'Demo technician' }, U);
      if (i === 2) await repro.addMating({ dam: d.id, sire: liveSires[(i + 1) % 3].id, mating_date: daysAgo(60 + i * 9 - 21) }, U);
      else if (i < 6) await repro.addCheck(m.id, { result: i === 5 ? 'open' : 'pregnant', check_date: daysAgo(20), method: 'ultrasound' }, U);
    } catch (e) { console.log(`Mating skipped: ${(e as Error).message}`); }
  }
  // An older service with a calving: the calf is registered with sire, dam and birth weight.
  try {
    await repro.addMating({ dam: dams[12].id, sire: sires[2].id, mating_date: daysAgo(285) }, U);
    await repro.addBirth({ dam: dams[12].id, outcome: 'birth', birth_date: daysAgo(2), calving_ease: 1, offspring: [{ individual_no: next(), sex: 'F', birth_weight: 34, rfid: 'RF-NEW-1' }] }, U);
  } catch (e) { console.log(`Birth skipped: ${(e as Error).message}`); }

  // ---------------------------------------------------------------- veterinary (MES-06)
  const vet = { id: 0, username: 'seed-vet', full_name: 'Demo Veterinarian', role: 'Manager', status: 'active', must_change_password: false, last_login: null, created_at: '', locked_until: null, specialties: ['veterinary'], sessionId: 0 } as SessionUser;
  const tech = Object.assign({}, vet, { username: U, full_name: 'Demo Operator', role: 'Operator', specialties: [] }) as SessionUser;
  await health.addRecord({ record_type: 'vaccination', group_code: 'PG-FT-001', event_date: daysAgo(20), medicine: 'FMD vaccine (demo)', dose: '2 ml', route: 'IM' }, tech);
  await health.addRecord({ record_type: 'vaccination', group_code: 'PG-NT-001', event_date: daysAgo(14), medicine: 'Clostridial 7-way (demo)', dose: '5 ml', route: 'SC', withdrawal_days: 21 }, tech);
  const activeKids = (await Promise.all(kids.map((k) => mes.getAnimal(k.id)))).filter((k): k is Row => !!k && k.status === 'active');
  await health.addRecord({ record_type: 'treatment', animal: activeKids[0].id, event_date: daysAgo(3), disease: 'Bovine respiratory disease', medicine: 'Oxytetracycline (demo)', dose: '20 mg/kg', route: 'IM', withdrawal_days: 28 }, tech);
  await health.addRecord({ record_type: 'diagnosis', animal: activeKids[1].id, event_date: daysAgo(1), disease: 'Foot rot', diagnosis: 'Lame left hind, swelling between claws' }, vet);
  await health.addRecord({ record_type: 'biosecurity', unit_code: '025983460', event_date: daysAgo(7), diagnosis: 'Footbaths renewed; visitor log checked' }, tech);
  await health.addRecord({ record_type: 'anti_epizootic', unit_code: '025983461', event_date: daysAgo(30), diagnosis: 'Regional FMD surveillance sampling (demo)' }, tech);
  await health.startQuarantine({ animal: activeKids[2].id, reason: 'Purchased animal: 21-day isolation', location: 'Isolation pen 1' }, tech);
  // Vital signs through CPS: a bolus thermometer and feeder readings for tagged animals.
  await cps.createDevice({ device_code: 'DEV-MED-001', name: 'Rumen bolus reader', category: 'Medical', protocol: 'Bluetooth', location: 'Barn A' }, U);
  const vitalKids = activeKids.filter((k) => k.rfid).slice(3, 9);
  for (const [i, k] of vitalKids.entries()) {
    for (let d = 8; d >= 0; d--) {
      const sick = i === 0 && d <= 1;
      const at = new Date(Date.now() - d * 86400000 - 3 * 3600000).toISOString();
      await cps.ingest({ event_uid: `seed-bt-${k.reg_id}-${d}`, device_code: 'DEV-MED-001', data_type: 'temperature', value: Math.round(((sick ? 40.6 : 38.6) + rand() * 0.4) * 10) / 10, animal_rfid: k.rfid, captured_at: at }, 'seed');
      await cps.ingest({ event_uid: `seed-in-${k.reg_id}-${d}`, device_code: 'DEV-FEE-001', data_type: 'feed_amount', value: Math.round(((sick ? 6 : 9.5) + rand()) * 10) / 10, animal_rfid: k.rfid, captured_at: at }, 'seed');
    }
  }
  if (vitalKids[1]) await cps.ingest({ event_uid: 'seed-bt-faulty', device_code: 'DEV-MED-001', data_type: 'temperature', value: 46.8, animal_rfid: vitalKids[1].rfid, captured_at: new Date().toISOString() }, 'seed');
  do { r = await cps.forwardPending(500); } while (!r.skipped && r.processed);
  await health.scan({}, U);

  const sum = await mes.summary();
  console.log(`Demo data loaded: ${sum.live} live animals, ${sum.pedigreeOnly} pedigree-only ancestors, ${sum.openDuplicates} open duplicate flag(s), ${devs.length} devices, ${ingIds.length} feed ingredients, a ration and a mating plan.`);
  await s.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
