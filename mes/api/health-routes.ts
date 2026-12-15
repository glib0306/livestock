import express, { Router } from 'express';
import { ah, qs } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { HealthService } from './health';

/** Mounted at /api/mes/health. MES read access to view; MES write access to record. */
export function healthRoutes({ health, auth }: { health: HealthService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('mes'));
  const u = (req: express.Request) => req.user.username;

  r.get('/meta', (req, res) => res.json(health.meta()));
  r.get('/summary', ah(async (req, res) => res.json(await health.summary())));
  r.get('/animals/:ref', ah(async (req, res) => res.json(await health.animalHealth(req.params.ref))));

  r.get('/records', ah(async (req, res) => res.json(await health.listRecords(req.query as Record<string, unknown>))));
  r.post('/records', ah(async (req, res) => res.status(201).json(await health.addRecord(req.body, req.user))));
  r.get('/records/:id', ah(async (req, res) => res.json(await health.getRecord(Number(req.params.id)))));
  r.post('/records/:id/review', ah(async (req, res) => res.json(await health.reviewRecord(Number(req.params.id), req.body.decision, req.body.note, req.user))));

  r.get('/quarantines', ah(async (req, res) => res.json(await health.listQuarantines(qs(req.query.status) || undefined))));
  r.post('/quarantines', ah(async (req, res) => res.status(201).json(await health.startQuarantine(req.body, req.user))));
  r.post('/quarantines/:id/release', ah(async (req, res) => res.json(await health.releaseQuarantine(Number(req.params.id), req.body || {}, req.user))));

  r.post('/vitals', ah(async (req, res) => res.status(201).json(await health.addVital(req.body, u(req)))));
  r.get('/assess/:ref', ah(async (req, res) => res.json(await health.assess(req.params.ref, qs(req.query.as_of) || undefined))));
  r.post('/scan', ah(async (req, res) => res.json(await health.scan(req.body || {}, u(req)))));
  r.get('/alerts', ah(async (req, res) => res.json(await health.listAlerts(qs(req.query.status) || undefined))));
  r.get('/alerts/:id', ah(async (req, res) => res.json(await health.getAlert(Number(req.params.id)))));
  r.post('/alerts/:id/review', ah(async (req, res) => res.json(await health.reviewAlert(Number(req.params.id), req.body || {}, req.user))));
  return r;
}
