import type { Queryable } from '../db';

const DEFAULTS: Record<string, string> = {
  system_name: 'Livestock IIMS',
  site_name: '',
  setup_completed: '0',
  time_zone: 'UTC+08:00',
  backup_auto: '1',
  backup_time: '02:00',
  backup_keep: '30',
  session_minutes: '60',
  reg_unit_code_pattern: '^\\d{9}$',
  mixer_capacity_kg: '5000'
};
/** Settings that must never be returned to clients. */
export const SECRET_KEYS = ['transfer_private_key'];

export interface Settings {
  load(): Promise<void>;
  set(k: string, v: unknown): Promise<void>;
  get(k: string): string | undefined;
  publicAll(): Record<string, string | null>;
  SECRET_KEYS: string[];
}

export function createSettings(sys: Queryable): Settings {
  const cache: Record<string, string | null> = {};
  async function load(): Promise<void> {
    for (const k of Object.keys(cache)) delete cache[k];
    for (const r of await sys.all('SELECT skey, svalue FROM sys_settings')) cache[r.skey] = r.svalue;
    for (const k of Object.keys(DEFAULTS)) if (cache[k] === undefined) await set(k, DEFAULTS[k]);
  }
  async function set(k: string, v: unknown): Promise<void> {
    const val = v == null ? null : String(v);
    const ex = await sys.get('SELECT id FROM sys_settings WHERE skey = ?', [k]);
    if (ex) await sys.run('UPDATE sys_settings SET svalue = ? WHERE id = ?', [val, ex.id]);
    else await sys.run('INSERT INTO sys_settings (skey, svalue) VALUES (?, ?)', [k, val]);
    cache[k] = val;
  }
  const get = (k: string): string | undefined => {
    const v = cache[k] !== undefined ? cache[k] : DEFAULTS[k];
    return v == null ? undefined : v;
  };
  const publicAll = (): Record<string, string | null> => {
    const o: Record<string, string | null> = {};
    for (const k of Object.keys(cache)) if (!SECRET_KEYS.includes(k)) o[k] = cache[k];
    return o;
  };
  return { load, set, get, publicAll, SECRET_KEYS };
}
