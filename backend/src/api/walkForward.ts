import { Router } from 'express';
import { DAY_MS, DEFAULT_RESEARCH_DAYS } from '../../../shared/constants.js';

import type { MarketUniverseFallbackPolicy, MarketUniverseMode, WalkForwardBacktestRequest } from '../../../shared/types.js';
import type { WalkForwardManager } from '../services/walkForwardManager.js';

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function requestFromBody(body: Record<string, unknown>): WalkForwardBacktestRequest {
  const now = Date.now();
  const endTime = typeof body.endTime === 'number' ? body.endTime : now;
  const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - DEFAULT_RESEARCH_DAYS * DAY_MS;
  const marketUniverseMode: MarketUniverseMode = body.marketUniverseMode === 'official_asset_ctx_archive' || body.marketUniverseMode === 'recorded_snapshot' || body.marketUniverseMode === 'current_top50' || body.marketUniverseMode === 'daily_candle_notional'
    ? body.marketUniverseMode
    : 'daily_candle_notional';
  const fallbackPolicy: MarketUniverseFallbackPolicy = body.fallbackPolicy === 'best_available' ? 'best_available' : 'strict';
  return {
    startTime,
    endTime,
    decisionTimeUtcHour: 0,
    rebalanceEveryDays: 1,
    topPairsPerDay: typeof body.topPairsPerDay === 'number' ? body.topPairsPerDay : 5,
    marketUniverseMode,
    fallbackPolicy,
    maxArchiveAgeMs: typeof body.maxArchiveAgeMs === 'number' ? body.maxArchiveAgeMs : undefined,
    maxSnapshotAgeMs: typeof body.maxSnapshotAgeMs === 'number' ? body.maxSnapshotAgeMs : undefined,
    researchConfig: body.researchConfig && typeof body.researchConfig === 'object' ? body.researchConfig as WalkForwardBacktestRequest['researchConfig'] : undefined,
    rollingOptions: body.rollingOptions && typeof body.rollingOptions === 'object' ? body.rollingOptions as WalkForwardBacktestRequest['rollingOptions'] : undefined,
    backtestConfig: body.backtestConfig && typeof body.backtestConfig === 'object' ? body.backtestConfig as WalkForwardBacktestRequest['backtestConfig'] : undefined,
    backfill: body.backfill !== false,
  };
}

export function createWalkForwardRouter(manager: WalkForwardManager): Router {
  const router = Router();

  router.post('/runs', (request, response, next) => {
    try {
      const created = manager.create(requestFromBody(bodyObject(request.body)));
      return response.status(202).json(created);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs/:id/cancel', (request, response) => {
    const id = request.params.id ?? '';
    if (!manager.cancel(id)) return response.status(404).json({ detail: 'walk-forward 运行不存在或已结束' });
    return response.json({ id, status: 'cancelled' });
  });

  router.get('/runs/latest', (_request, response) => response.json(manager.latest()));

  router.get('/runs/:id', (request, response) => {
    const run = manager.get(request.params.id ?? '');
    if (!run) return response.status(404).json({ detail: 'walk-forward 运行不存在' });
    return response.json(run);
  });

  router.get('/runs/:id/selections', (request, response) => {
    const run = manager.get(request.params.id ?? '');
    if (!run) return response.status(404).json({ detail: 'walk-forward 运行不存在' });
    return response.json(manager.selections(run.id));
  });

  router.get('/runs/:id/selections/:decisionTime', (request, response) => {
    const run = manager.get(request.params.id ?? '');
    if (!run) return response.status(404).json({ detail: 'walk-forward 运行不存在' });
    const decisionTime = Number(request.params.decisionTime);
    const selection = manager.selections(run.id).find((item) => item.decisionTime === decisionTime);
    if (!selection) return response.status(404).json({ detail: '该决策日没有 selection' });
    return response.json(selection);
  });

  router.get('/runs/:id/universes', (request, response) => {
    const run = manager.get(request.params.id ?? '');
    if (!run) return response.status(404).json({ detail: 'walk-forward 运行不存在' });
    return response.json(manager.universes(run.id));
  });

  return router;
}
