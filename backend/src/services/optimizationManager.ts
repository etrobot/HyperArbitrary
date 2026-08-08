/**
 * 参数寻优任务管理：trade_only 与 joint 共用队列、取消、超时与终态保护。
 * 主线程统一写 SQLite；CPU 密集工作在 Worker 中执行。
 */
import type {
  CostScenarioMetric,
  JointFoldMetric,
  JointOptimizationResult,
  OptimizationAxis,
  OptimizationResult,
  OptimizationTrial,
  PairResearchResult,
  PortfolioBacktestConfig,
  ResearchCandidateResult,
  ResearchConfig,
  ResearchOptimizationAxis,
} from '../../../shared/types.js';
import {
  JOINT_OBJECTIVE_VERSION,
  JOINT_OPTIMIZATION_TIMEOUT_MS,
  RESULT_CACHE_NAMESPACE,
  TRADE_OPTIMIZATION_TIMEOUT_MS,
  TREND_CONFIG_VERSION,
} from '../../../shared/constants.js';
import type { OptimizerOptions } from '../optimization/optimizer.js';
import type { JointOptimizationInput } from '../optimization/jointOptimizer.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import type { ResearchSeries } from '../research/engine.js';
import { OptimizationRunRepository } from '../repositories/optimizations.js';
import { runInWorker } from './workerRunner.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { structuredLog } from '../util/structuredLog.js';

export interface OptimizationManagerJob {
  pairs: PairResearchResult[];
  series: BacktestSeries[];
  baseConfig: PortfolioBacktestConfig;
  axes: OptimizationAxis[];
  options?: OptimizerOptions;
  cacheKey?: string;
  strategyVersion?: string;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  timeoutMs?: number;
}

export interface JointOptimizationManagerJob {
  series: ResearchSeries[];
  baseResearchConfig: ResearchConfig;
  baseBacktestConfig: PortfolioBacktestConfig;
  researchAxes: ResearchOptimizationAxis[];
  tradeAxes: OptimizationAxis[];
  validation: JointOptimizationInput['validation'];
  costScenariosBps?: number[];
  budget: JointOptimizationInput['budget'];
  seed?: number;
  cacheKey?: string;
  researchStrategyVersion?: string;
  portfolioStrategyVersion?: string;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  timeoutMs?: number;
}

/** 创建任务时尚未准备 series；prepare 在队列中异步回补数据。 */
export type JointOptimizationDeferredSeed = Omit<JointOptimizationManagerJob, 'series' | 'datasetVersion' | 'cacheKey'>;

export class OptimizationManager {
  private readonly cancelled = new Set<string>();
  private readonly timedOut = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly cancelBuffers = new Map<string, Int32Array>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly repository: OptimizationRunRepository) {}

  /** 启动时调用：明确终止遗留 running，不自动恢复半截 Worker。 */
  resume(): void {
    const orphans = this.repository.listRunningIds();
    if (!orphans.length) return;
    const changes = this.repository.failOrphanRunning('服务重启后终止遗留 running 任务（不自动恢复）');
    structuredLog({
      level: 'warn',
      module: 'optimizationManager',
      stage: 'orphan_terminated',
      operation: 'optimization',
      count: changes,
      runIds: orphans,
    });
  }

  async run(job: OptimizationManagerJob): Promise<string> {
    const cacheKey = job.cacheKey ?? JSON.stringify({
      cacheNamespace: RESULT_CACHE_NAMESPACE,
      operation: 'optimization',
      pairs: job.pairs.map((pair) => pair.pairId).sort(),
      symbols: job.series.map((series) => series.symbol).sort(),
      baseConfig: job.baseConfig,
      axes: job.axes,
      options: job.options ?? {},
      datasetVersion: job.datasetVersion ?? null,
      dataCutoff: job.dataCutoff ?? null,
      strategyVersion: job.strategyVersion ?? null,
      featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION,
      trendConfigVersion: TREND_CONFIG_VERSION,
    });
    const cached = job.datasetVersion && cacheKey ? this.repository.findByCacheKey(cacheKey, job.strategyVersion) : null;
    if (cached) {
      structuredLog({ level: 'info', module: 'optimizationManager', stage: 'cache_hit', operation: 'optimization', runId: cached.id, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.strategyVersion, cacheHit: true });
      return cached.id;
    }
    const runId = this.repository.create(
      { pairs: job.pairs.map((p) => p.pairId), baseConfig: job.baseConfig, axes: job.axes },
      { cacheKey, strategyVersion: job.strategyVersion, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff },
    );
    structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_created', operation: 'optimization', runId, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.strategyVersion });
    this.enqueue(runId, job);
    return runId;
  }

  async runJoint(job: JointOptimizationManagerJob): Promise<string> {
    const cacheKey = job.cacheKey ?? this.jointCacheKey(job);
    const cached = job.datasetVersion && cacheKey ? this.repository.findByCacheKey(cacheKey, job.portfolioStrategyVersion) : null;
    if (cached) {
      structuredLog({ level: 'info', module: 'optimizationManager', stage: 'cache_hit', operation: 'jointOptimization', runId: cached.id, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.portfolioStrategyVersion, cacheHit: true });
      return cached.id;
    }
    const runId = this.repository.create(
      { mode: 'joint', baseResearchConfig: job.baseResearchConfig, baseBacktestConfig: job.baseBacktestConfig, researchAxes: job.researchAxes, tradeAxes: job.tradeAxes, validation: job.validation, costScenariosBps: job.costScenariosBps ?? null, budget: job.budget, seed: job.seed ?? null },
      { cacheKey, strategyVersion: job.portfolioStrategyVersion, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff },
    );
    structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_created', operation: 'jointOptimization', runId, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.portfolioStrategyVersion });
    this.enqueueJoint(runId, job);
    return runId;
  }

  /**
   * 立即创建 run 并返回 id；日 K/5m 回补与 Worker 在队列中异步执行，避免 HTTP 请求卡住无反馈。
   */
  startJointDeferred(
    seed: JointOptimizationDeferredSeed,
    prepare: () => Promise<Pick<JointOptimizationManagerJob, 'series' | 'datasetVersion'>>,
  ): string {
    const runId = this.repository.create(
      { mode: 'joint', baseResearchConfig: seed.baseResearchConfig, baseBacktestConfig: seed.baseBacktestConfig, researchAxes: seed.researchAxes, tradeAxes: seed.tradeAxes, validation: seed.validation, costScenariosBps: seed.costScenariosBps ?? null, budget: seed.budget, seed: seed.seed ?? null },
      { strategyVersion: seed.portfolioStrategyVersion, dataCutoff: seed.dataCutoff },
    );
    this.repository.updateStageForRunning(runId, 'preparing_data');
    structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_created', operation: 'jointOptimization', runId, dataCutoff: seed.dataCutoff, strategyVersion: seed.portfolioStrategyVersion });
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
        return;
      }
      try {
        this.repository.updateStageForRunning(runId, 'preparing_data');
        this.repository.updateProgress(runId, 0.01);
        const prepared = await prepare();
        if (this.cancelled.has(runId)) {
          this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
          return;
        }
        const job: JointOptimizationManagerJob = { ...seed, ...prepared };
        const cacheKey = this.jointCacheKey(job);
        this.repository.bindCacheMeta(runId, { cacheKey, datasetVersion: job.datasetVersion ?? null });
        const cached = job.datasetVersion ? this.repository.findByCacheKey(cacheKey, job.portfolioStrategyVersion) : null;
        if (cached?.result && cached.id !== runId) {
          structuredLog({ level: 'info', module: 'optimizationManager', stage: 'cache_hit', operation: 'jointOptimization', runId, cacheHit: true, cachedRunId: cached.id });
          this.repository.updateStatus(runId, { status: 'completed', stage: 'completed', progress: 1, result: cached.result });
          return;
        }
        await this.executeJointWorker(runId, job);
      } catch (error) {
        this.persistFailure(runId, error, 'jointOptimization');
      } finally {
        this.cancelled.delete(runId);
        this.timedOut.delete(runId);
      }
    });
    return runId;
  }

  private jointCacheKey(job: JointOptimizationManagerJob): string {
    return JSON.stringify({
      cacheNamespace: RESULT_CACHE_NAMESPACE,
      operation: 'jointOptimization',
      mode: 'joint',
      symbols: job.series.map((series) => series.symbol).sort(),
      baseResearchConfig: job.baseResearchConfig,
      baseBacktestConfig: job.baseBacktestConfig,
      researchAxes: job.researchAxes,
      tradeAxes: job.tradeAxes,
      validation: job.validation,
      costScenariosBps: job.costScenariosBps ?? null,
      budget: job.budget,
      seed: job.seed ?? null,
      datasetVersion: job.datasetVersion ?? null,
      dataCutoff: job.dataCutoff ?? null,
      researchStrategyVersion: job.researchStrategyVersion ?? null,
      portfolioStrategyVersion: job.portfolioStrategyVersion ?? null,
      featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION,
      trendConfigVersion: TREND_CONFIG_VERSION,
      objectiveVersion: JOINT_OBJECTIVE_VERSION,
    });
  }

  private enqueue(runId: string, job: OptimizationManagerJob): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
        return;
      }
      const timeoutMs = job.timeoutMs ?? TRADE_OPTIMIZATION_TIMEOUT_MS;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      try {
        const controller = new AbortController();
        const cancelBuffer = new Int32Array(new SharedArrayBuffer(4));
        this.activeControllers.set(runId, controller);
        this.cancelBuffers.set(runId, cancelBuffer);
        timeoutHandle = setTimeout(() => this.markTimedOut(runId), timeoutMs);
        this.repository.updateStatus(runId, { stage: 'worker' });
        const result = await runInWorker('optimizationWorker', {
          pairs: job.pairs,
          series: job.series,
          baseConfig: job.baseConfig,
          axes: job.axes,
          strategyVersion: job.strategyVersion,
          datasetVersion: job.datasetVersion,
          dataCutoff: job.dataCutoff,
          options: job.options ?? {},
          cancelBuffer: cancelBuffer.buffer,
        }, {
          signal: controller.signal,
          onProgress: (progress) => this.repository.updateProgress(runId, progress),
        }) as OptimizationResult;
        structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_completed', operation: 'optimization', runId, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.strategyVersion });
        this.repository.updateStatus(runId, { status: 'completed', stage: 'completed', progress: 1, result });
        this.repository.saveTrials(runId, result.trials);
        this.repository.saveSensitivity(runId, result.sensitivity);
      } catch (error) {
        this.persistFailure(runId, error, 'optimization');
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        this.activeControllers.delete(runId);
        this.cancelBuffers.delete(runId);
        this.cancelled.delete(runId);
        this.timedOut.delete(runId);
      }
    });
  }

  private enqueueJoint(runId: string, job: JointOptimizationManagerJob): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
        return;
      }
      try {
        await this.executeJointWorker(runId, job);
      } catch (error) {
        this.persistFailure(runId, error, 'jointOptimization');
      } finally {
        this.cancelled.delete(runId);
        this.timedOut.delete(runId);
      }
    });
  }

  private async executeJointWorker(runId: string, job: JointOptimizationManagerJob): Promise<void> {
    const timeoutMs = job.timeoutMs ?? JOINT_OPTIMIZATION_TIMEOUT_MS;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      const controller = new AbortController();
      const cancelBuffer = new Int32Array(new SharedArrayBuffer(4));
      this.activeControllers.set(runId, controller);
      this.cancelBuffers.set(runId, cancelBuffer);
      timeoutHandle = setTimeout(() => this.markTimedOut(runId), timeoutMs);
      this.repository.updateStageForRunning(runId, 'validating');
      const result = await runInWorker('jointOptimizationWorker', {
        series: job.series,
        baseResearchConfig: job.baseResearchConfig,
        baseBacktestConfig: job.baseBacktestConfig,
        researchAxes: job.researchAxes,
        tradeAxes: job.tradeAxes,
        validation: job.validation,
        costScenariosBps: job.costScenariosBps,
        budget: job.budget,
        seed: job.seed,
        datasetVersion: job.datasetVersion,
        dataCutoff: job.dataCutoff,
        researchStrategyVersion: job.researchStrategyVersion,
        portfolioStrategyVersion: job.portfolioStrategyVersion,
        cancelBuffer: cancelBuffer.buffer,
      }, {
        signal: controller.signal,
        onProgress: (progress, stage) => {
          this.repository.updateProgress(runId, progress);
          if (stage) this.repository.updateStageForRunning(runId, stage);
        },
      }) as JointOptimizationResult;
      structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_completed', operation: 'jointOptimization', runId, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.portfolioStrategyVersion });
      this.repository.updateStageForRunning(runId, 'persisting');
      this.repository.saveResearchCandidates(runId, result.researchCandidates);
      this.repository.saveTrials(runId, result.trials.map((t, index) => ({
        index,
        stage: 'final' as const,
        params: t.params,
        inSample: { objective: 0, totalReturnPct: 0, sharpe: null, maxDrawdownPct: 0, tradeCount: 0, winRate: null },
        validation: t.validation,
        durationMs: t.durationMs,
        cacheHit: t.cacheHit,
      })));
      this.repository.updateStatus(runId, { status: 'completed', stage: 'completed', progress: 1, result: result as unknown as OptimizationResult });
      if (result.bestResearchCandidateIndex !== null) {
        this.repository.saveJointFolds(runId, result.bestResearchCandidateIndex, 0, result.folds);
        this.repository.saveJointCostScenarios(runId, result.bestResearchCandidateIndex, result.costScenarios);
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.activeControllers.delete(runId);
      this.cancelBuffers.delete(runId);
    }
  }

  private markTimedOut(runId: string): void {
    this.timedOut.add(runId);
    this.cancelled.add(runId);
    const buffer = this.cancelBuffers.get(runId);
    if (buffer) Atomics.store(buffer, 0, 1);
    this.activeControllers.get(runId)?.abort();
    structuredLog({ level: 'warn', module: 'optimizationManager', stage: 'timeout', operation: 'optimization', runId });
  }

  private persistFailure(runId: string, error: unknown, operation: string): void {
    if (this.timedOut.has(runId)) {
      structuredLog({ level: 'warn', module: 'optimizationManager', stage: 'run_timeout', operation, runId });
      this.repository.updateStatus(runId, { status: 'failed', stage: 'failed', error: 'wall-clock timeout' });
      return;
    }
    if (this.cancelled.has(runId)) {
      structuredLog({ level: 'warn', module: 'optimizationManager', stage: 'run_cancelled', operation, runId });
      this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
      return;
    }
    structuredLog({ level: 'error', module: 'optimizationManager', stage: 'run_failed', operation, runId, error: error instanceof Error ? error.message : String(error) });
    this.repository.updateStatus(runId, { status: 'failed', stage: 'failed', error: error instanceof Error ? error.message : String(error) });
  }

  cancel(runId: string): void {
    this.cancelled.add(runId);
    const buffer = this.cancelBuffers.get(runId);
    if (buffer) Atomics.store(buffer, 0, 1);
    this.activeControllers.get(runId)?.abort();
  }

  get(id: string) {
    return this.repository.getById(id);
  }

  trials(id: string): OptimizationTrial[] {
    return this.repository.listTrials(id);
  }

  jointCandidates(id: string): ResearchCandidateResult[] {
    return this.repository.listResearchCandidates(id) as unknown as ResearchCandidateResult[];
  }

  jointFolds(id: string): JointFoldMetric[][] {
    const rows = this.repository.listJointFolds(id);
    const byTrial = new Map<string, JointFoldMetric[]>();
    for (const row of rows) {
      const key = `${row.candidateIndex}|${row.trialIndex}`;
      const list = byTrial.get(key) ?? [];
      list.push({
        foldIndex: row.foldIndex,
        researchCutoff: row.researchCutoff,
        validationStart: row.validationStart,
        validationEnd: row.validationEnd,
        objective: row.objective,
        totalReturnPct: row.totalReturnPct,
        sharpe: row.sharpe,
        maxDrawdownPct: row.maxDrawdownPct,
        tradeCount: row.tradeCount,
      });
      byTrial.set(key, list);
    }
    return [...byTrial.values()];
  }

  jointCostScenarios(id: string): CostScenarioMetric[][] {
    const rows = this.repository.listJointCostScenarios(id);
    const byCandidate = new Map<number, CostScenarioMetric[]>();
    for (const row of rows) {
      const list = byCandidate.get(row.candidateIndex) ?? [];
      list.push({
        slippageBps: row.slippageBps,
        totalReturnPct: row.totalReturnPct,
        sharpe: row.sharpe,
        maxDrawdownPct: row.maxDrawdownPct,
        tradeCount: row.tradeCount,
        costShareOfGrossPnl: row.costShareOfGrossPnl,
      });
      byCandidate.set(row.candidateIndex, list);
    }
    return [...byCandidate.values()];
  }
}

export type { OptimizationResult, OptimizerOptions };
