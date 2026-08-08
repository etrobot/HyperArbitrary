import { Router } from 'express';
import type { PairResearchResult, PortfolioBacktestConfig, ResearchConfig } from '../../../shared/types.js';
import { DEFAULT_RESEARCH_CONFIG, type RollingResearchOptions } from '../research/engine.js';
import { requiredResearchBars } from '../research/requirements.js';
import { HOUR, type HistoryIngestService, type MarketHistoryRepository } from '../services/klineIngest.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { computeCoverage, inspectCandleReadiness } from '../services/dataCoverage.js';
import { ResearchRunTaskRepository, BacktestRunTaskRepository } from '../repositories/runs.js';
import type { MarketDataService } from '../services/marketData.js';
import { DEFAULT_BACKFILL_DAYS, PORTFOLIO_STRATEGY_VERSION, RESEARCH_STRATEGY_VERSION, RESULT_CACHE_NAMESPACE, TREND_CONFIG_VERSION } from '../../../shared/constants.js';
import { runInWorker } from '../services/workerRunner.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { requiredBacktestBars } from '../backtest/requirements.js';
import { structuredLog } from '../util/structuredLog.js';
import { FEATURE_ENGINE_VERSION } from '../frames/types.js';

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function groupCandles(bars: Awaited<ReturnType<MarketHistoryRepository['candles']>>): Map<string, typeof bars> {
  const result = new Map<string, typeof bars>();
  for (const bar of bars) {
    const bucket = result.get(bar.symbol);
    if (bucket) bucket.push(bar);
    else result.set(bar.symbol, [bar]);
  }
  return result;
}

function resolveSymbols(body: Record<string, unknown>, marketData?: MarketDataService): Promise<{ symbols: string[]; requested: string[]; endTime: number }> {
  return (async () => {
    const requested = Array.isArray(body.symbols) ? body.symbols.filter((value): value is string => typeof value === 'string' && value.length > 0) : [];
    const rankedTop50 = marketData
      ? (await marketData.rankings()).rankings.slice(0, 50).map((item) => item.symbol)
      : requested.slice(0, 50);
    const top50 = new Set(rankedTop50);
    const symbols = requested.length
      ? requested.filter((symbol) => top50.has(symbol)).slice(0, 50)
      : rankedTop50;
    const endTime = typeof body.endTime === 'number' ? body.endTime : Date.now();
    return { symbols, requested, endTime };
  })();
}

export function createResearchRouter(history: MarketHistoryRepository, ingest: HistoryIngestService, marketData?: MarketDataService, researchRepo?: ResearchRunTaskRepository): Router {
  const router = Router();
  const activeControllers = new Map<string, AbortController>();

  // Research is task-only: CPU work runs in a worker and results are persisted.
  router.post('/runs', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const { symbols, endTime } = await resolveSymbols(body, marketData);
      if (symbols.length < 2) return response.status(400).json({ detail: '研究范围限定为成交额 Top 50，至少需要两个有效合约' });
      const config = { ...DEFAULT_RESEARCH_CONFIG, ...(body.config as Partial<ResearchConfig> | undefined) };
      const options = (body.options ?? {}) as RollingResearchOptions;
      const days = body.days && typeof body.days === 'number' && body.days > 0 ? body.days : DEFAULT_BACKFILL_DAYS;
      const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - days * 24 * HOUR;
      // The worker performs rolling research. Readiness must cover the
      // complete requested rolling context, otherwise a symbol can pass the
      // check but disappear from the earliest fold.
      const requiredBars = requiredResearchBars(config, options);
      if (body.backfill !== false) {
        await ingest.backfillSymbols(symbols, { startTime, endTime, minimumBars: requiredBars, includeFunding: false });
      }
      const bars = history.candles(symbols, startTime, endTime);
      const readiness = inspectCandleReadiness({ bars, symbols, requiredBars, endTime });
      const readySymbols = readiness.symbols.filter((item) => item.enoughBars && item.fresh).map((item) => item.symbol);
      const grouped = groupCandles(bars);
      const series = readySymbols.map((symbol) => ({ symbol, bars: grouped.get(symbol) ?? [] }));
      if (series.length < 2) return response.status(422).json({ detail: '回补后仍没有至少两个满足 bar 数量和新鲜度的研究标的', readiness });

      const serializableSeries = series.map((s) => ({ symbol: s.symbol, bars: s.bars.map((b) => b.timestamp) }));
      const coverage = computeCoverage({ rows: bars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp, closeTimestamp: b.closeTimestamp })), symbols: readySymbols, requestedStart: startTime, requestedEnd: endTime });
      if (!researchRepo) return response.status(501).json({ detail: '研究任务仓库未装配' });
      // The public API has one active engine in this development line.  Do
      // not let a caller select an obsolete strategy string and accidentally
      // revive its persisted cache namespace.
      const strategyVersion = RESEARCH_STRATEGY_VERSION;
      const cacheKey = JSON.stringify({
        cacheNamespace: RESULT_CACHE_NAMESPACE,
        operation: 'rollingResearch',
        symbols: [...readySymbols].sort(),
        config,
        options,
        datasetVersion: coverage.datasetVersion,
        dataCutoff: endTime,
        strategyVersion,
        featureEngineVersion: FEATURE_ENGINE_VERSION,
        trendConfigVersion: TREND_CONFIG_VERSION,
      });
      const cached = coverage.datasetVersion ? researchRepo.findByCacheKey(cacheKey, 'completed', strategyVersion) : null;
      if (cached?.result) {
        structuredLog({ level: 'info', module: 'researchApi', stage: 'cache_hit', operation: 'rollingResearch', runId: cached.id, datasetVersion: cached.datasetVersion, dataCutoff: cached.dataCutoff, strategyVersion, cacheHit: true });
        return response.status(200).json({ id: cached.id, cacheHit: true, datasetVersion: cached.datasetVersion, dataCutoff: cached.dataCutoff, result: cached.result });
      }
      const runId = researchRepo.create({
        config: { symbols: readySymbols, config, options, series: serializableSeries, readiness },
        cacheKey,
        strategyVersion,
        datasetVersion: coverage.datasetVersion,
        dataCutoff: endTime,
      });
      structuredLog({ level: 'info', module: 'researchApi', stage: 'run_created', operation: 'rollingResearch', runId, datasetVersion: coverage.datasetVersion, dataCutoff: endTime, strategyVersion });
      const controller = new AbortController();
      activeControllers.set(runId, controller);
      researchRepo.updateStatus(runId, { stage: 'worker' });
      void runInWorker('researchWorker', { series, config, options: { ...options, strategyVersion, datasetVersion: coverage.datasetVersion, dataCutoff: endTime } }, {
        signal: controller.signal,
        onProgress: (progress) => researchRepo.updateStatus(runId, { progress }),
      })
        .then((result) => {
          structuredLog({ level: 'info', module: 'researchApi', stage: 'run_completed', operation: 'rollingResearch', runId, datasetVersion: coverage.datasetVersion, dataCutoff: endTime, strategyVersion });
          researchRepo.updateStatus(runId, { status: 'completed', progress: 1, stage: 'completed', result });
        })
        .catch((error: unknown) => {
          const cancelled = controller.signal.aborted;
          structuredLog({ level: cancelled ? 'warn' : 'error', module: 'researchApi', stage: cancelled ? 'run_cancelled' : 'run_failed', operation: 'rollingResearch', runId, error: error instanceof Error ? error.message : String(error) });
          researchRepo.updateStatus(runId, { status: cancelled ? 'cancelled' : 'failed', stage: cancelled ? 'cancelled' : 'worker', error: cancelled ? 'cancelled by user' : error instanceof Error ? error.message : String(error) });
        })
        .finally(() => activeControllers.delete(runId));
      return response.status(202).json({ id: runId, status: 'running', datasetVersion: coverage.datasetVersion, dataCutoff: endTime, readiness });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs/:id/cancel', async (request, response, next) => {
    try {
      const id = request.params.id ?? '';
      const controller = activeControllers.get(id);
      if (controller) controller.abort();
      if (!researchRepo || !researchRepo.cancel(id)) return response.status(404).json({ detail: '研究运行不存在或已结束' });
      return response.json({ id, status: 'cancelled' });
    } catch (error) { return next(error); }
  });

  router.get('/runs/latest', (_request, response) => {
    return response.json(researchRepo?.latestCompleted(RESEARCH_STRATEGY_VERSION) ?? null);
  });

  router.get('/runs/:id', async (request, response, next) => {
    try {
      const repo = researchRepo;
      if (!repo) return response.status(404).json({ detail: '研究任务仓库未装配' });
      const task = repo.getById(request.params.id ?? '');
      if (!task) return response.status(404).json({ detail: '研究运行不存在' });
      return response.json(task);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id/pairs', async (request, response, next) => {
    try {
      const repo = researchRepo;
      if (!repo) return response.status(404).json({ detail: '研究任务仓库未装配' });
      const task = repo.getById(request.params.id ?? '');
      if (!task || task.status !== 'completed' || !task.result) return response.status(404).json({ detail: '研究运行尚未完成或无结果' });
      const result = task.result as { pairs?: PairResearchResult[] };
      return response.json(result.pairs ?? []);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export function createBacktestRouter(history: MarketHistoryRepository, ingest: HistoryIngestService, backtestRepo?: BacktestRunTaskRepository): Router {
  const router = Router();
  const activeControllers = new Map<string, AbortController>();

  // All UI backtests use the portfolio state machine, including one pair.
  router.post('/runs', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const pairs = Array.isArray(body.pairs) ? body.pairs as PairResearchResult[] : [];
      const symbols = new Set<string>();
      for (const pair of pairs) { if (pair.leader) symbols.add(pair.leader); if (pair.follower) symbols.add(pair.follower); }
      if (symbols.size < 2) return response.status(400).json({ detail: '组合回测至少需要两个合约的配对' });
      const symbolList = [...symbols];
      const endTime = typeof body.endTime === 'number' ? body.endTime : Date.now();
      const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - DEFAULT_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
      const config = (body.config ?? {}) as Partial<PortfolioBacktestConfig>;
      const requiredBars = requiredBacktestBars(pairs, config);
      if (body.backfill !== false) await ingest.backfillSymbols(symbolList, { startTime, endTime, minimumBars: requiredBars });
      const bars = history.candles(symbolList, startTime, endTime);
      const readiness = inspectCandleReadiness({ bars, symbols: symbolList, requiredBars, endTime });
      if (!readiness.ready) return response.status(422).json({ detail: '回补后行情仍不满足回测 bar 数量或新鲜度要求', readiness });
      const barsBySymbol = groupCandles(bars);
      const series: BacktestSeries[] = symbolList.map((symbol) => ({ symbol, bars: barsBySymbol.get(symbol) ?? [], funding: history.funding(symbol, startTime, endTime) }));
      const format = (config as unknown as Record<string, unknown>);
      if (!backtestRepo) return response.status(501).json({ detail: '回测任务仓库未装配' });
      const coverage = computeCoverage({ rows: bars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp, closeTimestamp: b.closeTimestamp })), symbols: symbolList, requestedStart: startTime, requestedEnd: endTime });
      const strategyVersion = PORTFOLIO_STRATEGY_VERSION;
      const datasetVersion = coverage.datasetVersion ?? (format.datasetVersion as string | null) ?? null;
      const cacheKey = JSON.stringify({ cacheNamespace: RESULT_CACHE_NAMESPACE, operation: 'portfolioBacktest', pairs: pairs.map((p) => p.pairId).sort(), config, startTime, endTime, datasetVersion, dataCutoff: endTime, strategyVersion, featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION, trendConfigVersion: TREND_CONFIG_VERSION });
      const cached = datasetVersion ? backtestRepo.findByCacheKey(cacheKey, strategyVersion) : null;
      if (cached?.result) {
        structuredLog({ level: 'info', module: 'backtestApi', stage: 'cache_hit', operation: 'portfolioBacktest', runId: cached.id, datasetVersion, dataCutoff: endTime, strategyVersion, cacheHit: true });
        return response.status(200).json({ id: cached.id, cacheHit: true, result: cached.result });
      }
      const runId = backtestRepo.create({
        config: { pairs: pairs.map((p) => p.pairId), config },
        cacheKey,
        strategyVersion,
        datasetVersion,
        dataCutoff: endTime,
      });
      structuredLog({ level: 'info', module: 'backtestApi', stage: 'run_created', operation: 'portfolioBacktest', runId, datasetVersion, dataCutoff: endTime, strategyVersion });
      const controller = new AbortController();
      activeControllers.set(runId, controller);
      backtestRepo.updateStatus(runId, { stage: 'worker' });
      void runInWorker('backtestWorker', { pairs, series, config, datasetVersion, dataCutoff: endTime, strategyVersion }, {
        signal: controller.signal,
        onProgress: (progress) => backtestRepo.updateStatus(runId, { progress }),
      })
        .then((result) => {
          structuredLog({ level: 'info', module: 'backtestApi', stage: 'run_completed', operation: 'portfolioBacktest', runId, datasetVersion, dataCutoff: endTime, strategyVersion });
          backtestRepo.updateStatus(runId, { status: 'completed', progress: 1, stage: 'completed', result });
        })
        .catch((error: unknown) => {
          const cancelled = controller.signal.aborted;
          structuredLog({ level: cancelled ? 'warn' : 'error', module: 'backtestApi', stage: cancelled ? 'run_cancelled' : 'run_failed', operation: 'portfolioBacktest', runId, error: error instanceof Error ? error.message : String(error) });
          backtestRepo.updateStatus(runId, { status: cancelled ? 'cancelled' : 'failed', stage: cancelled ? 'cancelled' : 'worker', error: cancelled ? 'cancelled by user' : error instanceof Error ? error.message : String(error) });
        })
        .finally(() => activeControllers.delete(runId));
      return response.status(202).json({ id: runId, status: 'running' });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs/:id/cancel', async (request, response, next) => {
    try {
      const id = request.params.id ?? '';
      const controller = activeControllers.get(id);
      if (controller) controller.abort();
      if (!backtestRepo || !backtestRepo.cancel(id)) return response.status(404).json({ detail: '回测运行不存在或已结束' });
      return response.json({ id, status: 'cancelled' });
    } catch (error) { return next(error); }
  });

  router.get('/runs/latest', (_request, response) => {
    return response.json(backtestRepo?.latestCompleted(PORTFOLIO_STRATEGY_VERSION) ?? null);
  });

  router.get('/runs/:id', async (request, response, next) => {
    try {
      const repo = backtestRepo;
      if (!repo) return response.status(404).json({ detail: '回测任务仓库未装配' });
      const task = repo.getById(request.params.id ?? '');
      if (!task) return response.status(404).json({ detail: '回测运行不存在' });
      return response.json(task);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
