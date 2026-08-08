import { Router } from 'express';
import type { PairResearchResult, PortfolioBacktestConfig, OptimizationAxis } from '../../../shared/types.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backtest/portfolioEngine.js';
import { OptimizationManager } from '../services/optimizationManager.js';
import { DEFAULT_SEARCH_AXES } from '../optimization/searchSpace.js';
import type { HistoryIngestService, MarketHistoryRepository } from '../services/klineIngest.js';
import type { MarketDataService } from '../services/marketData.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { computeCoverage, inspectCandleReadiness } from '../services/dataCoverage.js';
import { DEFAULT_BACKFILL_DAYS, PORTFOLIO_STRATEGY_VERSION, RESULT_CACHE_NAMESPACE, TREND_CONFIG_VERSION } from '../../../shared/constants.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { requiredBacktestBars } from '../backtest/requirements.js';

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
      const startTime = typeof body?.startTime === 'number' ? body.startTime : endTime - DEFAULT_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
      const requiredBars = requiredBacktestBars(pairs);
      if (body?.backfill !== false) await ingest.backfillSymbols(symbolList, { startTime, endTime, minimumBars: requiredBars });
      const bars = history.candles(symbolList, startTime, endTime);
      const readiness = inspectCandleReadiness({ bars, symbols: symbolList, requiredBars, endTime });
      if (!readiness.ready) return response.status(422).json({ detail: '回补后行情仍不满足寻优 bar 数量或新鲜度要求', readiness });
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
      const coverage = computeCoverage({ rows: bars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp, closeTimestamp: b.closeTimestamp })), symbols: symbolList, requestedStart: startTime, requestedEnd: endTime });
      const baseConfig = { ...DEFAULT_PORTFOLIO_CONFIG, ...((body?.baseConfig as Partial<PortfolioBacktestConfig> | undefined) ?? {}) };
      const axes = (Array.isArray(body?.axes) ? body.axes as OptimizationAxis[] : DEFAULT_SEARCH_AXES).filter((a) => AXIS_KEYS.has(a.key));
      const options = (body?.options ?? {}) as object;
      // Only the current optimizer/backtest semantics are exposed.  A caller
      // cannot opt back into an obsolete cache namespace during development.
      const strategyVersion = PORTFOLIO_STRATEGY_VERSION;
      const datasetVersion = coverage.datasetVersion ?? (typeof body?.datasetVersion === 'string' ? body.datasetVersion : null);
      const cacheKey = JSON.stringify({ cacheNamespace: RESULT_CACHE_NAMESPACE, operation: 'optimization', userKey: typeof body?.cacheKey === 'string' ? body.cacheKey : null, pairs: pairs.map((pair) => pair.pairId).sort(), symbols: [...symbolList].sort(), baseConfig, axes, options, strategyVersion, datasetVersion, dataCutoff: endTime, featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION, trendConfigVersion: TREND_CONFIG_VERSION });
      const runId = await manager.run({
        pairs,
        series,
        baseConfig,
        axes: axes.length ? axes : DEFAULT_SEARCH_AXES,
        options,
        cacheKey,
        strategyVersion,
        datasetVersion,
        dataCutoff: endTime,
      });
      const state = manager.get(runId);
      if (state?.status === 'completed' && state.result) return response.status(200).json({ id: runId, status: 'completed', cacheHit: true, result: state.result });
      return response.status(202).json({ id: runId, status: 'running' });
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
