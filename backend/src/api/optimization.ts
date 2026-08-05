import { Router } from 'express';
import type { PairResearchResult, PortfolioBacktestConfig, OptimizationAxis } from '../../../shared/types.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backtest/portfolioEngine.js';
import { OptimizationManager } from '../services/optimizationManager.js';
import { DEFAULT_SEARCH_AXES } from '../optimization/searchSpace.js';
import type { HistoryIngestService, MarketHistoryRepository } from '../services/klineIngest.js';
import type { MarketDataService } from '../services/marketData.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';

export function createOptimizationRouter(
  history: MarketHistoryRepository,
  ingest: HistoryIngestService,
  manager: OptimizationManager,
  marketData?: MarketDataService,
): Router {
  const router = Router();

  router.post('/runs', async (request, response, next) => {
    try {
      const body = request.body as Record<string, unknown> | undefined;
      const pairs = Array.isArray(body?.pairs) ? body.pairs as PairResearchResult[] : [];
      const symbols = new Set<string>();
      for (const pair of pairs) { if (pair.leader) symbols.add(pair.leader); if (pair.follower) symbols.add(pair.follower); }
      if (symbols.size < 2) return response.status(400).json({ detail: '寻优至少需要两个合约的配对' });
      const symbolList = [...symbols];
      const endTime = typeof body?.endTime === 'number' ? body.endTime : Date.now();
      const startTime = typeof body?.startTime === 'number' ? body.startTime : endTime - 210 * 24 * 60 * 60 * 1000;
      if (body?.backfill !== false) await ingest.backfillSymbols(symbolList, { startTime, endTime });
      const bars = history.candles(symbolList, startTime, endTime);
      const barsBySymbol = new Map<string, typeof bars>();
      for (const bar of bars) {
        const list = barsBySymbol.get(bar.symbol) ?? [];
        list.push(bar);
        barsBySymbol.set(bar.symbol, list);
      }
      const series: BacktestSeries[] = symbolList.map((symbol) => ({
        symbol,
        bars: barsBySymbol.get(symbol) ?? [],
        funding: history.funding(symbol, startTime, endTime),
      }));
      if (series.some((s) => s.bars.length < 60)) return response.status(422).json({ detail: '行情不足 60 小时，无法寻优' });
      const baseConfig = { ...DEFAULT_PORTFOLIO_CONFIG, ...((body?.baseConfig as Partial<PortfolioBacktestConfig> | undefined) ?? {}) };
      const axes = (Array.isArray(body?.axes) ? body.axes as OptimizationAxis[] : DEFAULT_SEARCH_AXES).filter((a) => AXIS_KEYS.has(a.key));
      const options = (body?.options ?? {}) as object;
      const runId = await manager.run({
        pairs,
        series,
        baseConfig,
        axes: axes.length ? axes : DEFAULT_SEARCH_AXES,
        options,
        cacheKey: typeof body?.cacheKey === 'string' ? body.cacheKey : undefined,
        strategyVersion: typeof body?.strategyVersion === 'string' ? body.strategyVersion : 'lead-lag-portfolio-v1',
        datasetVersion: typeof body?.datasetVersion === 'string' ? body.datasetVersion : null,
        dataCutoff: endTime,
      });
      return response.status(201).json({ id: runId });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id', async (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '寻优运行不存在' });
      return response.json(run);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs/:id/cancel', async (request, response, next) => {
    try {
      manager.cancel(request.params.id ?? '');
      return response.json({ id: request.params.id, status: 'cancelling' });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id/trials', async (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '寻优运行不存在' });
      return response.json(manager.trials(run.id));
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

const AXIS_KEYS = new Set(DEFAULT_SEARCH_AXES.map((a) => a.key));
