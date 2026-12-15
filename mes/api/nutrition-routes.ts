import express, { Router } from 'express';
import { ah, qs } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { NutritionService } from './nutrition';

/** Mounted at /api/mes/nutrition. MES read access to view; MES write access to change. */
export function nutritionRoutes({ nutrition, auth }: { nutrition: NutritionService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('mes'));
  const u = (req: express.Request) => req.user.username;

  r.get('/meta', (req, res) => res.json(nutrition.meta()));
  r.get('/summary', ah(async (req, res) => res.json(await nutrition.summary())));

  r.get('/ingredients', ah(async (req, res) => res.json(await nutrition.listIngredients({ status: qs(req.query.status) }))));
  r.post('/ingredients', ah(async (req, res) => res.status(201).json(await nutrition.saveIngredient(null, req.body, u(req)))));
  r.put('/ingredients/:id', ah(async (req, res) => res.json(await nutrition.saveIngredient(Number(req.params.id), req.body, u(req)))));

  r.post('/requirements/preview', ah(async (req, res) => res.json(nutrition.preview(req.body.standard, req.body.inputs || {}))));
  r.get('/requirements', ah(async (req, res) => res.json(await nutrition.listRequirements())));
  r.post('/requirements', ah(async (req, res) => res.status(201).json(await nutrition.saveRequirement(req.body, u(req)))));
  r.get('/requirements/:id', ah(async (req, res) => res.json(await nutrition.getRequirement(Number(req.params.id)))));

  r.get('/formulations', ah(async (req, res) => res.json(await nutrition.listRuns())));
  r.post('/formulations', ah(async (req, res) => res.status(201).json(await nutrition.formulate(req.body, u(req)))));
  r.get('/formulations/:id', ah(async (req, res) => res.json(await nutrition.getRun(Number(req.params.id)))));

  r.get('/prescriptions', ah(async (req, res) => res.json(await nutrition.listPrescriptions(qs(req.query.status) || undefined))));
  r.post('/prescriptions', ah(async (req, res) => res.status(201).json(await nutrition.createPrescription(req.body, u(req)))));
  r.get('/prescriptions/:id', ah(async (req, res) => res.json(await nutrition.getPrescription(Number(req.params.id)))));
  r.post('/prescriptions/:id/review', ah(async (req, res) => res.json(await nutrition.review(Number(req.params.id), req.body.decision, req.body.note, req.user))));
  return r;
}
