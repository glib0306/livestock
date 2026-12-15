import type { EventEmitter } from 'events';
import type { Request } from 'express';
import { now } from './util';
import type { Queryable } from '../db';

export interface AuditEntry {
  module: string;
  action: string;
  username?: string | null;
  entity?: string | null;
  entityId?: string | number | null;
  detail?: unknown;
  level?: 'INFO' | 'WARN' | 'ERROR';
  ip?: string | null;
}
export type AuditFn = ((entry: AuditEntry) => Promise<void>) & {
  /** Helper bound to a request: audit.from(req)('MES', 'animal.register', {...}) */
  from(req: Request): (module: string, action: string, extra?: Partial<AuditEntry>) => Promise<void>;
};

export function createAudit(sys: Queryable, bus?: EventEmitter): AuditFn {
  const log = (async (entry: AuditEntry) => {
    const row = {
      ts: now(), level: entry.level || 'INFO', module: entry.module, username: entry.username || 'system',
      action: entry.action, entity: entry.entity || null, entity_id: entry.entityId != null ? String(entry.entityId) : null,
      detail: entry.detail == null ? null : typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail),
      ip: entry.ip || null
    };
    // Never call from inside a sys_ transaction; audit writes are standalone.
    await sys.run('INSERT INTO sys_audit_log (ts, level, module, username, action, entity, entity_id, detail, ip) VALUES (?,?,?,?,?,?,?,?,?)',
      [row.ts, row.level, row.module, row.username, row.action, row.entity, row.entity_id, row.detail, row.ip]);
    if (bus) bus.emit('broadcast', { topic: 'audit', data: row });
  }) as AuditFn;
  log.from = (req) => (module, action, extra) =>
    log(Object.assign({ module, action, username: req.user && req.user.username, ip: req.ip }, extra || {}));
  return log;
}
