import { createHash } from 'node:crypto';

import {
  BAR_MS,
  DAY_MS,
  HOUR_MS,
  HYPERLIQUID_CANDLE_HISTORY_BARS,
  PORTFOLIO_STRATEGY_VERSION,
  RESEARCH_STRATEGY_VERSION,
  RESULT_CACHE_NAMESPACE,
  TREND_CONFIG_VERSION,
} from '../../../shared/constants.js';
import type {
  CandleBar,
  CandleReadiness,
  DailyMarketUniverseSnapshot,
  DailyPairSelectionSnapshot,
  MarketUniverseMode,
  MarketUniverseStatus,
  PairResearchResult,
  PipelineExcludedSymbol,
  PortfolioBacktestConfig,
  ResearchConfig,
  WalkForwardBacktestRequest,
  WalkForwardBacktestResult,
  WalkForwardRunView,
} from '../../../shared/types.js';
import { runDynamicPortfolioBacktest } from '../backtest/dynamicPortfolioEngine.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { requiredResearchBars } from '../research/requirements.js';
import { runRollingResearch, DEFAULT_RESEARCH_CONFIG, type ResearchSeries, type RollingResearchOptions } from '../research/engine.js';
import { computeCoverage, inspectCandleReadiness } from './dataCoverage.js';
import type { HistoryIngestService, IngestSummary, MarketHistoryRepository } from './klineIngest.js';
import type { MarketRepository } from '../repositories/markets.js';
import { WalkForwardRepository } from '../repositories/walkForward.js';
import type { ResearchRunTaskRepository } from '../repositories/runs.js';
import { runInWorker } from './workerRunner.js';
import { structuredLog } from '../util/structuredLog.js';
import { FEATURE_ENGINE_VERSION } from '../frames/types.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { AssetCtxArchiveProvider } from './assetCtxArchive.js';

const RECENT_API_CUTOFF_MS = HYPERLIQUID_CANDLE_HISTORY_BARS * BAR_MS;
const DEFAULT_MAX_SNAPSHOT_AGE_MS = DAY_MS;
const DEFAULT_MAX_ARCHIVE_AGE_MS = 31 * DAY_MS;

function utcDayStart(timestamp: number): number {
  return Math.floor(timestamp / DAY_MS) * DAY_MS;
}

function decisionCalendar(startTime: number, endTime: number): number[] {
  // Include the UTC day containing the requested start. The research window
  // may reach further back, while trading itself still starts at startTime.
  const first = Math.floor(startTime / DAY_MS) * DAY_MS;
  const result: number[] = [];
  for (let time = first; time < endTime; time += DAY_MS) result.push(time);
  return result;
}

function groupCandles(bars: CandleBar[]): Map<string, CandleBar[]> {
  const result = new Map<string, CandleBar[]>();
  for (const bar of bars) {
    const rows = result.get(bar.symbol);
    if (rows) rows.push(bar);
    else result.set(bar.symbol, [bar]);
  }
  return result;
}

function excludedFromReadiness(readiness: CandleReadiness, failedSymbols = new Set<string>()): PipelineExcludedSymbol[] {
  return readiness.symbols
    .filter((item) => !(item.enoughBars && item.fresh))
    .map((item) => ({
      symbol: item.symbol,
      reason: failedSymbols.has(item.symbol) ? 'backfill_failed' : !item.enoughBars ? 'insufficient_bars' : 'stale',
      barCount: item.barCount,
      missingBars: item.missingBars,
      latestTimestamp: item.latestTimestamp,
      staleByMs: item.staleByMs,
    }));
}

function universeHash(source: string, decisionTime: number, symbols: string[], notionals: Record<string, number>): string {
  const hash = createHash('sha256');
  hash.update(source);
  hash.update(String(decisionTime));
  for (const symbol of [...symbols].sort()) hash.update(`${symbol}|${notionals[symbol] ?? 0}`);
  return hash.digest('hex').slice(0, 24);
}

function isCurrentRollingResult(value: unknown, strategyVersion: string, dataCutoff: number, datasetVersion: string | null): value is Awaited<ReturnType<typeof runRollingResearch>> {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<Awaited<ReturnType<typeof runRollingResearch>>>;
  return result.rolling === true
    && result.strategyVersion === strategyVersion
    && result.dataCutoff === dataCutoff
    && (result.datasetVersion ?? null) === datasetVersion
    && Array.isArray(result.pairs)
    && !!result.summary
    && typeof result.summary.rankedCandidateCount === 'number';
}

function isCurrentWalkForwardResult(value: WalkForwardBacktestResult | null): boolean {
  return !!value
    && value.researchStrategyVersion === RESEARCH_STRATEGY_VERSION
    && value.backtestStrategyVersion === PORTFOLIO_STRATEGY_VERSION
    && value.featureEngineVersion === BACKTEST_FEATURE_ENGINE_VERSION
    && value.trendConfigVersion === TREND_CONFIG_VERSION;
}

function normalizedRequest(input: WalkForwardBacktestRequest): WalkForwardBacktestRequest {
  if (!Number.isFinite(input.startTime) || !Number.isFinite(input.endTime) || input.endTime <= input.startTime) throw new Error('walk-forward 回测要求有效的 startTime < endTime');
  if (input.decisionTimeUtcHour !== 0 || input.rebalanceEveryDays !== 1) throw new Error('首版 walk-forward 只支持 UTC 00:00、每日更新');
  if (!Number.isFinite(input.topPairsPerDay) || input.topPairsPerDay < 1) throw new Error('topPairsPerDay 必须是正数');
  if (input.maxArchiveAgeMs !== undefined && (!Number.isFinite(input.maxArchiveAgeMs) || input.maxArchiveAgeMs <= 0)) throw new Error('maxArchiveAgeMs 必须是正数');
  if (input.maxSnapshotAgeMs !== undefined && (!Number.isFinite(input.maxSnapshotAgeMs) || input.maxSnapshotAgeMs <= 0)) throw new Error('maxSnapshotAgeMs 必须是正数');
  if (input.marketUniverseMode === 'current_top50' && input.fallbackPolicy === 'best_available') throw new Error('current_top50 只能以 strict 运行，不能与历史来源混合');
  return {
    ...input,
    // Persist the implementation namespace with the request.  A queued run
    // from an earlier development iteration must not be resumed with today's
    // scorer/backtest state machine.
    engineVersion: PORTFOLIO_STRATEGY_VERSION,
    topPairsPerDay: Math.max(1, Math.min(50, Math.trunc(input.topPairsPerDay))),
    marketUniverseMode: input.marketUniverseMode ?? 'daily_candle_notional',
    fallbackPolicy: input.fallbackPolicy ?? 'strict',
    maxArchiveAgeMs: input.maxArchiveAgeMs ?? DEFAULT_MAX_ARCHIVE_AGE_MS,
    maxSnapshotAgeMs: input.maxSnapshotAgeMs ?? DEFAULT_MAX_SNAPSHOT_AGE_MS,
    researchConfig: { ...DEFAULT_RESEARCH_CONFIG, ...(input.researchConfig ?? {}) },
    rollingOptions: { folds: 3, trend: true, ...(input.rollingOptions ?? {}) },
    backtestConfig: input.backtestConfig ?? {},
  };
}

export class WalkForwardManager {
  private readonly active = new Map<string, AbortController>();

  constructor(
    private readonly repository: WalkForwardRepository,
    private readonly markets: MarketRepository,
    private readonly history: MarketHistoryRepository,
    private readonly ingest: HistoryIngestService,
    private readonly researchRuns: ResearchRunTaskRepository,
    private readonly archive: AssetCtxArchiveProvider = new AssetCtxArchiveProvider(),
  ) {}

  create(request: WalkForwardBacktestRequest): { id: string; status: string } {
    const normalized = normalizedRequest(request);
    const active = this.repository.latestActive();
    if (active) {
      if (active.request.engineVersion === PORTFOLIO_STRATEGY_VERSION) return { id: active.id, status: active.status };
      // Do not let an old queued/running run capture the new UI's start
      // button.  It belongs to an obsolete implementation and is explicitly
      // disposable during development.
      this.repository.cancel(active.id);
    }
    const id = this.repository.create(normalized);
    void this.execute(id, normalized);
    return { id, status: 'queued' };
  }

  get(id: string): WalkForwardRunView | null {
    const run = this.repository.get(id);
    // A terminal result from an obsolete engine is not an auditable result for
    // this UI.  Returning 404 also clears stale browser run ids naturally.
    if (run?.result && !isCurrentWalkForwardResult(run.result)) return null;
    return run;
  }
  latestActive(): WalkForwardRunView | null { return this.repository.latestActive(); }
  latest(): WalkForwardRunView | null {
    const run = this.repository.latest();
    if (run?.result && !isCurrentWalkForwardResult(run.result)) return null;
    return run;
  }
  selections(id: string): DailyPairSelectionSnapshot[] { return this.repository.selections(id); }
  universes(id: string): DailyMarketUniverseSnapshot[] { return this.repository.universes(id); }

  cancel(id: string): boolean {
    this.active.get(id)?.abort();
    return this.repository.cancel(id);
  }

  resume(): void {
    for (const run of this.repository.listActive()) {
      if (this.active.has(run.id)) continue;
      if (run.request.engineVersion !== PORTFOLIO_STRATEGY_VERSION) {
        // Development builds intentionally do not resume an old state
        // machine.  Mark it cancelled so it cannot block a fresh run.
        this.repository.cancel(run.id);
        continue;
      }
      void this.execute(run.id, run.request);
    }
  }

  private assertActive(id: string, signal: AbortSignal): void {
    if (signal.aborted) throw new Error(`walk-forward ${id} cancelled`);
    const run = this.repository.get(id);
    if (!run || run.status === 'cancelled') throw new Error(`walk-forward ${id} cancelled`);
  }

  private async buildUniverse(runId: string, decisionTime: number, request: WalkForwardBacktestRequest): Promise<DailyMarketUniverseSnapshot> {
    const effectiveFrom = decisionTime;
    const unavailable = (source: MarketUniverseMode, status: Extract<MarketUniverseStatus, 'unavailable' | 'invalid'>, warning: string, extra: Partial<DailyMarketUniverseSnapshot> = {}): DailyMarketUniverseSnapshot => ({
      id: `unavailable:${source}:${decisionTime}`,
      runId,
      decisionTime,
      effectiveFrom,
      requestedSource: request.marketUniverseMode,
      actualSource: null,
      source,
      symbols: [],
      estimatedNotionalBySymbol: {},
      capturedAt: null,
      ageMs: null,
      coverageRatio: 0,
      hash: universeHash(source, decisionTime, [], {}),
      status,
      fallbackReason: null,
      estimated: source === 'daily_candle_notional',
      warnings: [warning],
      warning,
      ...extra,
    });

    const fromRows = (input: {
      requested: MarketUniverseMode;
      actual: MarketUniverseMode;
      symbols: string[];
      notionals: Record<string, number>;
      capturedAt: number | null;
      ageMs: number | null;
      coverageRatio: number;
      estimated: boolean;
      status?: Extract<MarketUniverseStatus, 'ready' | 'degraded'>;
      warning?: string;
      warnings?: string[];
      fallbackReason?: string | null;
    }): DailyMarketUniverseSnapshot => {
      const hash = universeHash(input.actual, decisionTime, input.symbols, input.notionals);
      const warnings = input.warnings ?? (input.warning ? [input.warning] : []);
      return {
        id: `universe:${input.actual}:${decisionTime}:${hash}`,
        runId,
        decisionTime,
        effectiveFrom,
        requestedSource: input.requested,
        actualSource: input.actual,
        source: input.actual,
        symbols: input.symbols,
        estimatedNotionalBySymbol: input.notionals,
        capturedAt: input.capturedAt,
        ageMs: input.ageMs,
        coverageRatio: input.coverageRatio,
        hash,
        status: input.status ?? (input.symbols.length >= 2 ? 'ready' : 'unavailable'),
        fallbackReason: input.fallbackReason ?? null,
        estimated: input.estimated,
        warnings,
        warning: input.warning,
      };
    };

    const recordedSnapshot = (): DailyMarketUniverseSnapshot => {
      const found = this.markets.snapshotAtOrBefore(decisionTime);
      if (!found) return unavailable('recorded_snapshot', 'unavailable', 'decisionTime 之前没有 recorded market snapshot');
      if (found.ageMs > (request.maxSnapshotAgeMs ?? DEFAULT_MAX_SNAPSHOT_AGE_MS)) return unavailable('recorded_snapshot', 'unavailable', `最近历史快照年龄 ${found.ageMs}ms 超过上限`, { fallbackReason: 'stale_snapshot' });
      const symbols = found.snapshot.rankings.slice(0, 50).map((item) => item.symbol);
      const notionals = Object.fromEntries(found.snapshot.rankings.slice(0, 50).map((item) => [item.symbol, item.dayNtlVlm]));
      return fromRows({ requested: request.marketUniverseMode, actual: 'recorded_snapshot', symbols, notionals, capturedAt: found.capturedAt, ageMs: found.ageMs, coverageRatio: symbols.length / 50, estimated: false, warning: symbols.length < 2 ? '历史快照中少于两个排行市场' : undefined });
    };

    const dailyCandleUniverse = (): DailyMarketUniverseSnapshot => {
      const knownSymbols = this.history.knownDailySymbolsAtOrBefore(decisionTime);
      if (!knownSymbols.length) return unavailable('daily_candle_notional', 'unavailable', '数据库没有决策日前已收盘的独立日 K，无法重建每日市场池');
      const rows = this.history.dailyCandleNotional(decisionTime, 50);
      if (rows.length < 2) return unavailable('daily_candle_notional', 'unavailable', '前一个完整 UTC 日少于两个拥有日 K 的市场');
      const symbols = rows.map((row) => row.symbol);
      const notionals = Object.fromEntries(rows.map((row) => [row.symbol, row.estimatedNotional]));
      const coverage = rows.length / Math.max(1, Math.min(50, knownSymbols.length));
      return fromRows({ requested: request.marketUniverseMode, actual: 'daily_candle_notional', symbols, notionals, capturedAt: decisionTime - 1, ageMs: 1, coverageRatio: coverage, estimated: true, warning: 'estimatedNotionalVolume：由前一个完整 UTC 日的 1d OHLCV 估算，不是官方滚动 dayNtlVlm' });
    };

    const officialUniverse = async (): Promise<DailyMarketUniverseSnapshot> => {
      // 最近窗口直接使用官方 1d candle；更早历史才读取体积较大的
      // asset-context archive，以保留官方 dayNtlVlm 来源语义。
      if (decisionTime >= utcDayStart(Date.now() - RECENT_API_CUTOFF_MS)) return dailyCandleUniverse();
      const archive = await this.archive.universeAtOrBefore(decisionTime, 50, request.maxArchiveAgeMs ?? DEFAULT_MAX_ARCHIVE_AGE_MS);
      if (archive.status === 'invalid') return unavailable('official_asset_ctx_archive', 'invalid', archive.warning ?? '历史市场归档格式无效', { fallbackReason: archive.failureKind ?? 'invalid_archive' });
      if (archive.status !== 'ready') {
        const invalid = archive.failureKind === 'format' || archive.failureKind === 'decompression';
        return unavailable('official_asset_ctx_archive', invalid ? 'invalid' : 'unavailable', archive.warning ?? '历史市场归档缺失或过旧', { fallbackReason: archive.failureKind ?? 'archive_missing_or_stale' });
      }
      return fromRows({ requested: request.marketUniverseMode, actual: 'official_asset_ctx_archive', symbols: archive.symbols, notionals: archive.dayNtlVlmBySymbol, capturedAt: archive.sourceTimestamp, ageMs: archive.sourceAgeMs, coverageRatio: archive.symbols.length / 50, estimated: true, warning: archive.warning });
    };

    const requested = request.marketUniverseMode;
    const build = async (source: MarketUniverseMode): Promise<DailyMarketUniverseSnapshot> => {
      if (source === 'official_asset_ctx_archive') return officialUniverse();
      if (source === 'recorded_snapshot' || source === 'current_top50') {
        const result = recordedSnapshot();
        if (source === 'current_top50' && result.status === 'ready') {
          result.requestedSource = 'current_top50'; result.source = 'current_top50'; result.actualSource = 'current_top50';
          result.hash = universeHash('current_top50', decisionTime, result.symbols, result.estimatedNotionalBySymbol);
          result.warning = 'survivorBias=true：current_top50 仅用于明确标注的对照实验';
          result.warnings = [...result.warnings, result.warning];
        }
        return result;
      }
      return dailyCandleUniverse();
    };

    const order: MarketUniverseMode[] = request.fallbackPolicy === 'best_available'
      ? ['official_asset_ctx_archive', 'recorded_snapshot', 'daily_candle_notional']
      : [requested];
    let firstFailure: DailyMarketUniverseSnapshot | null = null;
    const failureReasons: string[] = [];
    for (const source of order) {
      const candidate = await build(source);
      if (!firstFailure) firstFailure = candidate;
      if (candidate.status === 'ready') {
        if (source !== requested) {
          candidate.status = 'degraded';
          candidate.fallbackReason = firstFailure?.fallbackReason ?? `${requested} 不可用`;
          candidate.warnings = [...candidate.warnings, `requestedSource=${requested}; actualSource=${source}`];
          candidate.warning = candidate.warnings.join('; ');
        }
        return candidate;
      }
      if (candidate.warning) failureReasons.push(`${source}: ${candidate.warning}`);
      // invalid means the source has data but its format/validation failed;
      // best_available may only pass missing/stale sources to the next level.
      if (candidate.status === 'invalid') return candidate;
      if (request.fallbackPolicy === 'strict') return candidate;
    }
    return unavailable(requested, 'unavailable', failureReasons.join('; ') || firstFailure?.warning || '没有可用的历史市场池来源', { fallbackReason: 'all_sources_unavailable' });
  }

  private async researchDay(input: {
    runId: string;
    decisionTime: number;
    effectiveUntil: number;
    universe: DailyMarketUniverseSnapshot;
    request: WalkForwardBacktestRequest;
    requiredBars: number;
    signal: AbortSignal;
  }): Promise<DailyPairSelectionSnapshot> {
    const { runId, decisionTime, effectiveUntil, universe, request, requiredBars, signal } = input;
    const empty = (status: DailyPairSelectionSnapshot['status'], warnings: string[], extra: Partial<DailyPairSelectionSnapshot> = {}): DailyPairSelectionSnapshot => ({
      decisionTime,
      effectiveFrom: universe.effectiveFrom,
      effectiveUntil,
      marketUniverseId: universe.id,
      researchRunId: null,
      status,
      pairs: [],
      warnings,
      requestedSymbolCount: universe.symbols.length,
      readySymbolCount: 0,
      excludedSymbolCount: universe.symbols.length,
      dataCutoff: decisionTime,
      datasetVersion: null,
      ...extra,
    });
    if (universe.status !== 'ready' && universe.status !== 'degraded') return empty('unavailable', universe.warnings.length ? universe.warnings : [universe.warning ?? '市场池不可用']);
    this.assertActive(runId, signal);
    const researchConfig: ResearchConfig = { ...DEFAULT_RESEARCH_CONFIG, ...(request.researchConfig ?? {}) };
    const rollingOptions = request.rollingOptions ?? {};
    const researchStart = decisionTime - requiredBars * BAR_MS;
    structuredLog({ level: 'info', module: 'walkForwardManager', stage: 'daily_research_started', operation: 'walkForward', walkForwardRunId: runId, decisionTime, effectiveFrom: universe.effectiveFrom, marketUniverseMode: universe.actualSource ?? universe.source, marketUniverseId: universe.id, marketUniverseHash: universe.hash, requestedSymbolCount: universe.symbols.length, dataCutoff: decisionTime });
    const rawBars = this.history.candles(universe.symbols, researchStart, decisionTime);
    const bars = rawBars.filter((bar) => bar.timestamp < decisionTime && bar.closeTimestamp <= decisionTime);
    const readiness = inspectCandleReadiness({ bars, symbols: universe.symbols, requiredBars, endTime: decisionTime });
    const readySymbols = readiness.symbols.filter((item) => item.enoughBars && item.fresh).map((item) => item.symbol);
    const warnings: string[] = [];
    const excludedSymbols = readiness.symbols.filter((item) => !(item.enoughBars && item.fresh));
    if (excludedSymbols.length) warnings.push(`行情门槛排除 ${excludedSymbols.length} 个市场（requiredBars=${requiredBars}）；这些市场不进入配对研究`);
    if (readySymbols.length < 2) {
      if (requiredBars > HYPERLIQUID_CANDLE_HISTORY_BARS) {
        warnings.push(`当前滚动配置需要 ${requiredBars} 根 5m K 线，但官方 candleSnapshot 只提供最近 ${HYPERLIQUID_CANDLE_HISTORY_BARS} 根；只有本地持续积累到足够历史后才能运行该配置`);
      }
      return empty('unavailable', [...warnings, '历史行情覆盖不足：ready 市场少于 2 个，未执行当日滚动评分'], { readySymbolCount: readySymbols.length, excludedSymbolCount: universe.symbols.length - readySymbols.length });
    }
    const grouped = groupCandles(bars);
    const series: ResearchSeries[] = readySymbols.map((symbol) => ({ symbol, bars: grouped.get(symbol) ?? [] }));
    const coverage = computeCoverage({ rows: bars.map((bar) => ({ symbol: bar.symbol, timestamp: bar.timestamp, closeTimestamp: bar.closeTimestamp })), symbols: readySymbols, requestedStart: researchStart, requestedEnd: decisionTime });
    if (!coverage.complete) warnings.push('研究窗口存在中间缺口，datasetVersion=null，正式缓存禁用');
    const strategyVersion = RESEARCH_STRATEGY_VERSION;
    const cacheKey = JSON.stringify({
      operation: 'walkForwardDailyResearch',
      cacheNamespace: RESULT_CACHE_NAMESPACE,
      decisionTime,
      marketUniverseId: universe.id,
      marketUniverseHash: universe.hash,
      symbols: [...readySymbols].sort(),
      researchConfig,
      rollingOptions,
      datasetVersion: coverage.datasetVersion,
      strategyVersion,
      featureEngineVersion: FEATURE_ENGINE_VERSION,
      trendConfigVersion: TREND_CONFIG_VERSION,
    });
    let researchRunId: string | null = null;
    let researchResult: Awaited<ReturnType<typeof runRollingResearch>>;
    const cached = coverage.datasetVersion ? this.researchRuns.findByCacheKey(cacheKey, 'completed', strategyVersion) : null;
    if (cached?.result && isCurrentRollingResult(cached.result, strategyVersion, decisionTime, coverage.datasetVersion)) {
      researchRunId = cached.id;
      researchResult = cached.result;
      structuredLog({ level: 'info', module: 'walkForwardManager', stage: 'daily_research_cache_hit', operation: 'walkForward', runId: runId, researchRunId, decisionTime, marketUniverseId: universe.id, researchCacheHit: true, dataCutoff: decisionTime });
    } else {
      researchRunId = this.researchRuns.create({ config: { runId, decisionTime, universe, symbols: readySymbols, researchConfig, rollingOptions }, cacheKey, strategyVersion, datasetVersion: coverage.datasetVersion, dataCutoff: decisionTime });
      this.researchRuns.updateStatus(researchRunId, { stage: 'worker' });
      try {
        researchResult = await runInWorker('researchWorker', {
          series,
          config: researchConfig,
          options: { ...rollingOptions, strategyVersion, datasetVersion: coverage.datasetVersion, dataCutoff: decisionTime },
        }, { signal, onProgress: (progress) => this.researchRuns.updateStatus(researchRunId!, { progress }) });
        this.researchRuns.updateStatus(researchRunId, { status: 'completed', progress: 1, stage: 'completed', result: researchResult });
      } catch (error) {
        this.researchRuns.updateStatus(researchRunId, { status: 'failed', stage: 'failed', error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
    this.assertActive(runId, signal);
    const pairs = [...researchResult.pairs]
      .sort((a, b) => b.score - a.score
        || Number(b.statisticallyValidated) - Number(a.statisticallyValidated)
        || (b.selectionRate ?? 0) - (a.selectionRate ?? 0)
        || b.validationLagEdge - a.validationLagEdge
        || a.pairId.localeCompare(b.pairId))
      .slice(0, request.topPairsPerDay);
    const observationCount = pairs.filter((pair) => pair.statisticallyValidated !== true).length;
    if (observationCount) warnings.push(`Top ${pairs.length} 中有 ${observationCount} 个配对尚未达到严格跨折统计确认；已保留连续评分与排序状态用于 walk-forward 回测`);
    structuredLog({ level: 'info', module: 'walkForwardManager', stage: 'daily_research_completed', operation: 'walkForward', walkForwardRunId: runId, decisionTime, effectiveFrom: universe.effectiveFrom, marketUniverseId: universe.id, researchRunId, requestedSymbolCount: universe.symbols.length, readySymbolCount: readySymbols.length, excludedSymbolCount: universe.symbols.length - readySymbols.length, hypothesisCount: researchResult.summary.hypothesisCount, fdrPassedCount: researchResult.summary.fdrPassedCount, permutationPassedCount: researchResult.summary.permutationPassedCount ?? 0, validationPassedCount: researchResult.summary.validationPassedCount ?? 0, symbolCount: researchResult.summary.symbolCount ?? readySymbols.length, pairCombinationCount: researchResult.summary.pairCombinationCount ?? readySymbols.length * Math.max(0, readySymbols.length - 1) / 2, pairAxisBuiltCount: researchResult.summary.pairAxisBuiltCount ?? 0, pairAxisRejectedByOverlap: researchResult.summary.pairAxisRejectedByOverlap ?? 0, pairAxisSampleMin: researchResult.summary.pairAxisSampleMin ?? 0, pairAxisSampleMedian: researchResult.summary.pairAxisSampleMedian ?? 0, pairAxisSampleMax: researchResult.summary.pairAxisSampleMax ?? 0, stableCandidateCount: researchResult.summary.stableCandidateCount ?? researchResult.pairs.length, selectedPairCount: pairs.length, dataCutoff: decisionTime });
    if (!pairs.length) {
      return empty('empty', [...warnings, '当日滚动评分已执行，但没有具备共同样本的可评分配对（pair axis 为空）'], { researchRunId, readySymbolCount: readySymbols.length, excludedSymbolCount: universe.symbols.length - readySymbols.length, datasetVersion: coverage.datasetVersion });
    }
    const selected = pairs.map((pair, index) => ({
      selectionId: `${runId}:${decisionTime}:${pair.pairId}`,
      pairKey: `${pair.leader}->${pair.follower}`,
      pairId: pair.pairId,
      decisionTime,
      effectiveFrom: universe.effectiveFrom,
      effectiveUntil,
      rank: index + 1,
      pair,
      researchRunId,
      marketUniverseId: universe.id,
    }));
    return {
      decisionTime,
      effectiveFrom: universe.effectiveFrom,
      effectiveUntil,
      marketUniverseId: universe.id,
      researchRunId,
      status: 'ready',
      pairs: selected,
      warnings,
      requestedSymbolCount: universe.symbols.length,
      readySymbolCount: readySymbols.length,
      excludedSymbolCount: universe.symbols.length - readySymbols.length,
      dataCutoff: decisionTime,
      datasetVersion: coverage.datasetVersion,
    };
  }

  private async execute(runId: string, rawRequest: WalkForwardBacktestRequest): Promise<void> {
    if (this.active.has(runId)) return;
    const request = normalizedRequest(rawRequest);
    const controller = new AbortController();
    this.active.set(runId, controller);
    const signal = controller.signal;
    const warnings: string[] = [];
    try {
      this.repository.update(runId, { status: 'running', stage: 'planning', progress: 0 });
      const options: RollingResearchOptions = request.rollingOptions ?? {};
      const researchConfig: ResearchConfig = { ...DEFAULT_RESEARCH_CONFIG, ...(request.researchConfig ?? {}) };
      const requiredBars = requiredResearchBars(researchConfig, options);
      // 日期控件的结束日按“包含该日”传入，常会落到未来的下一个 UTC 00:00。
      // 所有研究、回补与交易统一裁到最近一个完整收盘 5m bar，避免未来 cutoff。
      const dataEndTime = Math.min(request.endTime, Math.floor(Date.now() / BAR_MS) * BAR_MS);
      if (dataEndTime <= request.startTime) throw new Error('回测区间尚无完整收盘的 5m K 线');
      if (dataEndTime < request.endTime) warnings.push(`请求结束时间包含尚未收盘时段，实际数据截止已对齐到 ${new Date(dataEndTime).toISOString()}`);
      const dates = decisionCalendar(request.startTime, dataEndTime);
      if (!dates.length) throw new Error('回测区间没有 UTC 日决策点');
      // 决策日向下对齐到 UTC 00:00，可能早于用户选择的日内 startTime。
      // 预热必须从首个实际决策点向前计算，否则首日会平白少掉数小时研究历史。
      const historyStart = dates[0]! - requiredBars * BAR_MS;
      this.repository.addEvent(runId, 'decision_calendar_built', { requestedDays: dates.length, firstDecisionTime: dates[0], lastDecisionTime: dates.at(-1), requestedEndTime: request.endTime, dataEndTime });
      const savedUniverses = new Map(this.repository.universes(runId).map((universe) => [universe.decisionTime, universe]));
      const savedSelections = new Map(this.repository.selections(runId).map((selection) => [selection.decisionTime, selection]));
      const plannedUniverses = new Map<number, DailyMarketUniverseSnapshot>();
      const symbolsToBackfill = new Set<string>();
      const readinessSymbols = new Set<string>();
      let readiness: CandleReadiness | null = null;
      let excludedSymbols: PipelineExcludedSymbol[] = [];
      let backfillSummary: IngestSummary | null = null;
      const needsDailyCandles = request.marketUniverseMode === 'daily_candle_notional'
        || request.marketUniverseMode === 'official_asset_ctx_archive'
        || request.fallbackPolicy === 'best_available';
      if (request.backfill !== false && needsDailyCandles) {
        const dailySymbols = this.markets.allKnownSymbols();
        if (dailySymbols.length) {
          this.repository.update(runId, { stage: 'data_readiness', progress: 0.01 });
          const dailySummary = await this.ingest.backfillSymbols(dailySymbols, {
            startTime: historyStart,
            endTime: dataEndTime,
            includeCandles: false,
            includeDailyCandles: true,
            includeFunding: false,
          });
          if (dailySummary.failed) warnings.push(`${dailySummary.failed} 个历史市场日 K 回补失败，相关决策日可能不可用`);
        }
      }
      if (request.backfill !== false && request.marketUniverseMode !== 'current_top50') {
        // 先用独立日 K / 历史快照冻结每日 Top 50，再只为这些市场下载高频 5m。
        // 这样市场池发现无需全量下载每个市场的 5m 历史。
        for (const decisionTime of dates) {
          const universe = savedUniverses.get(decisionTime) ?? await this.buildUniverse(runId, decisionTime, request);
          plannedUniverses.set(decisionTime, universe);
          if (!savedUniverses.has(decisionTime)) this.repository.saveUniverse(runId, universe);
          for (const symbol of universe.symbols) {
            symbolsToBackfill.add(symbol);
            readinessSymbols.add(symbol);
          }
        }
      }
      if (request.backfill !== false && symbolsToBackfill.size) {
        const symbols = [...symbolsToBackfill];
        if (symbols.length) {
          const inspectedSymbols = [...(readinessSymbols.size ? readinessSymbols : symbolsToBackfill)];
          const readinessUpdateEvery = Math.max(1, Math.ceil(symbols.length / 20));
          readiness = inspectCandleReadiness({
            bars: this.history.candles(inspectedSymbols, historyStart, dataEndTime),
            symbols: inspectedSymbols,
            requiredBars,
            endTime: dataEndTime,
          });
          excludedSymbols = excludedFromReadiness(readiness);
          this.repository.update(runId, { stage: 'data_readiness', progress: 0.02, readiness, excludedSymbols });
          backfillSummary = await this.ingest.backfillSymbols(symbols, {
            startTime: historyStart,
            endTime: dataEndTime,
            minimumBars: requiredBars,
            includeFunding: false,
            onSymbolCompleted: (_result, completed, total) => {
              if (completed < total && completed % readinessUpdateEvery !== 0) return;
              readiness = inspectCandleReadiness({
                bars: this.history.candles(inspectedSymbols, historyStart, dataEndTime),
                symbols: inspectedSymbols,
                requiredBars,
                endTime: dataEndTime,
              });
              excludedSymbols = excludedFromReadiness(readiness);
              this.repository.update(runId, {
                stage: 'data_readiness',
                progress: 0.02 + (completed / Math.max(1, total)) * 0.16,
                readiness,
                excludedSymbols,
              });
            },
          });
          if (backfillSummary.failed) warnings.push(`${backfillSummary.failed} 个历史市场回补失败，相关日期会标记 unavailable`);
        }
      }
      if (readiness) {
        const failedSymbols = new Set((backfillSummary?.results ?? []).filter((item) => item.error).map((item) => item.symbol));
        const inspectedSymbols = [...(readinessSymbols.size ? readinessSymbols : symbolsToBackfill)];
        readiness = inspectCandleReadiness({
          bars: this.history.candles(inspectedSymbols, historyStart, dataEndTime),
          symbols: inspectedSymbols,
          requiredBars,
          endTime: dataEndTime,
        });
        excludedSymbols = excludedFromReadiness(readiness, failedSymbols);
        if (excludedSymbols.length) warnings.push(`行情校验排除 ${excludedSymbols.length} 个市场，不进入配对研究`);
        this.repository.update(runId, { stage: 'universe_build', progress: 0.2, readiness, excludedSymbols, warnings });
      }
      const schedule: DailyPairSelectionSnapshot[] = [];
      for (let index = 0; index < dates.length; index += 1) {
        this.assertActive(runId, signal);
        const decisionTime = dates[index]!;
        const effectiveUntil = dates[index + 1] ?? dataEndTime;
        this.repository.update(runId, { stage: 'universe_build', progress: 0.05 + index / dates.length * 0.15 });
        const universe = plannedUniverses.get(decisionTime) ?? savedUniverses.get(decisionTime) ?? await this.buildUniverse(runId, decisionTime, request);
        if (!savedUniverses.has(decisionTime)) this.repository.saveUniverse(runId, universe);
        this.repository.addEvent(runId, universe.status === 'ready' || universe.status === 'degraded' ? 'daily_universe_built' : 'daily_universe_unavailable', { decisionTime, effectiveFrom: universe.effectiveFrom, marketUniverseId: universe.id, source: universe.source, actualSource: universe.actualSource, requestedSource: universe.requestedSource, universeHash: universe.hash, requestedSymbolCount: universe.symbols.length, warning: universe.warning });
        this.repository.update(runId, { stage: 'daily_research', progress: 0.2 + index / dates.length * 0.55 });
        const savedSelection = savedSelections.get(decisionTime);
        if (savedSelection) {
          schedule.push(savedSelection);
          continue;
        }
        let selection: DailyPairSelectionSnapshot;
        try {
          selection = await this.researchDay({ runId, decisionTime, effectiveUntil, universe, request, requiredBars, signal });
          const event = selection.status === 'ready'
            ? 'daily_research_completed'
            : selection.status === 'empty'
              ? 'daily_research_empty'
              : selection.status === 'unavailable'
                ? 'daily_research_unavailable'
                : 'daily_research_failed';
          this.repository.addEvent(runId, event, { decisionTime, effectiveFrom: selection.effectiveFrom, marketUniverseId: selection.marketUniverseId, researchRunId: selection.researchRunId, selectedPairCount: selection.pairs.length, readySymbolCount: selection.readySymbolCount ?? 0 });
        } catch (error) {
          if (signal.aborted) throw error;
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`${new Date(decisionTime).toISOString()} daily research failed: ${message}`);
          selection = { decisionTime, effectiveFrom: universe.effectiveFrom, effectiveUntil, marketUniverseId: universe.id, researchRunId: null, status: 'failed', pairs: [], warnings: [message], requestedSymbolCount: universe.symbols.length, readySymbolCount: 0, excludedSymbolCount: universe.symbols.length, dataCutoff: decisionTime, datasetVersion: null };
        }
        this.repository.saveSelection(runId, selection);
        schedule.push(selection);
        this.repository.update(runId, { stage: 'selection_schedule', progress: 0.2 + (index + 1) / dates.length * 0.55, warnings });
      }

      this.assertActive(runId, signal);
      const involvedSymbols = [...new Set(schedule.flatMap((selection) => selection.pairs.flatMap((pair) => [pair.pair.leader, pair.pair.follower])))];
      this.repository.addEvent(runId, 'daily_selection_frozen', { selectedPairCount: schedule.reduce((sum, selection) => sum + selection.pairs.length, 0), decisionDays: schedule.length });
      this.repository.update(runId, { stage: 'portfolio_backtest', progress: 0.78, warnings });
      const backtestStart = historyStart;
      if (request.backfill !== false && involvedSymbols.length) {
        const fundingBackfill = await this.ingest.backfillSymbols(involvedSymbols, {
          startTime: backtestStart,
          endTime: dataEndTime,
          includeCandles: false,
          includeFunding: true,
        });
        if (fundingBackfill.failed) warnings.push(`${fundingBackfill.failed} 个入选市场 funding 回补失败；缺失小时按回测缺失口径处理`);
      }
      const bars = this.history.candles(involvedSymbols, backtestStart, dataEndTime);
      const barsBySymbol = groupCandles(bars);
      const series: BacktestSeries[] = involvedSymbols.map((symbol) => ({ symbol, bars: barsBySymbol.get(symbol) ?? [], funding: this.history.funding(symbol, backtestStart, dataEndTime) }));
      const datasetVersion = involvedSymbols.length ? computeCoverage({ rows: bars.map((bar) => ({ symbol: bar.symbol, timestamp: bar.timestamp, closeTimestamp: bar.closeTimestamp })), symbols: involvedSymbols, requestedStart: backtestStart, requestedEnd: dataEndTime }).datasetVersion : null;
      let dynamicResult: WalkForwardBacktestResult;
      this.repository.addEvent(runId, 'dynamic_backtest_started', { symbolCount: involvedSymbols.length, decisionDays: schedule.length });
      if (!involvedSymbols.length) {
        dynamicResult = runDynamicPortfolioBacktest({ schedule, series: [], config: request.backtestConfig, startTime: request.startTime, endTime: dataEndTime, datasetVersion, dataCutoff: dataEndTime, strategyVersion: PORTFOLIO_STRATEGY_VERSION });
      } else {
        dynamicResult = await runInWorker('dynamicBacktestWorker', { schedule, series, config: request.backtestConfig ?? {}, startTime: request.startTime, endTime: dataEndTime, datasetVersion, dataCutoff: dataEndTime, strategyVersion: PORTFOLIO_STRATEGY_VERSION }, { signal, onProgress: (progress) => this.repository.update(runId, { progress: 0.78 + progress * 0.17, stage: 'portfolio_backtest' }) });
      }
      dynamicResult.universes = this.repository.universes(runId);
      dynamicResult.marketUniverseMode = request.marketUniverseMode;
      dynamicResult.fallbackPolicy = request.fallbackPolicy;
      dynamicResult.survivorBias = request.marketUniverseMode === 'current_top50';
      if (dynamicResult.survivorBias) dynamicResult.warnings.push('survivorBias=true：当前 Top 50 对照口径不代表历史可交易市场池');
      dynamicResult.researchStrategyVersion = RESEARCH_STRATEGY_VERSION;
      dynamicResult.backtestStrategyVersion = PORTFOLIO_STRATEGY_VERSION;
      dynamicResult.trendConfigVersion = TREND_CONFIG_VERSION;
      this.repository.updateVersions(runId, { datasetVersion: dynamicResult.datasetVersion, researchStrategyVersion: dynamicResult.researchStrategyVersion, backtestStrategyVersion: dynamicResult.backtestStrategyVersion, featureEngineVersion: dynamicResult.featureEngineVersion, trendConfigVersion: dynamicResult.trendConfigVersion });
      const readyDays = schedule.filter((selection) => selection.status === 'ready').length;
      const emptyDays = schedule.filter((selection) => selection.status === 'empty').length;
      const unavailableDays = schedule.filter((selection) => selection.status === 'unavailable').length;
      const failedDays = schedule.filter((selection) => selection.status === 'failed').length;
      for (const universe of this.repository.universes(runId)) {
        for (const warning of universe.warnings) if (!warnings.includes(warning)) warnings.push(warning);
      }
      const noResearchRan = readyDays === 0 && emptyDays === 0;
      const terminalError = noResearchRan
        ? `所有 ${schedule.length} 个决策日均因市场池或 5m 历史覆盖不足而不可用，滚动评分未执行`
        : null;
      const status = noResearchRan
        ? 'failed'
        : failedDays || unavailableDays
          ? 'partial_failed'
          : 'completed';
      this.repository.update(runId, { status, stage: 'completed', progress: 1, result: dynamicResult, warnings: [...warnings, ...dynamicResult.warnings], error: terminalError });
      this.repository.addEvent(runId, 'dynamic_backtest_completed', { selectedPairCount: schedule.reduce((sum, selection) => sum + selection.pairs.length, 0), tradeCount: dynamicResult.trades.length, failedDays });
      structuredLog({ level: 'info', module: 'walkForwardManager', stage: 'walk_forward_completed', operation: 'walkForward', walkForwardRunId: runId, durationMs: 0, selectedPairCount: dynamicResult.selectedPairCount, dataCutoff: dataEndTime });
    } catch (error) {
      if (!signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        this.repository.update(runId, { status: 'failed', stage: 'reporting', error: message, warnings });
        this.repository.addEvent(runId, 'walk_forward_failed', { error: message });
        structuredLog({ level: 'error', module: 'walkForwardManager', stage: 'walk_forward_failed', operation: 'walkForward', walkForwardRunId: runId, error: message });
      }
    } finally {
      this.active.delete(runId);
    }
  }
}
