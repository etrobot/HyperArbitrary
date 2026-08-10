import { Router } from 'express';
import type {
  MarketUniverseMode,
  OptimizationAxis,
  PairResearchResult,
  PortfolioBacktestConfig,
  ResearchConfig,
  ResearchOptimizationAxis,
} from '../../../shared/types.js';
import { DEFAULT_PORTFOLIO_CONFIG } from '../backtest/portfolioEngine.js';
import { OptimizationManager } from '../services/optimizationManager.js';
import { DEFAULT_RESEARCH_AXES, DEFAULT_SEARCH_AXES } from '../optimization/searchSpace.js';
import type { HistoryIngestService, MarketHistoryRepository } from '../services/klineIngest.js';
import type { MarketDataService } from '../services/marketData.js';
import type { MarketRepository } from '../repositories/markets.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { computeCoverage, inspectCandleReadiness } from '../services/dataCoverage.js';
import {
  DAY_MS,
  DEFAULT_BACKFILL_DAYS,
  DEFAULT_JOINT_COST_SCENARIOS_BPS,
  DEFAULT_JOINT_FINAL_TEST_RATIO,
  DEFAULT_JOINT_MIN_VALID_FOLDS,
  DEFAULT_JOINT_SEED,
  JOINT_BUDGET_PRESETS,
  MAX_RESEARCH_CANDIDATES,
  MAX_SHORTLISTED_CANDIDATES,
  MAX_TRADE_TRIALS_PER_CANDIDATE,
  PORTFOLIO_STRATEGY_VERSION,
  RESEARCH_STRATEGY_VERSION,
  RESULT_CACHE_NAMESPACE,
  TREND_CONFIG_VERSION,
} from '../../../shared/constants.js';
import { DEFAULT_RESEARCH_CONFIG } from '../research/engine.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { requiredBacktestBars } from '../backtest/requirements.js';
import { estimateJointBudget } from '../optimization/jointOptimizer.js';
import { structuredLog } from '../util/structuredLog.js';

function bodyObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function budgetObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}
function validationObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

export function createOptimizationRouter(
  history: MarketHistoryRepository,
  ingest: HistoryIngestService,
  manager: OptimizationManager,
  markets?: MarketRepository,
  marketData?: MarketDataService,
): Router {
  const router = Router();

  router.post('/estimate', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const mode = body.mode === 'joint' ? 'joint' : 'trade_only';
      const budget = budgetObject(body.budget);
      const preset = isPreset(budget?.preset ?? 'standard', budget) ? (budget?.preset ?? 'standard') as keyof typeof JOINT_BUDGET_PRESETS : 'standard';
      const estimate = estimateJointBudget(mode, preset, validationObject(body.validation));
      return response.json(estimate);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/runs', async (request, response, next) => {
    try {
      const body = bodyObject(request.body);
      const mode = body.mode === 'joint' ? 'joint' : 'trade_only';
      if (mode === 'joint') return handleJoint(request.body, response, manager, history, ingest, markets, marketData);
      return handleTradeOnly(request.body, response, manager, history, ingest);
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

  router.get('/runs/:id/folds', async (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '寻优运行不存在' });
      return response.json(manager.jointFolds(run.id));
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id/candidates', async (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '寻优运行不存在' });
      return response.json(manager.jointCandidates(run.id));
    } catch (error) {
      return next(error);
    }
  });

  router.get('/runs/:id/cost-scenarios', async (request, response, next) => {
    try {
      const run = manager.get(request.params.id ?? '');
      if (!run) return response.status(404).json({ detail: '寻优运行不存在' });
      return response.json(manager.jointCostScenarios(run.id));
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

const AXIS_KEYS = new Set(DEFAULT_SEARCH_AXES.map((a) => a.key));
const RESEARCH_KEYS = new Set(DEFAULT_RESEARCH_AXES.map((a) => a.key));

function isPreset(preset: unknown, _budget: Record<string, unknown> | undefined): boolean {
  return typeof preset === 'string' && preset in JOINT_BUDGET_PRESETS;
}

async function handleTradeOnly(
  rawBody: unknown,
  response: { status: (code: number) => { json: (body: unknown) => unknown } },
  manager: OptimizationManager,
  history: MarketHistoryRepository,
  ingest: HistoryIngestService,
): Promise<void> {
  const body = bodyObject(rawBody);
  const pairs = Array.isArray(body.pairs) ? body.pairs as PairResearchResult[] : [];
  const symbols = new Set<string>();
  for (const pair of pairs) { if (pair.leader) symbols.add(pair.leader); if (pair.follower) symbols.add(pair.follower); }
  if (symbols.size < 2) { response.status(400).json({ detail: '寻优至少需要两个合约的配对' }); return; }
  const symbolList = [...symbols];
  const endTime = typeof body.endTime === 'number' ? body.endTime : Date.now();
  const startTime = typeof body.startTime === 'number' ? body.startTime : endTime - DEFAULT_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  const requiredBars = requiredBacktestBars(pairs);
  if (body.backfill !== false) await ingest.backfillSymbols(symbolList, { startTime, endTime, minimumBars: requiredBars });
  const bars = history.candles(symbolList, startTime, endTime);
  const readiness = inspectCandleReadiness({ bars, symbols: symbolList, requiredBars, endTime });
  if (!readiness.ready) { response.status(422).json({ detail: '回补后行情仍不满足寻优 bar 数量或新鲜度要求', readiness }); return; }
  const series = buildSeries(history, symbolList, bars, startTime, endTime);
  const coverage = computeCoverage({ rows: bars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp, closeTimestamp: b.closeTimestamp })), symbols: symbolList, requestedStart: startTime, requestedEnd: endTime });
  const baseConfig = { ...DEFAULT_PORTFOLIO_CONFIG, ...((body.baseConfig as Partial<PortfolioBacktestConfig> | undefined) ?? {}) };
  const axes = (Array.isArray(body.axes) ? body.axes as OptimizationAxis[] : DEFAULT_SEARCH_AXES).filter((a) => AXIS_KEYS.has(a.key));
  const options = (body.options ?? {}) as object;
  const strategyVersion = PORTFOLIO_STRATEGY_VERSION;
  const datasetVersion = coverage.datasetVersion ?? (typeof body.datasetVersion === 'string' ? body.datasetVersion : null);
  const cacheKey = JSON.stringify({ cacheNamespace: RESULT_CACHE_NAMESPACE, operation: 'optimization', userKey: typeof body.cacheKey === 'string' ? body.cacheKey : null, pairs: pairs.map((pair) => pair.pairId).sort(), symbols: [...symbolList].sort(), baseConfig, axes, options, strategyVersion, datasetVersion, dataCutoff: endTime, featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION, trendConfigVersion: TREND_CONFIG_VERSION });
  const runId = await manager.run({ pairs, series, baseConfig, axes: axes.length ? axes : DEFAULT_SEARCH_AXES, options, cacheKey, strategyVersion, datasetVersion, dataCutoff: endTime });
  const state = manager.get(runId);
  if (state?.status === 'completed' && state.result) { response.status(200).json({ id: runId, status: 'completed', cacheHit: true, result: state.result }); return; }
  response.status(202).json({ id: runId, status: 'running' });
}

async function handleJoint(
  rawBody: unknown,
  response: { status: (code: number) => { json: (body: unknown) => unknown } },
  manager: OptimizationManager,
  history: MarketHistoryRepository,
  ingest: HistoryIngestService,
  markets?: MarketRepository,
  marketData?: MarketDataService,
): Promise<void> {
  const body = bodyObject(rawBody);
  const budgetIn = budgetObject(body.budget);
  const validationIn = validationObject(body.validation);
  const costBps = Array.isArray(body.costScenariosBps) && (body.costScenariosBps as number[]).length
    ? [...new Set((body.costScenariosBps as number[]).map(Number))]
    : [...DEFAULT_JOINT_COST_SCENARIOS_BPS];
  const preset: keyof typeof JOINT_BUDGET_PRESETS = isPreset(budgetIn?.preset ?? 'standard', budgetIn) ? (budgetIn?.preset ?? 'standard') as keyof typeof JOINT_BUDGET_PRESETS : 'standard';
  const budget = {
    preset,
    maxResearchCandidates: Math.min(MAX_RESEARCH_CANDIDATES, clipInt(budgetIn?.maxResearchCandidates, JOINT_BUDGET_PRESETS[preset].maxResearchCandidates)),
    shortlistedCandidates: Math.min(MAX_SHORTLISTED_CANDIDATES, clipInt(budgetIn?.shortlistedCandidates, JOINT_BUDGET_PRESETS[preset].shortlistedCandidates)),
    tradeTrialsPerCandidate: Math.min(MAX_TRADE_TRIALS_PER_CANDIDATE, clipInt(budgetIn?.tradeTrialsPerCandidate, JOINT_BUDGET_PRESETS[preset].tradeTrialsPerCandidate)),
  };
  const validation = {
    innerFolds: clipInt(validationIn?.innerFolds, JOINT_BUDGET_PRESETS[preset].innerFolds),
    finalTestRatio: clipNum(validationIn?.finalTestRatio, DEFAULT_JOINT_FINAL_TEST_RATIO),
    minValidFolds: clipInt(validationIn?.minValidFolds, DEFAULT_JOINT_MIN_VALID_FOLDS),
    rollStepBars: typeof validationIn?.rollStepBars === 'number' ? Math.max(1, Math.trunc(validationIn.rollStepBars)) : undefined,
  };
  const estimate = estimateJointBudget('joint', preset, validationIn);
  if (!estimate.allowed) { response.status(400).json({ detail: estimate.reason ?? '预算超出服务端上限', estimate }); return; }

  const endTimeRaw = typeof body.endTime === 'number' ? body.endTime : Date.now();
  const startTime = typeof body.startTime === 'number' ? body.startTime : endTimeRaw - DEFAULT_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  // 结束日默认是「今天」时，前端 endTime 会落到明天 00:00；日 K 市场池必须用已收盘时点，
  // 否则会去找尚未完整的「今天」日 K，回补后仍是 0 个合约。
  const now = Date.now();
  const endTime = Math.min(endTimeRaw, now);
  const universeAsOf = endTime;
  const marketUniverseMode = (typeof body.marketUniverseMode === 'string' ? body.marketUniverseMode : 'daily_candle_notional') as MarketUniverseMode;
  if (marketUniverseMode === 'current_top50') {
    response.status(400).json({ detail: '联合优化禁止使用 current_top50（幸存者偏差）；请传显式 symbols，或使用 daily_candle_notional / recorded_snapshot' });
    return;
  }

  const needsDailyCandles = marketUniverseMode === 'daily_candle_notional' || marketUniverseMode === 'official_asset_ctx_archive';
  const hasExplicitSymbols = Array.isArray(body.symbols) && body.symbols.length > 0;
  if (hasExplicitSymbols) {
    const explicit = [...new Set((body.symbols as string[]).map(String))];
    if (explicit.length < 3) {
      response.status(400).json({ detail: '联合优化至少需要 3 个合约的市场池' });
      return;
    }
  }
  const doBackfill = body.backfill !== false;
  const baseResearchConfig: ResearchConfig = { ...DEFAULT_RESEARCH_CONFIG, ...((body.baseResearchConfig as Partial<ResearchConfig> | undefined) ?? {}) };
  const baseBacktestConfig: PortfolioBacktestConfig = { ...DEFAULT_PORTFOLIO_CONFIG, ...((body.baseBacktestConfig as Partial<PortfolioBacktestConfig> | undefined) ?? {}) };
  const researchAxes = pickAxes(body.researchAxes as ResearchOptimizationAxis[] | undefined, DEFAULT_RESEARCH_AXES, RESEARCH_KEYS);
  const tradeAxes = pickAxes(body.tradeAxes as OptimizationAxis[] | undefined, DEFAULT_SEARCH_AXES, AXIS_KEYS);
  const seed = typeof body.seed === 'number' ? Math.trunc(body.seed) : DEFAULT_JOINT_SEED;

  // 立刻 202：日 K/5m 回补放进任务队列，前端可马上轮询 stage=preparing_data。
  const runId = manager.startJointDeferred({
    baseResearchConfig,
    baseBacktestConfig,
    researchAxes,
    tradeAxes,
    validation,
    costScenariosBps: costBps,
    budget,
    seed,
    researchStrategyVersion: RESEARCH_STRATEGY_VERSION,
    portfolioStrategyVersion: PORTFOLIO_STRATEGY_VERSION,
    dataCutoff: endTime,
  }, async () => {
    // 日 K exclusive end 对齐本次 as-of，而不是无条件追到今天：历史任务只补它真正需要的日期。
    // 当前日内 as-of 会落到今天 UTC 00:00，因此最近目标仍是昨天的完整日 K。
    const dailyBackfillEnd = Math.floor(universeAsOf / DAY_MS) * DAY_MS;
    const currentDayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const includeDelistedDailyMarkets = dailyBackfillEnd < currentDayStart;
    if (doBackfill && needsDailyCandles && !hasExplicitSymbols) {
      const dailySymbols = await resolveDailyBackfillSymbols(markets, marketData, {
        includeDelisted: includeDelistedDailyMarkets,
      });
      if (!dailySymbols.length) {
        throw new Error('没有可用于日 K 回补的合约列表；请先在 Markets 页刷新市场快照');
      }
      structuredLog({ level: 'info', module: 'optimizationApi', stage: 'daily_backfill_started', operation: 'jointOptimization', runId, symbolCount: dailySymbols.length, startTime, endTime: dailyBackfillEnd, universeAsOf });
      const dailySummary = await ingest.backfillSymbols(dailySymbols, {
        startTime,
        endTime: dailyBackfillEnd,
        includeCandles: false,
        includeDailyCandles: true,
        includeFunding: false,
      });
      const dailyCacheHits = dailySummary.results.filter((row) => !row.error && !row.fetched).length;
      const dailyFetches = dailySummary.results.filter((row) => row.fetched).length;
      structuredLog({
        level: dailySummary.failed ? 'warn' : 'info',
        module: 'optimizationApi',
        stage: 'daily_backfill_completed',
        operation: 'jointOptimization',
        runId,
        requested: dailySymbols.length,
        failed: dailySummary.failed,
        completed: dailySummary.completed,
        dailyCandlesSaved: dailySummary.dailyCandlesSaved,
        dailyCacheHits,
        dailyFetches,
        dailyBackfillEnd,
        includeDelisted: includeDelistedDailyMarkets,
      });
    }

    const resolved = resolveJointSymbols({ body, history, markets, asOf: universeAsOf, mode: marketUniverseMode });
    if (!resolved.ok) throw new Error(resolved.detail);
    const symbolList = resolved.symbols;
    structuredLog({
      level: 'info',
      module: 'optimizationApi',
      stage: 'universe_resolved',
      operation: 'jointOptimization',
      runId,
      mode: marketUniverseMode,
      source: resolved.source,
      symbolCount: symbolList.length,
      universeAsOf,
      universeDay: resolved.universeDay ?? null,
    });

    if (doBackfill) await ingest.backfillSymbols(symbolList, { startTime, endTime, minimumBars: 288 });
    const bars = history.candles(symbolList, startTime, endTime);
    // 与 walk-forward 一致：个别合约 bar 不足/不新鲜时剔除，不因 49/50 拖垮整次任务。
    const readiness = inspectCandleReadiness({ bars, symbols: symbolList, requiredBars: 288, endTime });
    const readySymbols = readiness.symbols.filter((item) => item.enoughBars && item.fresh).map((item) => item.symbol);
    const excluded = readiness.symbols
      .filter((item) => !item.enoughBars || !item.fresh)
      .map((item) => ({
        symbol: item.symbol,
        reason: !item.enoughBars ? 'insufficient_bars' : 'stale',
        barCount: item.barCount,
        staleByMs: item.staleByMs,
      }));
    if (readySymbols.length < 3) {
      throw new Error(
        `回补后就绪合约不足 3 个（就绪 ${readySymbols.length}/${symbolList.length}）；` +
        `未就绪样例：${excluded.slice(0, 5).map((item) => `${item.symbol}:${item.reason}`).join(', ') || '无'}`,
      );
    }
    if (excluded.length) {
      structuredLog({
        level: 'warn',
        module: 'optimizationApi',
        stage: 'symbols_excluded',
        operation: 'jointOptimization',
        runId,
        readyCount: readySymbols.length,
        excludedCount: excluded.length,
        excluded: excluded.slice(0, 20),
      });
    }
    const readySet = new Set(readySymbols);
    const readyBars = bars.filter((bar) => readySet.has(bar.symbol));
    const series = buildSeries(history, readySymbols, readyBars, startTime, endTime);
    const coverage = computeCoverage({
      rows: readyBars.map((b) => ({ symbol: b.symbol, timestamp: b.timestamp, closeTimestamp: b.closeTimestamp })),
      symbols: readySymbols,
      requestedStart: startTime,
      requestedEnd: endTime,
    });
    return {
      series,
      datasetVersion: coverage.datasetVersion ?? (typeof body.datasetVersion === 'string' ? body.datasetVersion : null),
    };
  });

  response.status(202).json({ id: runId, status: 'running', stage: 'preparing_data', estimate });
}

async function resolveDailyBackfillSymbols(
  markets?: MarketRepository,
  marketData?: MarketDataService,
  options?: { includeDelisted?: boolean },
): Promise<string[]> {
  let known = markets?.allKnownSymbols(options) ?? [];
  if (known.length) return known;
  if (!marketData || !markets) return [];
  // 本地 markets 为空时先拉 meta 快照写入合约表；市场池排名仍由日 K as-of 决定，不是当前 Top50。
  await marketData.rankings(true);
  known = markets.allKnownSymbols(options);
  if (known.length) return known;
  const snapshot = await marketData.rankings();
  return snapshot.rankings.map((item) => item.symbol);
}

function buildSeries(history: MarketHistoryRepository, symbolList: string[], bars: ReturnType<MarketHistoryRepository['candles']>, startTime: number, endTime: number): BacktestSeries[] {
  const barsBySymbol = new Map<string, typeof bars>();
  for (const bar of bars) {
    const list = barsBySymbol.get(bar.symbol) ?? [];
    list.push(bar);
    barsBySymbol.set(bar.symbol, list);
  }
  return symbolList.map((symbol) => ({
    symbol,
    bars: barsBySymbol.get(symbol) ?? [],
    funding: history.funding(symbol, startTime, endTime),
  }));
}

function clipInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : fallback;
}
function clipNum(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(0.5, Math.max(0.1, value)) : fallback;
}

function pickAxes<T extends { key: string }>(requested: T[] | undefined, defaults: T[], whitelist: Set<string>): T[] {
  if (!Array.isArray(requested) || !requested.length) return defaults;
  const keys = new Set(requested.map((axis) => axis.key).filter((key) => whitelist.has(key)));
  const picked = defaults.filter((axis) => keys.has(axis.key)).map((axis) => {
    const override = requested.find((item) => item.key === axis.key);
    if (!override) return axis;
    return { ...axis, ...override, key: axis.key };
  });
  return picked.length ? picked : defaults;
}

type ResolveUniverseResult =
  | { ok: true; symbols: string[]; source: string; universeDay?: number }
  | { ok: false; status: number; detail: string };

function resolveJointSymbols(input: {
  body: Record<string, unknown>;
  history: MarketHistoryRepository;
  markets?: MarketRepository;
  asOf: number;
  mode: MarketUniverseMode;
}): ResolveUniverseResult {
  if (Array.isArray(input.body.symbols) && input.body.symbols.length) {
    const symbols = [...new Set((input.body.symbols as string[]).map(String))].slice(0, 50);
    if (symbols.length < 3) return { ok: false, status: 400, detail: '联合优化至少需要 3 个合约的市场池' };
    return { ok: true, symbols, source: 'explicit_symbols' };
  }

  if (input.mode === 'recorded_snapshot') {
    if (!input.markets) return { ok: false, status: 400, detail: 'recorded_snapshot 市场池不可用' };
    const found = input.markets.snapshotAtOrBefore(input.asOf);
    if (!found) return { ok: false, status: 422, detail: 'decisionTime 之前没有 recorded market snapshot，无法构建联合优化市场池' };
    const symbols = found.snapshot.rankings.slice(0, 50).map((item) => item.symbol);
    if (symbols.length < 3) return { ok: false, status: 422, detail: '历史快照市场池少于 3 个合约' };
    return { ok: true, symbols, source: 'recorded_snapshot' };
  }

  // daily_candle_notional / official_asset_ctx_archive：用 asOf 前最近一个完整 UTC 日的日 K Top 50。
  // asOf 已被截到 now，因此「结束日=今天」会落到昨天完整日，而不是尚未收盘的今天。
  let rows = input.history.dailyCandleNotional(input.asOf, 50);
  let universeDay = rows[0]?.timestamp;
  if (rows.length < 3) {
    const fallbackDay = input.history.latestCompleteDailyUniverseDay(input.asOf, 3);
    if (fallbackDay !== null) {
      rows = input.history.dailyCandleNotionalOnDay(fallbackDay, input.asOf, 50);
      universeDay = fallbackDay;
      structuredLog({
        level: 'info',
        module: 'optimizationApi',
        stage: 'universe_day_fallback',
        operation: 'jointOptimization',
        asOf: input.asOf,
        fallbackDay,
        symbolCount: rows.length,
      });
    }
  }
  const symbols = rows.map((row) => row.symbol);
  if (symbols.length < 3) {
    const latestAny = input.history.latestCompleteDailyUniverseDay(input.asOf, 1);
    return {
      ok: false,
      status: 422,
      detail: `日 K 回补后仍没有可用市场池（asOf=${new Date(input.asOf).toISOString()}，最近完整日=${latestAny === null ? '无' : new Date(latestAny).toISOString().slice(0, 10)}，合约数=${symbols.length}）。请先在 Markets 刷新，或把结束日设为已收盘的 UTC 日`,
    };
  }
  return { ok: true, symbols, source: 'daily_candle_notional', universeDay };
}
