import type {
  PairResearchResult,
  PipelineExcludedSymbol,
  PipelinePairBacktest,
  PipelineRankingRow,
  PipelineResult,
  PipelineRunRequest,
  PipelineRunView,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
  ResearchConfig,
  RollingResearchResult,
} from '../../../shared/types.js';
import { DEFAULT_BACKFILL_DAYS, PORTFOLIO_STRATEGY_VERSION, RESEARCH_STRATEGY_VERSION, TREND_CONFIG_VERSION, HOUR_MS } from '../../../shared/constants.js';
import { DEFAULT_RESEARCH_CONFIG, type ResearchSeries, type RollingResearchOptions } from '../research/engine.js';
import { requiredResearchBars } from '../research/requirements.js';
import { computeCoverage, inspectCandleReadiness } from './dataCoverage.js';
import type { MarketHistoryRepository } from './klineIngest.js';
import { BackfillManager } from './backfillManager.js';
import type { MarketDataService } from './marketData.js';
import type { MarketRepository } from '../repositories/markets.js';
import { PipelineRunRepository } from '../repositories/pipelineRuns.js';
import { BacktestRunTaskRepository, ResearchRunTaskRepository } from '../repositories/runs.js';
import { runInWorker } from './workerRunner.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { structuredLog } from '../util/structuredLog.js';
import { FEATURE_ENGINE_VERSION } from '../frames/types.js';
const PIPELINE_BACKFILL_POLL_MS = 700;
const PAIR_BACKTEST_CONCURRENCY = 2;

interface BacktestSeries {
  symbol: string;
  bars: Awaited<ReturnType<MarketHistoryRepository['candles']>>;
  funding: Awaited<ReturnType<MarketHistoryRepository['funding']>>;
}

function bodyRecord(value: unknown): Record<string, unknown> {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTerminalBackfill(status: string): boolean {
  return ['completed', 'partial_failed', 'failed', 'cancelled'].includes(status);
}

export class PipelineManager {
  private readonly active = new Map<string, AbortController>();
  private readonly queue = new Set<string>();

  constructor(
    private readonly repository: PipelineRunRepository,
    private readonly marketData: MarketDataService,
    private readonly markets: MarketRepository,
    private readonly history: MarketHistoryRepository,
    private readonly backfills: BackfillManager,
    private readonly researchRuns: ResearchRunTaskRepository,
    private readonly backtestRuns: BacktestRunTaskRepository,
  ) {}

  create(request: PipelineRunRequest): string {
    const endTime = typeof request.endTime === 'number' && Number.isFinite(request.endTime) && request.endTime > 0
      ? request.endTime
      : Date.now();
    const id = this.repository.create({
      ...request,
      // A pipeline is persisted and may be resumed after a restart.  Pin its
      // child tasks to the current engine namespace so old results cannot be
      // silently reused.
      rollingOptions: { ...(request.rollingOptions ?? {}), strategyVersion: RESEARCH_STRATEGY_VERSION },
    }, endTime);
    this.enqueue(id);
    structuredLog({ level: 'info', module: 'pipelineManager', stage: 'pipeline_created', operation: 'pipeline', pipelineRunId: id, dataCutoff: endTime });
    return id;
  }

  resume(): void {
    for (const run of this.repository.listActive()) {
      const requestedVersion = run.request?.rollingOptions?.strategyVersion;
      if (requestedVersion !== RESEARCH_STRATEGY_VERSION) {
        this.repository.update(run.id, { status: 'failed', error: '旧 pipeline 结果已废弃，请重新运行当前版本' });
        continue;
      }
      this.enqueue(run.id);
    }
  }

  get(id: string): PipelineRunView | null {
    return this.repository.get(id);
  }

  latest(): PipelineRunView | null {
    const run = this.repository.latest();
    if (run?.result && (
      run.result.research.strategyVersion !== RESEARCH_STRATEGY_VERSION
      || (run.result.portfolioBacktest && run.result.portfolioBacktest.strategyVersion !== PORTFOLIO_STRATEGY_VERSION)
      || run.result.research.featureEngineVersion !== FEATURE_ENGINE_VERSION
      || (run.result.portfolioBacktest && run.result.portfolioBacktest.featureEngineVersion !== BACKTEST_FEATURE_ENGINE_VERSION)
    )) return null;
    return run;
  }

  cancel(id: string): boolean {
    const run = this.repository.get(id);
    if (!run || !['queued', 'running'].includes(run.status)) return false;
    this.active.get(id)?.abort();
    if (run.backfillRunId) this.backfills.cancel(run.backfillRunId);
    if (run.researchRunId) this.researchRuns.cancel(run.researchRunId);
    for (const child of run.pairBacktests) if (child.runId) this.backtestRuns.cancel(child.runId);
    if (run.portfolioBacktestRunId) this.backtestRuns.cancel(run.portfolioBacktestRunId);
    this.repository.update(id, { status: 'cancelled', error: 'cancelled by user' });
    structuredLog({ level: 'warn', module: 'pipelineManager', stage: 'pipeline_cancelled', operation: 'pipeline', pipelineRunId: id });
    return true;
  }

  private enqueue(id: string): void {
    if (this.queue.has(id)) return;
    this.queue.add(id);
    void this.execute(id).finally(() => this.queue.delete(id));
  }

  private assertActive(id: string, signal: AbortSignal): PipelineRunView {
    const run = this.repository.get(id);
    if (!run) throw new Error('pipeline 运行不存在');
    if (signal.aborted || run.status === 'cancelled') throw new Error('pipeline cancelled');
    return run;
  }

  private update(id: string, patch: Parameters<PipelineRunRepository['update']>[1]): void {
    this.repository.update(id, patch);
    const run = this.repository.get(id);
    structuredLog({
      level: 'info', module: 'pipelineManager', stage: patch.stage ?? run?.stage ?? 'running',
      status: patch.status ?? run?.status, progress: patch.progress ?? run?.progress,
      operation: 'pipeline', pipelineRunId: id, snapshotId: patch.snapshotId ?? run?.snapshotId,
      symbolCount: patch.symbols?.length ?? run?.symbols.length, requiredBars: patch.requiredBars ?? run?.requiredBars,
      researchRunId: patch.researchRunId ?? run?.researchRunId,
      backtestRunId: patch.portfolioBacktestRunId ?? undefined,
      datasetVersion: run?.result?.research.datasetVersion ?? null,
      dataCutoff: patch.endTime ?? run?.endTime,
      error: patch.error,
    });
  }

  private async execute(id: string): Promise<void> {
    const controller = new AbortController();
    this.active.set(id, controller);
    let partialFailure = false;
    try {
      let run = this.assertActive(id, controller.signal);
      const request = run.request ?? {};
      const endTime = run.endTime;
      const days = typeof request.days === 'number' && request.days > 0 ? Math.trunc(request.days) : DEFAULT_BACKFILL_DAYS;
      const startTime = endTime - days * 24 * HOUR_MS;
      const config: ResearchConfig = { ...DEFAULT_RESEARCH_CONFIG, ...(request.researchConfig ?? {}) };
      const options: RollingResearchOptions = { ...(request.rollingOptions ?? {}) };
      const requiredBars = requiredResearchBars(config, options);

      this.update(id, { status: 'running', stage: 'snapshot', progress: 0.02, requiredBars });
      // 服务重启恢复时优先使用已持久化的快照，不能在运行中静默换池。
      const snapshot = run.snapshotId
        ? this.markets.getSnapshot(run.snapshotId)
        : request.snapshotId
          ? this.markets.getSnapshot(request.snapshotId)
          : await this.marketData.rankings(true);
      if (!snapshot) throw new Error('指定的市场快照不存在');
      const snapshotSymbols = snapshot.rankings.slice(0, 50).map((item) => item.symbol);
      const requestedSymbols = run.symbols.length ? run.symbols : request.symbols?.length ? request.symbols : snapshotSymbols;
      const allowed = new Set(snapshotSymbols);
      const symbols = requestedSymbols.filter((symbol, index) => allowed.has(symbol) && requestedSymbols.indexOf(symbol) === index).slice(0, 50);
      if (symbols.length < 2) throw new Error('固定快照中的有效研究标的不满两个');
      this.update(id, { snapshotId: snapshot.id, symbols, endTime, requiredBars, stage: 'readiness', progress: 0.08 });
      structuredLog({ level: 'info', module: 'pipelineManager', stage: 'snapshot_locked', operation: 'pipeline', pipelineRunId: id, snapshotId: snapshot.id, symbolCount: symbols.length, dataCutoff: endTime });

      let bars = this.history.candles(symbols, startTime, endTime);
      let readiness = inspectCandleReadiness({ bars, symbols, requiredBars, endTime });
      this.update(id, { readiness, progress: 0.16 });
      structuredLog({ level: 'info', module: 'pipelineManager', stage: 'readiness_checked', operation: 'pipeline', pipelineRunId: id, snapshotId: snapshot.id, symbolCount: symbols.length, readyCount: readiness.symbols.filter((item) => item.enoughBars && item.fresh).length, requiredBars, dataCutoff: endTime });

      let backfillRunId: string | null = run.backfillRunId ?? null;
      let backfillStatus = 'completed';
      const missing = readiness.symbols.filter((item) => !item.enoughBars || !item.fresh).map((item) => item.symbol);
      if (missing.length) {
        this.assertActive(id, controller.signal);
        this.update(id, { stage: 'backfill', progress: 0.18 });
        const existingBackfill = backfillRunId ? this.backfills.get(backfillRunId) : null;
        if (!existingBackfill || !isTerminalBackfill(existingBackfill.status)) {
          // 进程重启后未完成任务没有活跃 worker，创建新的可恢复子任务；
          // 已完成的子任务则绝不重复创建。
          backfillRunId = this.backfills.run({
            days, startTime, endTime, symbols: missing, minimumBars: requiredBars,
            pipelineRunId: id,
            onSymbolCompleted: (result) => {
              structuredLog({ level: result.error ? 'warn' : 'info', module: 'pipelineManager', stage: 'backfill_symbol_completed', operation: 'pipeline', pipelineRunId: id, backfillRunId, symbol: result.symbol, savedBars: result.candles, error: result.error });
            },
          });
          this.update(id, { backfillRunId });
        }
        structuredLog({ level: 'info', module: 'pipelineManager', stage: 'backfill_started', operation: 'pipeline', pipelineRunId: id, backfillRunId, symbolCount: missing.length, requiredBars, dataCutoff: endTime });
        if (!backfillRunId) throw new Error('回补任务创建失败');
        const backfill = await this.waitForBackfill(backfillRunId, controller.signal, (state) => {
          const liveBars = this.history.candles(symbols, startTime, endTime);
          const liveReadiness = inspectCandleReadiness({ bars: liveBars, symbols, requiredBars, endTime });
          this.update(id, {
            readiness: liveReadiness,
            progress: 0.18 + Math.min(0.1, state.progress * 0.1),
          });
        });
        backfillStatus = backfill.status;
        partialFailure = backfill.status === 'partial_failed' || backfill.status === 'failed';
        structuredLog({ level: partialFailure ? 'warn' : 'info', module: 'pipelineManager', stage: 'backfill_completed', operation: 'pipeline', pipelineRunId: id, backfillRunId, status: backfill.status, error: backfill.error });
      }

      this.assertActive(id, controller.signal);
      this.update(id, { stage: 'verify', progress: 0.28 });
      bars = this.history.candles(symbols, startTime, endTime);
      readiness = inspectCandleReadiness({ bars, symbols, requiredBars, endTime });
      const backfill = backfillRunId ? this.backfills.get(backfillRunId) : null;
      const failedSymbols = new Set((backfill?.result?.results ?? []).filter((result) => result.error).map((result) => result.symbol));
      const excludedSymbols: PipelineExcludedSymbol[] = readiness.symbols
        .filter((item) => !(item.enoughBars && item.fresh))
        .map((item) => ({
          symbol: item.symbol,
          reason: failedSymbols.has(item.symbol) ? 'backfill_failed' : !item.enoughBars ? 'insufficient_bars' : 'stale',
          barCount: item.barCount,
          missingBars: item.missingBars,
          latestTimestamp: item.latestTimestamp,
          staleByMs: item.staleByMs,
        }));
      const readySymbols = readiness.symbols.filter((item) => item.enoughBars && item.fresh).map((item) => item.symbol);
      this.update(id, { readiness, excludedSymbols, progress: 0.34 });
      structuredLog({ level: 'info', module: 'pipelineManager', stage: 'readiness_verified', operation: 'pipeline', pipelineRunId: id, readyCount: readySymbols.length, excludedCount: excludedSymbols.length, requiredBars, dataCutoff: endTime });
      if (readySymbols.length < 2) {
        this.update(id, { status: 'failed', stage: 'verify', progress: 1, error: '回补后仍没有至少两个满足 bar 数量和新鲜度的研究标的' });
        return;
      }

      const readyBars = this.history.candles(readySymbols, startTime, endTime);
      const coverage = computeCoverage({ rows: readyBars.map((bar) => ({ symbol: bar.symbol, timestamp: bar.timestamp, closeTimestamp: bar.closeTimestamp })), symbols: readySymbols, requestedStart: startTime, requestedEnd: endTime });
      const warnings: string[] = [];
      if (!coverage.complete) warnings.push('行情存在中间缺口；本次研究禁用缓存，datasetVersion=null。');
      if (excludedSymbols.length) warnings.push(`有 ${excludedSymbols.length} 个标的未达到研究门槛，已从固定 Top 50 排除。`);
      const grouped = groupCandles(readyBars);
      const researchSeries: ResearchSeries[] = readySymbols.map((symbol) => ({ symbol, bars: grouped.get(symbol) ?? [] }));
      const serializableSeries = researchSeries.map((series) => ({ symbol: series.symbol, bars: series.bars.map((bar) => bar.timestamp) }));

      this.assertActive(id, controller.signal);
      this.update(id, { stage: 'research', progress: 0.36, warnings });
      let researchRunId = run.researchRunId;
      const existingResearch = researchRunId ? this.researchRuns.getById(researchRunId) : null;
      const expectedResearchVersion = RESEARCH_STRATEGY_VERSION;
      const existingResearchResult = existingResearch?.result as RollingResearchResult | null | undefined;
      const reusableResearch = existingResearch?.status === 'completed'
        && !!existingResearchResult
        && existingResearch.strategyVersion === expectedResearchVersion
        && (existingResearch.datasetVersion ?? null) === (coverage.datasetVersion ?? null)
        && existingResearch.dataCutoff === endTime
        && existingResearchResult.strategyVersion === expectedResearchVersion;
      let researchResult: RollingResearchResult;
      if (reusableResearch) {
        researchResult = existingResearchResult;
      } else {
        researchRunId = this.researchRuns.create({
          config: { symbols: readySymbols, config, options, series: serializableSeries, readiness, coverage },
          strategyVersion: expectedResearchVersion,
          datasetVersion: coverage.datasetVersion,
          dataCutoff: endTime,
        });
        this.update(id, { researchRunId });
        structuredLog({ level: 'info', module: 'pipelineManager', stage: 'research_started', operation: 'pipeline', pipelineRunId: id, researchRunId, datasetVersion: coverage.datasetVersion, dataCutoff: endTime, strategyVersion: expectedResearchVersion });
        researchResult = await this.runResearchChild(id, researchRunId, researchSeries, config, {
          ...options,
          strategyVersion: expectedResearchVersion,
          datasetVersion: coverage.datasetVersion,
          dataCutoff: endTime,
        }, controller.signal);
      }
      const research = researchResult as RollingResearchResult;
      structuredLog({ level: 'info', module: 'pipelineManager', stage: 'research_funnel_completed', operation: 'pipeline', pipelineRunId: id, researchRunId, hypothesisCount: research.summary.hypothesisCount, fdrPassedCount: research.summary.fdrPassedCount, permutationPassedCount: research.summary.permutationPassedCount, stableCandidateCount: research.pairs.length });

      if (!research.pairs.length) {
        if (partialFailure) warnings.push(`行情回补任务 ${backfillStatus}；研究阶段会按共同样本结果保留连续评分状态。`);
        const emptyResult: PipelineResult = { research, ranking: [], portfolioBacktest: null, warnings };
        this.update(id, { status: partialFailure ? 'partial_failed' : 'completed_empty', stage: 'completed', progress: 1, result: emptyResult, warnings });
        structuredLog({ level: 'info', module: 'pipelineManager', stage: 'research_empty', operation: 'pipeline', pipelineRunId: id, researchRunId, stableCandidateCount: 0 });
        return;
      }

      const previousPairBacktests = new Map(run.pairBacktests.map((item) => [item.pairId, item]));
      let pairBacktests: PipelinePairBacktest[] = research.pairs.map((pair) => previousPairBacktests.get(pair.pairId) ?? ({ pairId: pair.pairId, runId: null, status: 'pending', error: null }));
      this.update(id, { stage: 'pair_backtests', progress: 0.54, pairBacktests });
      const pairResults = await this.runPairBacktests(id, pairBacktests, research.pairs, researchSeries, request.backtestConfig ?? {}, coverage.datasetVersion, endTime, controller.signal);
      pairBacktests = pairResults.items;
      partialFailure ||= pairResults.failed > 0;

      let portfolioBacktest: PortfolioBacktestResult | null = null;
      const successfulPairs = research.pairs.filter((pair) => pairBacktests.find((item) => item.pairId === pair.pairId)?.status === 'completed');
      if (request.runPortfolioBacktest !== false && successfulPairs.length) {
        this.update(id, { stage: 'portfolio_backtest', progress: 0.84, pairBacktests });
        const previousPortfolioRunId = this.repository.get(id)?.portfolioBacktestRunId ?? null;
        const previousPortfolio = previousPortfolioRunId ? this.backtestRuns.getById(previousPortfolioRunId) : null;
        const previousPortfolioResult = previousPortfolio?.result as PortfolioBacktestResult | null | undefined;
        const reusablePortfolio = previousPortfolio?.status === 'completed'
          && !!previousPortfolioResult
          && previousPortfolio.strategyVersion === PORTFOLIO_STRATEGY_VERSION
          && (previousPortfolio.datasetVersion ?? null) === (coverage.datasetVersion ?? null)
          && previousPortfolio.dataCutoff === endTime
          && previousPortfolioResult.strategyVersion === PORTFOLIO_STRATEGY_VERSION;
        if (reusablePortfolio) {
          portfolioBacktest = previousPortfolioResult;
        } else {
          const portfolioRunId = this.backtestRuns.create({ config: { pairs: successfulPairs.map((pair) => pair.pairId), config: request.backtestConfig ?? {} }, strategyVersion: PORTFOLIO_STRATEGY_VERSION, datasetVersion: coverage.datasetVersion, dataCutoff: endTime });
          this.update(id, { portfolioBacktestRunId: portfolioRunId });
          try {
            portfolioBacktest = await runInWorker('backtestWorker', { pairs: successfulPairs, series: this.toBacktestSeries(researchSeries, readySymbols, startTime, endTime), config: request.backtestConfig ?? {}, datasetVersion: coverage.datasetVersion, dataCutoff: endTime, strategyVersion: PORTFOLIO_STRATEGY_VERSION }, { signal: controller.signal, onProgress: (progress) => this.backtestRuns.updateStatus(portfolioRunId, { progress }) });
            this.backtestRuns.updateStatus(portfolioRunId, { status: 'completed', progress: 1, stage: 'completed', result: portfolioBacktest });
            structuredLog({ level: 'info', module: 'pipelineManager', stage: 'portfolio_backtest_completed', operation: 'pipeline', pipelineRunId: id, backtestRunId: portfolioRunId });
          } catch (error) {
            partialFailure = true;
            const message = errorMessage(error);
            this.backtestRuns.updateStatus(portfolioRunId, { status: controller.signal.aborted ? 'cancelled' : 'failed', stage: controller.signal.aborted ? 'cancelled' : 'worker', error: message });
            warnings.push(`组合回测失败：${message}`);
          }
        }
      }

      this.assertActive(id, controller.signal);
      this.update(id, { stage: 'ranking', progress: 0.94, pairBacktests });
      const ranking = this.buildRanking(research.pairs, pairBacktests);
      const result: PipelineResult = { research, ranking, portfolioBacktest, warnings };
      this.update(id, { status: partialFailure ? 'partial_failed' : 'completed', stage: 'completed', progress: 1, result, warnings });
      structuredLog({ level: 'info', module: 'pipelineManager', stage: 'ranking_completed', operation: 'pipeline', pipelineRunId: id, status: partialFailure ? 'partial_failed' : 'completed', symbolCount: readySymbols.length });
    } catch (error) {
      const current = this.repository.get(id);
      if (controller.signal.aborted || current?.status === 'cancelled' || errorMessage(error) === 'pipeline cancelled') {
        this.repository.update(id, { status: 'cancelled', error: 'cancelled by user' });
      } else {
        const message = errorMessage(error);
        this.repository.update(id, { status: 'failed', stage: current?.stage ?? 'completed', progress: 1, error: message });
        structuredLog({ level: 'error', module: 'pipelineManager', stage: 'pipeline_failed', operation: 'pipeline', pipelineRunId: id, error: message });
      }
    } finally {
      this.active.delete(id);
    }
  }

  private async waitForBackfill(
    id: string,
    signal: AbortSignal,
    onProgress?: (run: NonNullable<ReturnType<BackfillManager['get']>>) => void,
  ): Promise<NonNullable<ReturnType<BackfillManager['get']>>> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastProgress = -1;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => { cleanup(); this.backfills.cancel(id); reject(new Error('pipeline cancelled')); };
      const poll = (): void => {
        if (signal.aborted) return onAbort();
        const run = this.backfills.get(id);
        if (!run) { cleanup(); reject(new Error(`回补任务 ${id} 不存在`)); return; }
        if (run.progress !== lastProgress) {
          lastProgress = run.progress;
          onProgress?.(run);
        }
        if (isTerminalBackfill(run.status)) { cleanup(); resolve(run); return; }
        timer = setTimeout(poll, PIPELINE_BACKFILL_POLL_MS);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      poll();
    });
  }

  private async runResearchChild(
    pipelineId: string,
    runId: string,
    series: ResearchSeries[],
    config: Partial<ResearchConfig>,
    options: RollingResearchOptions,
    signal: AbortSignal,
  ): Promise<RollingResearchResult> {
    this.researchRuns.updateStatus(runId, { stage: 'worker' });
    try {
      const result = await runInWorker('researchWorker', { series, config, options }, { signal, onProgress: (progress) => this.researchRuns.updateStatus(runId, { progress: 0.4 + progress * 0.6 }) });
      this.researchRuns.updateStatus(runId, { status: 'completed', progress: 1, stage: 'completed', result });
      return result as RollingResearchResult;
    } catch (error) {
      const message = errorMessage(error);
      this.researchRuns.updateStatus(runId, { status: signal.aborted ? 'cancelled' : 'failed', stage: signal.aborted ? 'cancelled' : 'worker', error: message });
      structuredLog({ level: signal.aborted ? 'warn' : 'error', module: 'pipelineManager', stage: signal.aborted ? 'pipeline_cancelled' : 'pipeline_failed', operation: 'researchChild', pipelineRunId: pipelineId, researchRunId: runId, error: message });
      throw error;
    }
  }

  private toBacktestSeries(series: ResearchSeries[], symbols: string[], startTime: number, endTime: number): BacktestSeries[] {
    return series.filter((item) => symbols.includes(item.symbol)).map((item) => ({ symbol: item.symbol, bars: item.bars, funding: this.history.funding(item.symbol, startTime, endTime) }));
  }

  private async runPairBacktests(
    pipelineId: string,
    items: PipelinePairBacktest[],
    pairs: PairResearchResult[],
    series: ResearchSeries[],
    config: Partial<PortfolioBacktestConfig>,
    datasetVersion: string | null,
    endTime: number,
    signal: AbortSignal,
  ): Promise<{ items: PipelinePairBacktest[]; failed: number }> {
    let cursor = 0;
    let failed = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted) throw new Error('pipeline cancelled');
        const index = cursor++;
        if (index >= pairs.length) return;
        const pair = pairs[index];
        if (!pair) return;
        const item = items[index];
        if (!item) return;
        const existingRun = item.runId ? this.backtestRuns.getById(item.runId) : null;
        const existingResult = existingRun?.result as PortfolioBacktestResult | null | undefined;
        const reusableBacktest = item.status === 'completed'
          && existingRun?.status === 'completed'
          && !!existingResult
          && existingRun.strategyVersion === PORTFOLIO_STRATEGY_VERSION
          && (existingRun.datasetVersion ?? null) === (datasetVersion ?? null)
          && existingRun.dataCutoff === endTime
          && existingResult.strategyVersion === PORTFOLIO_STRATEGY_VERSION;
        if (reusableBacktest) {
          item.result = existingResult;
          continue;
        }
        item.status = 'pending';
        item.error = null;
        const runId = this.backtestRuns.create({ config: { pairs: [pair.pairId], config }, strategyVersion: PORTFOLIO_STRATEGY_VERSION, datasetVersion, dataCutoff: endTime });
        item.runId = runId;
        item.status = 'running';
        this.repository.update(pipelineId, { pairBacktests: items, progress: 0.56 + (index / Math.max(1, pairs.length)) * 0.26 });
        structuredLog({ level: 'info', module: 'pipelineManager', stage: 'pair_backtest_started', operation: 'pipeline', pipelineRunId: pipelineId, backtestRunId: runId, pairId: pair.pairId, datasetVersion, dataCutoff: endTime });
        try {
          const result = await runInWorker('backtestWorker', { pairs: [pair], series: this.toBacktestSeries(series, [pair.leader, pair.follower], pair.startTimestamp, endTime), config, datasetVersion, dataCutoff: endTime, strategyVersion: PORTFOLIO_STRATEGY_VERSION }, { signal, onProgress: (progress) => this.backtestRuns.updateStatus(runId, { progress }) });
          item.status = 'completed';
          item.result = result as PortfolioBacktestResult;
          this.backtestRuns.updateStatus(runId, { status: 'completed', progress: 1, stage: 'completed', result });
          structuredLog({ level: 'info', module: 'pipelineManager', stage: 'pair_backtest_completed', operation: 'pipeline', pipelineRunId: pipelineId, backtestRunId: runId, pairId: pair.pairId });
        } catch (error) {
          failed += 1;
          item.status = signal.aborted ? 'cancelled' : 'failed';
          item.error = errorMessage(error);
          this.backtestRuns.updateStatus(runId, { status: item.status === 'cancelled' ? 'cancelled' : 'failed', stage: item.status === 'cancelled' ? 'cancelled' : 'worker', error: item.error });
          structuredLog({ level: signal.aborted ? 'warn' : 'error', module: 'pipelineManager', stage: 'pair_backtest_failed', operation: 'pipeline', pipelineRunId: pipelineId, backtestRunId: runId, pairId: pair.pairId, error: item.error });
        }
        this.repository.update(pipelineId, { pairBacktests: items, progress: 0.56 + ((index + 1) / Math.max(1, pairs.length)) * 0.26 });
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAIR_BACKTEST_CONCURRENCY, pairs.length) }, () => worker()));
    return { items, failed };
  }

  private buildRanking(pairs: PairResearchResult[], items: PipelinePairBacktest[]): PipelineRankingRow[] {
    const byId = new Map(items.map((item) => [item.pairId, item]));
    const ordered = [...pairs].sort((a, b) => b.score - a.score || (b.selectionRate ?? 0) - (a.selectionRate ?? 0) || a.pairId.localeCompare(b.pairId));
    return ordered.map((pair, index) => {
      const item = byId.get(pair.pairId);
      const metrics = item?.result?.metrics;
      const status = item?.status === 'completed' ? 'completed' : item?.status === 'cancelled' ? 'cancelled' : item?.status === 'failed' ? 'failed' : 'skipped';
      return {
        rank: index + 1,
        pairId: pair.pairId,
        leader: pair.leader,
        follower: pair.follower,
        researchScore: pair.score,
        foldsSelected: pair.foldsSelected ?? null,
        foldsTotal: pair.foldsTotal ?? null,
        selectionRate: pair.selectionRate ?? null,
        validationLagEdge: pair.validationLagEdge,
        permutationP: pair.pValue,
        backtestStatus: status,
        totalReturnPct: metrics?.totalReturnPct ?? null,
        sharpe: metrics?.sharpe ?? null,
        maxDrawdownPct: metrics?.maxDrawdownPct ?? null,
        winRate: metrics?.winRate ?? null,
        profitFactor: metrics?.profitFactor ?? null,
        tradeCount: metrics?.tradeCount ?? null,
        totalCosts: metrics ? metrics.totalFees + metrics.totalFunding + metrics.totalSlippage : null,
        error: item?.error ?? null,
      };
    });
  }
}
