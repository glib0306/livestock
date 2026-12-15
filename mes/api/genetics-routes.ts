import express, { Router } from 'express';
import { ah, qs } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { GeneticsService } from './genetics';
import type { MatingService } from './mating';

/** Mounted at /api/mes/genetics. MES read access to view; MES write access to change. */
export function geneticsRoutes({ genetics, mating, auth }: { genetics: GeneticsService; mating: MatingService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('mes'));
  const u = (req: express.Request) => req.user.username;

  r.get('/meta', (req, res) => res.json(genetics.meta()));
  r.get('/summary', ah(async (req, res) => res.json(await genetics.summary())));
  r.get('/animals/:ref', ah(async (req, res) => res.json(await genetics.animalGenetics(req.params.ref))));

  r.get('/phenotypes', ah(async (req, res) => res.json(await genetics.listPhenotypes(req.query as Record<string, unknown>))));
  r.post('/phenotypes', ah(async (req, res) => res.status(201).json(await genetics.addPhenotype(req.body, u(req)))));
  r.post('/phenotypes/derive-adg', ah(async (req, res) => res.json(await genetics.deriveAdg(req.body || {}, u(req)))));
  r.delete('/phenotypes/:id', ah(async (req, res) => res.json(await genetics.deletePhenotype(Number(req.params.id), u(req)))));

  r.get('/evaluations', ah(async (req, res) => res.json(await genetics.listEvaluations(qs(req.query.trait) || undefined))));
  r.post('/evaluations', ah(async (req, res) => res.status(201).json(await genetics.evaluate(req.body, u(req)))));
  r.get('/evaluations/:id', ah(async (req, res) => res.json(await genetics.getEvaluation(Number(req.params.id)))));
  r.get('/breeding-values', ah(async (req, res) => res.json(await genetics.breedingValues(req.query as Record<string, unknown>))));

  r.get('/indices', ah(async (req, res) => res.json(await genetics.listIndices())));
  r.post('/indices', ah(async (req, res) => res.status(201).json(await genetics.saveIndex(null, req.body, u(req)))));
  r.put('/indices/:id', ah(async (req, res) => res.json(await genetics.saveIndex(Number(req.params.id), req.body, u(req)))));
  r.get('/indices/:id/ranking', ah(async (req, res) => res.json(await genetics.rankIndex(Number(req.params.id), req.query as Record<string, unknown>))));

  r.get('/defects', ah(async (req, res) => res.json(await genetics.listDefects())));
  r.post('/defects', ah(async (req, res) => res.json(await genetics.setDefect(req.body, u(req)))));
  r.get('/semen', ah(async (req, res) => res.json(await genetics.listSemen())));
  r.post('/semen', ah(async (req, res) => res.json(await genetics.addSemen(req.body, u(req)))));

  r.get('/mating', ah(async (req, res) => res.json(await mating.listScenarios())));
  r.post('/mating', ah(async (req, res) => res.status(201).json(await mating.plan(req.body, u(req)))));
  r.get('/mating/:id', ah(async (req, res) => res.json(await mating.getScenario(Number(req.params.id)))));
  r.post('/mating/:id/review', ah(async (req, res) => res.json(await mating.review(Number(req.params.id), req.body.decision, req.body.note, req.user))));
  return r;
}
