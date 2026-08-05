import { Router } from 'express';

import type { PaperTradingConfig } from '../../../shared/types.js';
import type { PaperTradingService } from '../services/paperTrading.js';
import type { PaperTradingScheduler } from '../services/scheduler.js';

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function positiveNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function createPaperRouter(
  service: PaperTradingService,
  scheduler: PaperTradingScheduler | null,
): Router {
  const router = Router();

  router.get('/', async (_request, response, next) => {
    try {
      response.json(await service.snapshot(scheduler?.running ?? false));
    } catch (error) {
      next(error);
    }
  });

  /** 创建或重置模拟账户。重置会清空该账户的持仓、订单、成交和权益曲线。 */
  router.post('/account', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      service.createOrResetAccount({
        initialCapital: positiveNumber(body.initialCapital),
        config: body.config as Partial<PaperTradingConfig> | undefined,
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
      });
      response.json(await service.snapshot(scheduler?.running ?? false));
    } catch (error) {
      next(error);
    }
  });

  /**
   * 手动触发一次评估。与调度器同一入口、同样按 bar 幂等：
   * 同一小时重复调用只会返回 duplicate，不会产生第二笔订单。
   */
  router.post('/evaluate', async (_request, response, next) => {
    try {
      response.json(await service.evaluate());
    } catch (error) {
      next(error);
    }
  });

  router.post('/close', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const pairKey = typeof body.pairKey === 'string' ? body.pairKey : '';
      if (!pairKey) return response.status(400).json({ detail: '缺少 pairKey' });
      const trade = await service.closePairPosition(pairKey);
      if (!trade) return response.status(404).json({ detail: '没有找到该配对的开放持仓' });
      return response.json(trade);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
