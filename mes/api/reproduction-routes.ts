import express, { Router } from 'express';
import { ah } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { ReproductionService } from './reproduction';

/** Mounted at /api/mes/reproduction. MES read access to view; MES write access to record. */
export function reproductionRoutes({ repro, auth }: { repro: ReproductionService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('mes'));
  const u = (req: express.Request) => req.user.username;
  r.get('/meta', (req, res) => res.json(repro.meta()));
  r.get('/summary', ah(async (req, res) => res.json(await repro.summary())));
  r.get('/utilization', ah(async (req, res) => res.json(await repro.utilization(req.query as Record<string, unknown>))));
  r.get('/matings', ah(async (req, res) => res.json(await repro.listMatings(req.query as Record<string, unknown>))));
  r.post('/matings', ah(async (req, res) => res.status(201).json(await repro.addMating(req.body, u(req)))));
  r.get('/matings/:id', ah(async (req, res) => res.json(await repro.getMating(Number(req.params.id)))));
  r.post('/matings/:id/checks', ah(async (req, res) => res.status(201).json(await repro.addCheck(Number(req.params.id), req.body, u(req)))));
  r.get('/births', ah(async (req, res) => res.json(await repro.listBirths())));
  r.post('/births', ah(async (req, res) => res.status(201).json(await repro.addBirth(req.body, u(req)))));
  r.get('/births/:id', ah(async (req, res) => res.json(await repro.getBirth(Number(req.params.id)))));
  r.post('/weanings', ah(async (req, res) => res.status(201).json(await repro.wean(req.body, u(req)))));
  r.post('/promotions', ah(async (req, res) => res.json(await repro.promote(req.body, u(req)))));
  return r;
}
