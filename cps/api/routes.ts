import express, { Router, Request } from 'express';
import { ah, httpErr, qs } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { CpsService } from './service';

interface BatchResult { event_uid: string | null; status: string; error?: string }

export function cpsRoutes({ cps, auth }: { cps: CpsService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('cps'));
  const u = (req: Request): string => req.user.username;

  r.get('/meta', (req, res) => res.json({ categories: cps.CATEGORIES, protocols: cps.PROTOCOLS, dataTypes: Object.keys(cps.DATA_TYPES) }));
  r.get('/stats', ah(async (req, res) => res.json(await cps.stats(Number(req.query.hours) || 24))));
  r.get('/devices', ah(async (req, res) => res.json(await cps.listDevices())));
  r.post('/devices', ah(async (req, res) => res.status(201).json(await cps.createDevice(req.body, u(req)))));
  r.patch('/devices/:code', ah(async (req, res) => res.json(await cps.updateDevice(req.params.code, req.body, u(req)))));

  // Device gateways authenticate as a user with CPS write access.
  r.post('/acquisition', ah(async (req, res) => {
    const out = await cps.ingest(req.body, `user:${u(req)}`);
    res.status(out.duplicate ? 200 : 201).json(out);
  }));
  // Buffered readings from a gateway that was offline; each item is independent and idempotent.
  r.post('/acquisition/batch', ah(async (req, res) => {
    if (!Array.isArray(req.body.events) || req.body.events.length > 5000) throw httpErr(400, 'events must be an array of at most 5000 readings');
    const results: BatchResult[] = [];
    for (const ev of req.body.events) {
      try { const o = await cps.ingest(ev, `batch:${u(req)}`); results.push({ event_uid: o.event.event_uid, status: o.duplicate ? 'duplicate' : o.event.status }); } catch (e) { results.push({ event_uid: ev.event_uid || null, status: 'error', error: (e as Error).message }); }
    }
    res.json({ count: results.length, results });
  }));
  r.get('/events', ah(async (req, res) => res.json(await cps.listEvents(req.query))));
  r.post('/events/:id/assign', ah(async (req, res) => res.json(await cps.assignEvent(req.params.id, req.body.reg_id, u(req)))));
  r.post('/forward', ah(async (req, res) => res.json(await cps.forwardPending(500))));
  r.get('/identify', ah(async (req, res) => res.json(await cps.identify(qs(req.query.tag)))));

  return r;
}
