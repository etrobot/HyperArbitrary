import { Router } from 'express';
import type { PipelineRunRequest } from '../../../shared/types.js';
import { PipelineManager } from '../services/pipelineManager.js';

export function createPipelineRouter(manager: PipelineManager): Router {
  const router = Router();

  router.post('/runs', (request, response, next) => {
    try {
      const body = request.body && typeof request.body === 'object' ? request.body as PipelineRunRequest : {};
      const id = manager.create(body);
      return response.status(202).json({ id, status: 'queued' });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/latest', (_request, response) => {
    return response.json(manager.latest());
  });

  router.get('/runs/:id', (request, response) => {
    const run = manager.get(request.params.id ?? '');
    if (!run) return response.status(404).json({ detail: 'pipeline 运行不存在' });
    return response.json(run);
  });

  router.post('/runs/:id/cancel', (request, response) => {
    const id = request.params.id ?? '';
    if (!manager.cancel(id)) return response.status(404).json({ detail: 'pipeline 运行不存在或已结束' });
    return response.json(manager.get(id));
  });

  return router;
}
