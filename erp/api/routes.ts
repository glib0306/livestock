import express, { Router, Request } from 'express';
import { ah } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { MesService } from '../../mes/api/service';
import type { ErpService } from './service';

export function erpRoutes({ erp, mes, auth }: { erp: ErpService; mes: MesService; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('erp'));
  const u = (req: Request): string => req.user.username;

  r.get('/meta', (req, res) => res.json({ unitTypes: erp.UNIT_TYPES, feedCategories: erp.FEED_CATEGORIES }));
  r.get('/dashboard', ah(async (req, res) => res.json(await erp.dashboard())));

  r.get('/org', ah(async (req, res) => res.json(await erp.orgTree())));
  r.post('/org', ah(async (req, res) => res.status(201).json(await erp.saveOrg(null, req.body, u(req)))));
  r.put('/org/:id', ah(async (req, res) => res.json(await erp.saveOrg(req.params.id, req.body, u(req)))));
  r.delete('/org/:id', ah(async (req, res) => res.json(await erp.deleteOrg(req.params.id, u(req)))));

  r.get('/farms', ah(async (req, res) => res.json(await erp.listFarms())));
  r.get('/farms/:id', ah(async (req, res) => res.json(await erp.farmDetail(req.params.id))));
  r.post('/farms', ah(async (req, res) => res.status(201).json(await erp.saveFarm(null, req.body, u(req)))));
  r.put('/farms/:id', ah(async (req, res) => res.json(await erp.saveFarm(req.params.id, req.body, u(req)))));
  r.delete('/farms/:id', ah(async (req, res) => res.json(await erp.deleteFarm(req.params.id, u(req)))));
  // Read-only list of MES production units, for linking farms.
  r.get('/production-units', ah(async (req, res) => res.json(await mes.listUnits())));

  r.get('/items', ah(async (req, res) => res.json(await erp.listItems(req.query))));
  r.post('/items', ah(async (req, res) => res.status(201).json(await erp.saveItem(null, req.body, u(req)))));
  r.put('/items/:id', ah(async (req, res) => res.json(await erp.saveItem(req.params.id, req.body, u(req)))));
  r.post('/items/:id/movements', ah(async (req, res) => res.json(await erp.moveStock(req.params.id, req.body, u(req)))));
  r.get('/items/:id/movements', ah(async (req, res) => res.json(await erp.movements(req.params.id))));

  return r;
}
