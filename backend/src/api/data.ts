import { Router } from 'express';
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

  // 首页详情面板使用的轻量 1h K 线查询；只读本地已回补数据，不在点击时触发长时间回补。
  router.get('/candles', (request, response, next) => {
    try {
      const symbol = typeof request.query.symbol === 'string' ? request.query.symbol.trim() : '';
      if (!symbol) return response.status(400).json({ detail: '缺少 symbol 参数' });
      const requestedHours = Number(request.query.hours ?? 72);
      const hours = Number.isFinite(requestedHours) ? Math.min(240, Math.max(24, Math.trunc(requestedHours))) : 72;
      const endTime = Date.now();
      const rows = history.candles([symbol], endTime - hours * HOUR, endTime);
      return response.json(rows);
    } catch (error) {
      return next(error);
    }
  });

  /** 半年覆盖 / 缺口 / 数据版本查询（§11.1）。 */
  router.get('/coverage', async (request, response, next) => {
    try {
      const days = Number(request.query.days ?? 210);
      const nDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : 210;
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

  // 同步回补（兼容旧调用；建议使用异步 /backfill/runs）
  router.post('/backfill', async (request, response, next) => {
    try {
      const body = request.body as { symbols?: string[]; days?: number; endTime?: number } | undefined;
      const days = body?.days && Number.isFinite(body.days) && body.days > 0 ? Math.trunc(body.days) : 210;
      const endTime = body?.endTime ?? Date.now();
      const startTime = endTime - days * 24 * HOUR;
      let symbols = body?.symbols?.filter(Boolean) ?? [];
      if (!symbols.length && marketData) {
        symbols = (await marketData.rankings()).rankings.slice(0, 50).map((item) => item.symbol);
      }
      if (!symbols.length) return response.status(400).json({ detail: '没有可回补的合约' });
      const summary = await ingest.backfillSymbols(symbols, { startTime, endTime });
      return response.json({ ...summary, days, startTime, endTime });
    } catch (error) {
      return next(error);
    }
  });

  // 异步回补任务：创建即返回，进度可轮询
  router.post('/backfill/runs', async (request, response, next) => {
    try {
      const body = request.body as { symbols?: string[]; days?: number; endTime?: number } | undefined;
      const days = body?.days && Number.isFinite(body.days) && body.days > 0 ? Math.trunc(body.days) : 210;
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
