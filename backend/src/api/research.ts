import { Router } from 'express';
import type { PairResearchResult, PortfolioBacktestConfig, ResearchConfig } from '../../../shared/types.js';
import { DEFAULT_RESEARCH_CONFIG, runResearch, runRollingResearch, type RollingResearchOptions } from '../research/engine.js';
import { HOUR, type HistoryIngestService, type MarketHistoryRepository } from '../services/klineIngest.js';
import { runBacktest } from '../backtest/engine.js';
import { runPortfolioBacktest, type BacktestSeries } from '../backtest/portfolioEngine.js';
import { computeCoverage } from '../services/dataCoverage.js';
import { ResearchRunTaskRepository, BacktestRunTaskRepository } from '../repositories/runs.js';
import type { MarketDataService } from '../services/marketData.js';

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function buildSeries(symbols: string[], barsBySymbol: Map<string, Awaited<ReturnType<MarketHistoryRepository['candles']>>>, fundingBySymbol: Map<string, Awaited<ReturnType<MarketHistoryRepository['funding']>>>): BacktestSeries[] {
  return symbols.map((symbol) => ({
    symbol,
    bars: barsBySymbol.get(symbol) ?? [],
    funding: fundingBySymbol.get(symbol) ?? [],
  })).filter((item) => item.bars.length > 0);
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

  // ---- 兼容期同步接口（前端长任务应迁移到 /runs）----
  router.post('/', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const { symbols, endTime } = await resolveSymbols(body, marketData);
      if (symbols.length < 2) return response.status(400).json({ detail: '研究范围限定为成交额 Top 50，至少需要两个有效合约' });
      const config = { ...DEFAULT_RESEARCH_CONFIG, ...(body.config as Partial<ResearchConfig> | undefined) };
      const startTime = typeof body.startTime === 'number'
        ? body.startTime
        : endTime - (config.lookbackBars + config.maxLagBars + 24) * HOUR;
      await ingest.backfillSymbols(symbols, { startTime, endTime });
      const bars = history.candles(symbols, startTime, endTime);
      const series = symbols.map((symbol) => ({ symbol, bars: bars.filter((bar) => bar.symbol === symbol) })).filter((item) => item.bars.length > 0);
      if (series.length < 2) return response.status(422).json({ detail: '数据库中没有足够的 K 线，请先运行 backfill' });
      return response.json(runResearch({ series, config }));
    } catch (error) {
      return next(error);
    }
  });

  // ---- 长任务研究运行 ----
  router.post('/runs', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const { symbols, endTime } = await resolveSymbols(body, marketData);
      if (symbols.length < 2) return response.status(400).json({ detail: '研究范围限定为成交额 Top 50，至少需要两个有效合约' });
      const config = { ...DEFAULT_RESEARCH_CONFIG, ...(body.config as Partial<ResearchConfig> | undefined) };
      const options = (body.options ?? {}) as RollingResearchOptions;
      const days = body.days && typeof body.days === 'number' && body.days > 0 ? body.days : 210;
      const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - days * 24 * HOUR;
      await ingest.backfillSymbols(symbols, { startTime, endTime });
      const bars = history.candles(symbols, startTime, endTime);
      const series = symbols.map((symbol) => ({ symbol, bars: bars.filter((bar) => bar.symbol === symbol) })).filter((item) => item.bars.length > 0);
      if (series.length < 2) return response.status(422).json({ detail: '数据库中没有足够的 K 线，请先运行 backfill' });

      const serializableSeries = series.map((s) => ({ symbol: s.symbol, bars: s.bars.map((b) => b.timestamp) }));
      const cacheKey = JSON.stringify({ symbols, config, options, days });
      const coverage = computeCoverage({ rows: bars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp })), symbols, requestedStart: startTime, requestedEnd: endTime });
      if (!researchRepo) return response.status(501).json({ detail: '研究任务仓库未装配' });
      const runId = researchRepo.create({
        config: { symbols, config, options, series: serializableSeries },
        cacheKey,
        strategyVersion: options.strategyVersion ?? 'lead-lag-rolling-v1',
        datasetVersion: coverage.datasetVersion,
        dataCutoff: endTime,
      });
      try {
        const result = runRollingResearch({ series, config, options: { ...options, datasetVersion: coverage.datasetVersion, dataCutoff: endTime } });
        if (researchRepo) researchRepo.updateStatus(runId, { status: 'completed', progress: 1, result });
        return response.status(201).json({ id: runId, datasetVersion: coverage.datasetVersion, dataCutoff: endTime, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (researchRepo) researchRepo.updateStatus(runId, { status: 'failed', error: message, progress: 0 });
        throw error;
      }
    } catch (error) {
      return next(error);
    }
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

  // 保留同步单配对回测（兼容）
  router.post('/', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const pair = body.pair as PairResearchResult | undefined;
      if (!pair?.leader || !pair.follower || !pair.pairId || !Number.isInteger(pair.lagBars)) {
        return response.status(400).json({ detail: 'pair 必须来自研究结果' });
      }
      const endTime = typeof body.endTime === 'number' ? body.endTime : Date.now();
      const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - 90 * 24 * 60 * 60 * 1000;
      await ingest.backfillSymbols([pair.leader, pair.follower], { startTime, endTime });
      const leaderBars = history.candles([pair.leader], startTime, endTime);
      const followerBars = history.candles([pair.follower], startTime, endTime);
      if (leaderBars.length < 20 || followerBars.length < 20) return response.status(422).json({ detail: '数据库中没有足够的配对 K 线，请先运行 backfill' });
      const leaderFunding = history.funding(pair.leader, startTime, endTime);
      const followerFunding = history.funding(pair.follower, startTime, endTime);
      return response.json(runBacktest({
        pair,
        leader: { symbol: pair.leader, bars: leaderBars, funding: leaderFunding },
        follower: { symbol: pair.follower, bars: followerBars, funding: followerFunding },
        config: body.config as Parameters<typeof runBacktest>[0]['config'],
      }));
    } catch (error) {
      return next(error);
    }
  });

  // 组合回测运行（多配对共享资金）
  router.post('/runs', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const pairs = Array.isArray(body.pairs) ? body.pairs as PairResearchResult[] : [];
      const symbols = new Set<string>();
      for (const pair of pairs) { if (pair.leader) symbols.add(pair.leader); if (pair.follower) symbols.add(pair.follower); }
      if (symbols.size < 2) return response.status(400).json({ detail: '组合回测至少需要两个合约的配对' });
      const symbolList = [...symbols];
      const endTime = typeof body.endTime === 'number' ? body.endTime : Date.now();
      const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - 210 * 24 * 60 * 60 * 1000;
      if (body.backfill !== false) await ingest.backfillSymbols(symbolList, { startTime, endTime });
      const bars = history.candles(symbolList, startTime, endTime);
      const barsBySymbol = new Map<string, typeof bars>();
      for (const bar of bars) {
        const list = barsBySymbol.get(bar.symbol) ?? [];
        list.push(bar);
        barsBySymbol.set(bar.symbol, list);
      }
      const series: BacktestSeries[] = symbolList.map((symbol) => ({ symbol, bars: barsBySymbol.get(symbol) ?? [], funding: history.funding(symbol, startTime, endTime) }));
      const config = (body.config ?? {}) as Partial<PortfolioBacktestConfig>;
      const cacheKey = JSON.stringify({ pairs: pairs.map((p) => p.pairId), config, startTime, endTime });
      const format = (config as unknown as Record<string, unknown>);
      if (!backtestRepo) return response.status(501).json({ detail: '回测任务仓库未装配' });
      const runId = backtestRepo.create({
        config: { pairs: pairs.map((p) => p.pairId), config },
        cacheKey,
        strategyVersion: (format.strategyVersion as string | undefined) ?? 'lead-lag-portfolio-v1',
        datasetVersion: (format.datasetVersion as string | null) ?? null,
        dataCutoff: endTime,
      });
      try {
        const result = runPortfolioBacktest({ pairs, series, config, datasetVersion: (format.datasetVersion as string | null) ?? null, dataCutoff: endTime });
        if (backtestRepo) backtestRepo.updateStatus(runId, { status: 'completed', progress: 1, result });
        return response.status(201).json({ id: runId, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (backtestRepo) backtestRepo.updateStatus(runId, { status: 'failed', error: message, progress: 0 });
        throw error;
      }
    } catch (error) {
      return next(error);
    }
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
