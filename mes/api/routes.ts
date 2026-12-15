import express, { Request, Response, NextFunction, Router, RequestHandler } from 'express';
import { ah, httpErr, qs } from '../../server/src/core/util';
import type { Auth } from '../../server/src/core/auth';
import type { MesService } from './service';
import type { Transfer } from './transfer';

/** The string-valued query parameters (repeated or nested parameters are ignored). */
function stringQuery(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(req.query)) { const v = req.query[k]; if (typeof v === 'string') out[k] = v; }
  return out;
}

export function mesRoutes({ mes, transfer, auth }: { mes: MesService; transfer: Transfer; auth: Auth }): Router {
  const r = express.Router();
  r.use(auth.guardModule('mes'));
  const u = (req: Request): string => req.user.username;
  // Approval-type actions (duplicate merges, trusting another unit's key) need a supervisor.
  const supervisor: RequestHandler = (req: Request, res: Response, next: NextFunction) =>
    (['Administrator', 'Manager'].includes(req.user.role) ? next() : next(httpErr(403, 'Requires Manager or Administrator')));

  r.get('/meta', ah(async (req, res) => res.json({ groupTypes: mes.GROUP_TYPES, species: mes.SPECIES })));
  r.get('/summary', ah(async (req, res) => res.json(await mes.summary())));

  r.get('/units', ah(async (req, res) => res.json(await mes.listUnits())));
  r.post('/units', ah(async (req, res) => res.status(201).json(await mes.createUnit(req.body, u(req)))));

  r.get('/groups', ah(async (req, res) => res.json(await mes.listGroups())));
  r.post('/groups', ah(async (req, res) => res.status(201).json(await mes.createGroup(req.body, u(req)))));
  r.get('/inventory', ah(async (req, res) => res.json(await mes.inventory(qs(req.query.from), qs(req.query.to)))));

  r.get('/animals', ah(async (req, res) => res.json(await mes.listAnimals(stringQuery(req)))));
  r.post('/animals', ah(async (req, res) => res.status(201).json(await mes.register(req.body, u(req)))));
  r.get('/animals/by-reg/:regId', ah(async (req, res) => {
    const a = await mes.findByRegId(req.params.regId);
    if (!a) throw httpErr(404, 'Animal not found');
    res.json(a);
  }));
  r.get('/animals/:id', ah(async (req, res) => res.json(await mes.animalDetail(req.params.id))));
  r.patch('/animals/:id', ah(async (req, res) => res.json(await mes.updateAnimal(req.params.id, req.body, u(req)))));
  r.post('/animals/:id/events', ah(async (req, res) => res.json(await mes.applyEvent(req.params.id, req.body, u(req)))));
  r.post('/animals/:id/weights', ah(async (req, res) => res.status(201).json(await mes.addManualWeight(req.params.id, req.body, u(req)))));

  r.get('/pedigree/:id', ah(async (req, res) => res.json(await mes.pedigree(req.params.id, qs(req.query.depth)))));
  r.post('/pedigree/:id/correct', ah(async (req, res) => res.json(await mes.correctParent(req.params.id, req.body, u(req)))));
  r.get('/kinship', ah(async (req, res) => res.json(await mes.kinship(qs(req.query.a), qs(req.query.b)))));
  r.post('/pedigree/recalculate', supervisor, ah(async (req, res) => res.json({ recalculated: await mes.recalcInbreeding() })));

  r.get('/duplicates', ah(async (req, res) => res.json(await mes.listDuplicates(qs(req.query.status)))));
  r.post('/duplicates/:id/resolve', supervisor, ah(async (req, res) => res.json(await mes.resolveDuplicate(req.params.id, req.body, u(req)))));

  r.get('/weights', ah(async (req, res) => res.json(await mes.listWeights(stringQuery(req)))));

  r.get('/transfer/packages', ah(async (req, res) => res.json(await transfer.listPackages())));
  r.get('/transfer/keys', ah(async (req, res) => res.json(transfer.keyInfo())));
  r.post('/transfer/keys/trust', supervisor, ah(async (req, res) => res.json({ fingerprint: await transfer.trustKey(req.body.public_key, req.body.label, u(req)) })));
  r.post('/transfer/export', ah(async (req, res) => res.json(await transfer.exportPackage(req.body, u(req)))));
  r.post('/transfer/verify', ah(async (req, res) => {
    const v = transfer.verify(req.body.package, req.body.passphrase);
    res.json({ header: v.header, signer: v.signer, signer_trusted: v.signerTrusted });
  }));
  r.post('/transfer/import', ah(async (req, res) => res.json(await transfer.importPackage(req.body.package,
    { passphrase: req.body.passphrase, trust_signer: !!req.body.trust_signer }, u(req), req.user.role === 'Administrator'))));

  return r;
}
