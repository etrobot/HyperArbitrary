import { Router } from 'express';
import { DEFAULT_BACKFILL_DAYS } from '../../../shared/constants.js';
import { HOUR, type HistoryIngestService, type MarketHistoryRepository } from '../services/klineIngest.js';
import { computeCoverage } from '../services/dataCoverage.js';
import { BackfillManager } from '../services/backfillManager.js';
import type { MarketDataService } from '../services/marketData.js';

export function createDataRouter(
  history: MarketHistoryRepository,
  ingest: HistoryIngestService,
  backfillManager: BackfillManager,
  marketData?: MarketDataService,
): Router {
  const router = Router();

  // 首页详情面板使用的轻量 5m K 线查询；只读本地已回补数据，不在点击时触发长时间回补。
  // 支持两种取窗方式：`hours` 从当前时间往回取，`start`/`end` 取指定历史区间
  // （休市偏离页需要回看某一个具体的休市段，不能只按"最近 N 小时"取）。
  router.get('/candles', (request, response, next) => {
    try {
      const symbol = typeof request.query.symbol === 'string' ? request.query.symbol.trim() : '';
      if (!symbol) return response.status(400).json({ detail: '缺少 symbol 参数' });
      const start = Number(request.query.start);
      const end = Number(request.query.end);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        if (end <= start) return response.status(400).json({ detail: 'end 必须大于 start' });
        const maxSpan = 30 * 24 * HOUR;
        if (end - start > maxSpan) return response.status(400).json({ detail: '查询区间不能超过 30 天' });
        return response.json(history.candles([symbol], start, end));
      }
      const requestedHours = Number(request.query.hours ?? 72);
      const hours = Number.isFinite(requestedHours) ? Math.min(240, Math.max(24, Math.trunc(requestedHours))) : 72;
      const endTime = Date.now();
      const rows = history.candles([symbol], endTime - hours * HOUR, endTime);
      return response.json(rows);
    } catch (error) {
      return next(error);
    }
  });

  /** 当前 5m 可用窗口的覆盖 / 缺口 / 数据版本查询。 */
  router.get('/coverage', async (request, response, next) => {
    try {
      const days = Number(request.query.days ?? DEFAULT_BACKFILL_DAYS);
      const nDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : DEFAULT_BACKFILL_DAYS;
      const symbols = Array.isArray(request.query.symbols)
        ? (request.query.symbols as string[]).filter(Boolean)
        : typeof request.query.symbols === 'string' && request.query.symbols
          ? [request.query.symbols]
          : marketData
            ? (await marketData.rankings()).rankings.slice(0, 50).map((item) => item.symbol)
            : [];
      const endTime = Date.now();
      const startTime = endTime - nDays * 24 * HOUR;
      const rows = history.candles(symbols, startTime, endTime).map((bar) => ({ symbol: bar.symbol, timestamp: bar.timestamp }));
      return response.json(computeCoverage({ rows, symbols, requestedStart: startTime, requestedEnd: endTime }));
    } catch (error) {
      return next(error);
    }
  });

  // 异步回补任务：创建即返回，进度可轮询
  router.post('/backfill/runs', async (request, response, next) => {
    try {
      const body = request.body as { symbols?: string[]; days?: number; endTime?: number } | undefined;
      const days = body?.days && Number.isFinite(body.days) && body.days > 0 ? Math.trunc(body.days) : DEFAULT_BACKFILL_DAYS;
      const endTime = body?.endTime ?? Date.now();
      const startTime = endTime - days * 24 * HOUR;
      let symbols = body?.symbols?.filter(Boolean) ?? [];
      if (!symbols.length && marketData) {
        symbols = (await marketData.rankings()).rankings.slice(0, 50).map((item) => item.symbol);
      }
      if (!symbols.length) return response.status(400).json({ detail: '没有可回补的合约' });
      const id = backfillManager.run({ symbols, days, startTime, endTime });
      const run = backfillManager.get(id);
      if (!run) return response.status(500).json({ detail: '回补任务创建失败' });
      return response.status(201).json(run);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/backfill/runs/:id', async (request, response, next) => {
    try {
      const run = backfillManager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '回补任务不存在' });
      return response.json(run);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/backfill/runs/:id/cancel', async (request, response, next) => {
    try {
      backfillManager.cancel(request.params.id ?? '');
      return response.json({ id: request.params.id, status: 'cancelling' });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
