// Offline higher-unit transfer packages (MES-08, XFR-01).
// Package = header + body; body checksum is SHA-256 of canonical JSON; the header
// (including checksum) is signed with this installation's Ed25519 key. Optional
// AES-256-GCM encryption with a passphrase (scrypt). Imports are idempotent and
// never overwrite existing records: differing records are reported as conflicts.
// The package format (keys, record type names) is independent of the SQL table names.
import crypto from 'crypto';
import { now, today, httpErr, requireFields, isDate, sha256, uuid, canonical } from '../../server/src/core/util';
import type { DomainDb, Row, Param } from '../../server/src/db';
import type { AuditFn } from '../../server/src/core/audit';
import type { Settings } from '../../server/src/core/settings';

const FORMAT = 'IIMS-XFR';
const SCHEMA_VERSION = 1;
const ANIMAL_FIELDS = ['reg_id', 'unit_code', 'reg_year', 'seq', 'individual_no', 'name', 'species', 'breed', 'strain', 'sex',
  'birth_date', 'entry_date', 'rfid', 'qr_code', 'visual_id', 'group_code', 'status', 'is_pedigree_only'] as const;
const COMPARE_FIELDS = ['unit_code', 'individual_no', 'species', 'breed', 'sex', 'birth_date', 'sire_reg_id', 'dam_reg_id'] as const;
const HEADER_FIELDS = ['format', 'schema_version', 'package_id', 'source_unit', 'dest_unit', 'date_from', 'date_to', 'created_at', 'created_by', 'record_counts', 'checksum'] as const;

// ------------------------------------------------------------ package format
export interface PackageAnimal {
  reg_id: string; unit_code: string; reg_year: number; seq: number; individual_no: string; name: string | null;
  species: string; breed: string; strain: string | null; sex: string; birth_date: string | null; entry_date: string | null;
  rfid: string | null; qr_code: string | null; visual_id: string | null; group_code: string | null; status: string;
  is_pedigree_only: number; sire_reg_id: string | null; dam_reg_id: string | null;
}
export interface PackageEvent {
  reg_id: string; event_type: string; event_date: string; from_group: string | null; to_group: string | null; detail: string | null;
}
export interface PackageBody { animals: PackageAnimal[]; events: PackageEvent[] }
export interface PackageHeader {
  format: string; schema_version: number; package_id: string; source_unit: string; dest_unit: string;
  date_from: string; date_to: string; created_at: string; created_by: string;
  record_counts: { animals: number; events: number }; checksum: string;
}
export interface SignedPackage extends PackageHeader {
  signer: { fingerprint: string; public_key: string };
  signature: string;
  body: PackageBody;
}
export interface EncryptedPackage {
  format: string; schema_version: number; package_id: string; kdf: 'scrypt'; cipher: 'aes-256-gcm';
  salt: string; iv: string; tag: string; ciphertext: string;
}
export interface TrustedKey { fingerprint: string; pem: string; label: string; added_at: string; added_by: string }
export interface KeyInfo { fingerprint: string; public_key: string | undefined; trusted: { fingerprint: string; label: string; added_at: string }[] }

export type ExportInput = { source_unit: string; dest_unit: string; date_from: string; date_to: string; passphrase?: string | null };
export interface ExportResult { filename: string; package: SignedPackage | EncryptedPackage }
export interface VerifyResult { pkg: SignedPackage; header: PackageHeader; signer: string; signerTrusted: boolean }
export interface ImportOptions { passphrase?: string | null; trust_signer?: boolean; dryRun?: boolean }
export interface ImportConflict { reg_id: string; fields: string[]; incoming: Record<string, unknown>; current: Record<string, unknown> }
export interface ImportReport {
  inserted: number; unchanged: number; conflicts: ImportConflict[]; events_added: number; events_skipped: number;
  missing_parents: ({ reg_id: string; sire: string } | { reg_id: string; dam: string })[]; units_created: string[];
}
export type ImportResult =
  | { status: 'already_imported'; package_id: string; detail: unknown }
  | { status: 'verified'; header: PackageHeader; signer: string }
  | { status: 'imported'; package_id: string; report: ImportReport };

export interface TransferDeps { db: DomainDb; settings: Settings; audit: AuditFn }

export function createTransfer({ db, settings, audit }: TransferDeps) {
  // ------------------------------------------------------------ keys
  async function ensureKeys(): Promise<void> {
    if (settings.get('transfer_private_key')) return;
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    await settings.set('transfer_private_key', privateKey);
    await settings.set('transfer_public_key', publicKey);
  }
  // ensureKeys() runs at start-up, so the own key pair is always present afterwards.
  const ownPublicKey = (): string => settings.get('transfer_public_key') as string;
  const fingerprint = (pem: string): string => sha256(pem.trim()).slice(0, 32);
  const trusted = (): TrustedKey[] => { try { return JSON.parse(settings.get('trusted_transfer_keys') || '[]'); } catch (_) { return []; } };
  function keyInfo(): KeyInfo {
    const pub = ownPublicKey();
    return { fingerprint: fingerprint(pub), public_key: pub, trusted: trusted().map((k) => ({ fingerprint: k.fingerprint, label: k.label, added_at: k.added_at })) };
  }
  async function trustKey(pem: string | null | undefined, label: string | null | undefined, user: string): Promise<string> {
    if (!pem || !/BEGIN PUBLIC KEY/.test(pem)) throw httpErr(400, 'Expected a PEM public key');
    crypto.createPublicKey(pem); // throws on malformed key
    const list = trusted();
    const fp = fingerprint(pem);
    if (!list.some((k) => k.fingerprint === fp)) list.push({ fingerprint: fp, pem: pem.trim(), label: label || fp, added_at: now(), added_by: user });
    await settings.set('trusted_transfer_keys', JSON.stringify(list));
    await audit({ module: 'MES', level: 'WARN', action: 'transfer.trust_key', username: user, entity: 'transfer_key', entityId: fp, detail: { label } });
    return fp;
  }

  // ------------------------------------------------------------ export
  async function exportPackage(b: ExportInput, user: string): Promise<ExportResult> {
    requireFields(b, ['source_unit', 'dest_unit', 'date_from', 'date_to']);
    if (!isDate(b.date_from) || !isDate(b.date_to) || b.date_from > b.date_to) throw httpErr(400, 'Invalid date range');
    const unit = await db.get('SELECT * FROM mes_production_units WHERE unit_code = ?', [b.source_unit]);
    if (!unit) throw httpErr(400, 'Unknown source production unit');

    // Registrations in range plus culling/sales/death/slaughter events in range for that unit.
    const events = await db.all(`SELECT e.*, a.reg_id FROM mes_animal_events e JOIN mes_animals a ON a.id = e.animal_id
      WHERE a.unit_code = ? AND e.event_date >= ? AND e.event_date <= ?
      AND e.event_type IN ('register','transfer','cull','death','slaughter','sale','cancel') ORDER BY e.id`,
    [b.source_unit, b.date_from, b.date_to]);
    const ids: number[] = Array.from(new Set(events.map((e) => e.animal_id)));
    const animals: PackageAnimal[] = [];
    for (const id of ids) {
      const a = await db.get('SELECT * FROM mes_animals WHERE id = ?', [id]);
      if (!a || a.status === 'merged') continue;
      const rec: Row = {};
      ANIMAL_FIELDS.forEach((f) => { rec[f] = a[f]; });
      rec.sire_reg_id = a.sire_id ? ((await db.get('SELECT reg_id FROM mes_animals WHERE id = ?', [a.sire_id])) as Row).reg_id : null;
      rec.dam_reg_id = a.dam_id ? ((await db.get('SELECT reg_id FROM mes_animals WHERE id = ?', [a.dam_id])) as Row).reg_id : null;
      animals.push(rec as PackageAnimal);
    }
    const body: PackageBody = {
      animals,
      events: events.map((e) => ({ reg_id: e.reg_id, event_type: e.event_type, event_date: e.event_date, from_group: e.from_group, to_group: e.to_group, detail: e.detail }))
    };
    const header: PackageHeader = {
      format: FORMAT, schema_version: SCHEMA_VERSION, package_id: uuid(), source_unit: b.source_unit, dest_unit: b.dest_unit,
      date_from: b.date_from, date_to: b.date_to, created_at: now(), created_by: user,
      record_counts: { animals: animals.length, events: body.events.length }, checksum: sha256(canonical(body))
    };
    const pub = ownPublicKey();
    const signature = crypto.sign(null, Buffer.from(canonical(header)), settings.get('transfer_private_key') as string).toString('base64');
    const signed: SignedPackage = Object.assign({}, header, { signer: { fingerprint: fingerprint(pub), public_key: pub }, signature, body });
    let pkg: SignedPackage | EncryptedPackage = signed;
    let encrypted = 0;
    if (b.passphrase) { pkg = encrypt(signed, b.passphrase); encrypted = 1; }

    await db.run(`INSERT INTO mes_transfer_packages (package_id, direction, source_unit, dest_unit, date_from, date_to, record_count, checksum, encrypted, status, detail, username, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [header.package_id, 'export', b.source_unit, b.dest_unit, b.date_from, b.date_to,
      animals.length + body.events.length, header.checksum, encrypted, 'exported', JSON.stringify(header.record_counts), user, now()]);
    await audit({ module: 'MES', action: 'transfer.export', username: user, entity: 'transfer_package', entityId: header.package_id, detail: header.record_counts });
    return { filename: `IIMS_XFR_${b.source_unit}_${b.date_from}_${b.date_to}_${header.package_id.slice(0, 8)}.json`, package: pkg };
  }

  function encrypt(pkg: SignedPackage, passphrase: string): EncryptedPackage {
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(passphrase, salt, 32);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(pkg), 'utf8'), c.final()]);
    return { format: FORMAT + '-ENC', schema_version: SCHEMA_VERSION, package_id: pkg.package_id, kdf: 'scrypt', cipher: 'aes-256-gcm',
      salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ciphertext: ct.toString('base64') };
  }

  function decrypt(enc: Row, passphrase: string | null | undefined): Row {
    if (!passphrase) throw httpErr(400, 'This package is encrypted; a passphrase is required');
    try {
      const key = crypto.scryptSync(passphrase, Buffer.from(enc.salt, 'base64'), 32);
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
      d.setAuthTag(Buffer.from(enc.tag, 'base64'));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(enc.ciphertext, 'base64')), d.final()]).toString('utf8'));
    } catch (_) { throw httpErr(400, 'Decryption failed: wrong passphrase or damaged package'); }
  }

  // ------------------------------------------------------------ verify / import
  /** `raw` is untrusted: a JSON string or an already-parsed object. */
  function verify(raw: unknown, passphrase?: string | null): VerifyResult {
    let pkg = (typeof raw === 'string' ? safeParse(raw) : raw) as Row | null | undefined;
    if (!pkg || typeof pkg !== 'object') throw httpErr(400, 'Not a JSON transfer package');
    if (pkg.format === FORMAT + '-ENC') pkg = decrypt(pkg, passphrase);
    if (pkg.format !== FORMAT) throw httpErr(400, `Unsupported package format: ${pkg.format}`);
    if (pkg.schema_version !== SCHEMA_VERSION) throw httpErr(400, `Unsupported schema version ${pkg.schema_version}`);
    if (!pkg.body || !Array.isArray(pkg.body.animals) || !Array.isArray(pkg.body.events)) throw httpErr(400, 'Package body is malformed');
    if (sha256(canonical(pkg.body)) !== pkg.checksum) throw httpErr(400, 'Checksum mismatch: package content was altered or damaged');
    const header: Row = {};
    HEADER_FIELDS.forEach((k) => { header[k] = (pkg as Row)[k]; });
    if (!pkg.signer || !pkg.signer.public_key || !pkg.signature) throw httpErr(400, 'Package is not signed');
    let ok = false;
    // crypto.verify returns a boolean at run time (@types/node 12 declares Buffer).
    try { ok = (crypto.verify(null, Buffer.from(canonical(header)), pkg.signer.public_key, Buffer.from(pkg.signature, 'base64')) as unknown) === true; } catch (_) { ok = false; }
    if (!ok) throw httpErr(400, 'Signature verification failed');
    const fp = fingerprint(pkg.signer.public_key);
    const own = fp === fingerprint(ownPublicKey());
    return { pkg: pkg as SignedPackage, header: header as PackageHeader, signer: fp, signerTrusted: own || trusted().some((k) => k.fingerprint === fp) };
  }

  async function importPackage(raw: unknown, opts: ImportOptions, user: string, isAdmin: boolean): Promise<ImportResult> {
    const { pkg, header, signer, signerTrusted } = verify(raw, opts.passphrase);
    if (!signerTrusted) {
      if (!(opts.trust_signer && isAdmin)) {
        throw httpErr(400, `Signer ${signer} is not trusted. An administrator must trust this unit's key before import.`, { code: 'UNTRUSTED_SIGNER', signer });
      }
      await trustKey(pkg.signer.public_key, `Unit ${header.source_unit}`, user);
    }
    const prior = await db.get("SELECT * FROM mes_transfer_packages WHERE package_id = ? AND direction = 'import'", [header.package_id]);
    if (prior && prior.status === 'imported') return { status: 'already_imported', package_id: header.package_id, detail: JSON.parse(prior.detail || '{}') };
    if (opts.dryRun) return { status: 'verified', header, signer };

    const report = await db.tx(async (t) => {
      const rep: ImportReport = { inserted: 0, unchanged: 0, conflicts: [], events_added: 0, events_skipped: 0, missing_parents: [], units_created: [] };
      // Insert parents before offspring when both are in the package.
      const byReg = new Map(pkg.body.animals.map((a): [string, PackageAnimal] => [a.reg_id, a]));
      const ordered: PackageAnimal[] = []; const seen = new Set<string>();
      const visit = (a: PackageAnimal, stack: Set<string>): void => {
        if (seen.has(a.reg_id)) return;
        if (stack.has(a.reg_id)) throw httpErr(400, `Pedigree cycle inside package at ${a.reg_id}`);
        stack.add(a.reg_id);
        [a.sire_reg_id, a.dam_reg_id].forEach((p) => { const parent = p ? byReg.get(p) : undefined; if (parent) visit(parent, stack); });
        stack.delete(a.reg_id); seen.add(a.reg_id); ordered.push(a);
      };
      pkg.body.animals.forEach((a) => visit(a, new Set()));

      for (const a of ordered) {
        if (!a.reg_id || !a.unit_code || !a.individual_no || !a.species || !a.breed || !['M', 'F'].includes(a.sex)) throw httpErr(400, `Invalid animal record ${a.reg_id || '?'}`);
        const existing = await t.get('SELECT * FROM mes_animals WHERE reg_id = ?', [a.reg_id]);
        const sire = a.sire_reg_id ? await t.get('SELECT id, sex FROM mes_animals WHERE reg_id = ?', [a.sire_reg_id]) : null;
        const dam = a.dam_reg_id ? await t.get('SELECT id, sex FROM mes_animals WHERE reg_id = ?', [a.dam_reg_id]) : null;
        if (existing) {
          const cur: Row = Object.assign({}, existing, {
            sire_reg_id: existing.sire_id ? ((await t.get('SELECT reg_id FROM mes_animals WHERE id = ?', [existing.sire_id])) as Row).reg_id : null,
            dam_reg_id: existing.dam_id ? ((await t.get('SELECT reg_id FROM mes_animals WHERE id = ?', [existing.dam_id])) as Row).reg_id : null
          });
          const diffs: string[] = COMPARE_FIELDS.filter((f) => (cur[f] || null) !== (a[f] || null));
          if (diffs.length) rep.conflicts.push({ reg_id: a.reg_id, fields: diffs, incoming: pick(a, diffs), current: pick(cur, diffs) });
          else rep.unchanged++;
          continue; // corrections require explicit approval: never overwrite
        }
        if (!(await t.get('SELECT id FROM mes_production_units WHERE unit_code = ?', [a.unit_code]))) {
          await t.run('INSERT INTO mes_production_units (unit_code, name, species, status, created_at) VALUES (?,?,?,?,?)', [a.unit_code, `Imported unit ${a.unit_code}`, a.species, 'active', now()]);
          rep.units_created.push(a.unit_code);
        }
        if (a.sire_reg_id && !sire) rep.missing_parents.push({ reg_id: a.reg_id, sire: a.sire_reg_id });
        if (a.dam_reg_id && !dam) rep.missing_parents.push({ reg_id: a.reg_id, dam: a.dam_reg_id });
        const ts = now();
        await t.run(`INSERT INTO mes_animals (reg_id, unit_code, reg_year, seq, individual_no, name, species, breed, strain, sex, birth_date, entry_date,
          sire_id, dam_id, rfid, qr_code, visual_id, group_code, status, is_pedigree_only, version, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [a.reg_id, a.unit_code, a.reg_year, a.seq, a.individual_no, a.name, a.species, a.breed, a.strain, a.sex, a.birth_date, a.entry_date,
          sire && sire.sex === 'M' ? sire.id : null, dam && dam.sex === 'F' ? dam.id : null, a.rfid, a.qr_code, a.visual_id, a.group_code,
          a.status === 'merged' ? 'active' : a.status || 'active', a.is_pedigree_only ? 1 : 0, 1, ts, ts]);
        rep.inserted++;
      }
      for (const e of pkg.body.events) {
        const an = await t.get('SELECT id FROM mes_animals WHERE reg_id = ?', [e.reg_id]);
        if (!an) { rep.events_skipped++; continue; }
        const dup = await t.get(`SELECT id FROM mes_animal_events WHERE animal_id = ? AND event_type = ? AND event_date = ?
          AND COALESCE(from_group,'') = ? AND COALESCE(to_group,'') = ?`, [an.id, e.event_type, e.event_date, e.from_group || '', e.to_group || '']);
        if (dup) { rep.events_skipped++; continue; }
        await t.run('INSERT INTO mes_animal_events (animal_id, event_type, event_date, from_group, to_group, detail, username, created_at) VALUES (?,?,?,?,?,?,?,?)',
          [an.id, e.event_type, e.event_date, e.from_group, e.to_group, JSON.stringify({ imported_from: header.package_id, source: safeParse(e.detail) }), user, now()]);
        rep.events_added++;
      }
      const values: Param[] = [header.source_unit, header.dest_unit, header.date_from, header.date_to,
        pkg.body.animals.length + pkg.body.events.length, header.checksum, opts.passphrase ? 1 : 0, 'imported', JSON.stringify(rep), user, now()];
      if (prior) await t.run('UPDATE mes_transfer_packages SET source_unit=?, dest_unit=?, date_from=?, date_to=?, record_count=?, checksum=?, encrypted=?, status=?, detail=?, username=?, created_at=? WHERE id = ?', values.concat([prior.id]));
      else await t.run(`INSERT INTO mes_transfer_packages (source_unit, dest_unit, date_from, date_to, record_count, checksum, encrypted, status, detail, username, created_at, package_id, direction)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, values.concat([header.package_id, 'import']));
      return rep;
    });
    await audit({ module: 'MES', action: 'transfer.import', username: user, entity: 'transfer_package', entityId: header.package_id, level: report.conflicts.length ? 'WARN' : 'INFO',
      detail: { inserted: report.inserted, unchanged: report.unchanged, conflicts: report.conflicts.length, events_added: report.events_added } });
    return { status: 'imported', package_id: header.package_id, report };
  }

  const listPackages = (): Promise<Row[]> => db.all('SELECT * FROM mes_transfer_packages ORDER BY id DESC LIMIT 200');

  return { ensureKeys, keyInfo, trustKey, exportPackage, verify, importPackage, listPackages };
}

export type Transfer = ReturnType<typeof createTransfer>;

function pick(o: Row, keys: string[]): Record<string, unknown> { const r: Record<string, unknown> = {}; keys.forEach((k) => { r[k] = o[k] == null ? null : o[k]; }); return r; }
function safeParse(s: unknown): unknown { if (typeof s !== 'string') return s; try { return JSON.parse(s); } catch (_) { return s; } }

export { today };
