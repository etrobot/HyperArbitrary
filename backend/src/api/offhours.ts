import { Router } from 'express';

import type { OffHoursOptimizationRequest, OffHoursRunRequest } from '../../../shared/types.js';
import { normalizeOffHoursConfig, type OffHoursManager } from '../services/offHoursManager.js';

export function createOffHoursRouter(manager: OffHoursManager): Router {
  const router = Router();

  /** 标的清单与本地数据就绪度；前端据此提示是否需要先回补。 */
  router.get('/symbols', (_request, response, next) => {
    try {
      return response.json(manager.symbolCatalog());
    } catch (error) {
      return next(error);
    }
  });

  /** 归一化后的默认参数，前端表单以此为初值，避免两边各写一份默认值。 */
  router.get('/config/default', (_request, response) => {
    response.json(normalizeOffHoursConfig(undefined));
  });

  router.post('/runs', (request, response, next) => {
    try {
      const body = (request.body ?? {}) as OffHoursRunRequest;
      const payload: OffHoursRunRequest = {
        symbols: Array.isArray(body.symbols) ? body.symbols.filter((item): item is string => typeof item === 'string') : undefined,
        days: typeof body.days === 'number' ? body.days : undefined,
        config: body.config,
        backfill: body.backfill !== false,
      };
      const id = manager.create(payload);
      const run = manager.get(id);
      if (!run) return response.status(500).json({ detail: '休市偏离任务创建失败' });
      return response.status(202).json(run);
    } catch (error) {
      return next(error);
    }
  });

  // `/runs/latest` 必须排在 `/runs/:id` 之前，否则 latest 会被当成一个 id。
  router.get('/runs/latest', (_request, response, next) => {
    try {
      return response.json(manager.latest());
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id', (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '休市偏离任务不存在' });
      return response.json(run);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs/:id/cancel', (request, response, next) => {
    try {
      const id = request.params.id ?? '';
      if (!manager.get(id)) return response.status(404).json({ detail: '休市偏离任务不存在' });
      manager.cancel(id);
      return response.json({ id, status: 'cancelling' });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/optimization/runs', (request, response, next) => {
    try {
      const body = (request.body ?? {}) as OffHoursOptimizationRequest;
      const payload: OffHoursOptimizationRequest = {
        symbols: Array.isArray(body.symbols) ? body.symbols.filter((item): item is string => typeof item === 'string') : undefined,
        days: typeof body.days === 'number' ? body.days : undefined,
        config: body.config,
        budget: body.budget === 'quick' || body.budget === 'deep' ? body.budget : 'standard',
        trials: typeof body.trials === 'number' ? body.trials : undefined,
        folds: typeof body.folds === 'number' ? body.folds : undefined,
        costScenariosBps: Array.isArray(body.costScenariosBps) ? body.costScenariosBps : undefined,
        axes: Array.isArray(body.axes) ? body.axes : undefined,
        seed: typeof body.seed === 'number' ? body.seed : undefined,
        backfill: body.backfill !== false,
      };
      const id = manager.createOptimization(payload);
      const run = manager.getOptimization(id);
      if (!run) return response.status(500).json({ detail: '休市参数优化任务创建失败' });
      return response.status(202).json(run);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/optimization/runs/latest', (_request, response, next) => {
    try { return response.json(manager.latestOptimization()); } catch (error) { return next(error); }
  });

  router.get('/optimization/runs/:id', (request, response, next) => {
    try {
      const run = manager.getOptimization(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '休市参数优化任务不存在' });
      return response.json(run);
    } catch (error) { return next(error); }
  });

  router.post('/optimization/runs/:id/cancel', (request, response, next) => {
    try {
      const id = request.params.id ?? '';
      if (!manager.getOptimization(id)) return response.status(404).json({ detail: '休市参数优化任务不存在' });
      manager.cancelOptimization(id);
      return response.json({ id, status: 'cancelling' });
    } catch (error) { return next(error); }
  });

  return router;
}
