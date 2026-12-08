import { Router } from 'express';
import type { BusinessType } from '../../shared/types';
import { checkDatabaseHealth } from '../db/client';
import {
  DEFAULT_DISCOVERY_LIMIT,
  getBusinessBySlugOrId,
  listBusinessesPaginated,
  universalSearch,
} from '../services/searchService';
import { asyncHandler, NotFoundError } from '../middleware/errorHandler';

export const publicRouter = Router();

publicRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    const dbHealth = await checkDatabaseHealth();
    res.json({
      status: 'ok',
      ok: dbHealth.ok,
      database: 'postgresql',
      latencyMs: dbHealth.latencyMs,
      service: 'nitosi-monolith',
      market: 'Osogbo, Osun State',
    });
  }),
);

publicRouter.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const area = typeof req.query.area === 'string' ? req.query.area : 'All Osogbo';
    const category = typeof req.query.category === 'string' ? (req.query.category as BusinessType | 'ALL') : 'ALL';
    const verifiedOnly = req.query.verifiedOnly === 'true';
    const openNowOnly = req.query.openNowOnly === 'true';

    const results = await universalSearch({
      query: q,
      area,
      category,
      verifiedOnly,
      openNowOnly,
      actorRole: req.authUser?.role ?? null,
    });

    res.json(results);
  }),
);

const VALID_BUSINESS_TYPES = new Set<BusinessType>(['PHARMACY', 'RESTAURANT', 'LOCAL_BUSINESS']);

publicRouter.get(
  '/businesses',
  asyncHandler(async (req, res) => {
    const rawType = typeof req.query.type === 'string' ? req.query.type : undefined;
    const type = rawType && VALID_BUSINESS_TYPES.has(rawType as BusinessType) ? (rawType as BusinessType) : undefined;
    const area = typeof req.query.area === 'string' ? req.query.area : undefined;
    const verifiedOnly = req.query.verifiedOnly === 'true';
    const openNowOnly = req.query.openNowOnly === 'true';
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : null;
    const parsedLimit =
      typeof req.query.limit === 'string' && req.query.limit.trim() !== ''
        ? Number.parseInt(req.query.limit, 10)
        : DEFAULT_DISCOVERY_LIMIT;

    const result = await listBusinessesPaginated({
      type,
      area,
      verifiedOnly,
      openNowOnly,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : DEFAULT_DISCOVERY_LIMIT,
      cursor,
    });
    res.json(result);
  }),
);

publicRouter.get(
  '/businesses/:slugOrId',
  asyncHandler(async (req, res) => {
    const details = await getBusinessBySlugOrId(String(req.params.slugOrId));
    if (!details) {
      throw new NotFoundError('Business profile not found.');
    }
    res.json(details);
  }),
);
