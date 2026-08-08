/**
 * 参数寻优任务管理（Phase 6 的轻量实现）。
 *
 * 理想形态是 `worker_threads` + worker 自建只读 SQLite 连接，主线程统一落结果；
 * 主线程只负责排队、取消和落库；CPU 密集的 trials 在独立 Worker 中执行。
 */
import type {
  OptimizationAxis,
  OptimizationResult,
  OptimizationTrial,
  PairResearchResult,
  PortfolioBacktestConfig,
} from '../../../shared/types.js';
import type { OptimizerOptions } from '../optimization/optimizer.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { OptimizationRunRepository } from '../repositories/optimizations.js';
import { runInWorker } from './workerRunner.js';
import { BACKTEST_FEATURE_ENGINE_VERSION } from '../backtest/context.js';
import { RESULT_CACHE_NAMESPACE, TREND_CONFIG_VERSION } from '../../../shared/constants.js';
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
}

export class OptimizationManager {
  private readonly cancelled = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly cancelBuffers = new Map<string, Int32Array>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly repository: OptimizationRunRepository) {}

  /** 命中已完成缓存则直接返回，否则排队执行。 */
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

  private enqueue(runId: string, job: OptimizationManagerJob): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
        return;
      }
      try {
        const controller = new AbortController();
        const cancelBuffer = new Int32Array(new SharedArrayBuffer(4));
        this.activeControllers.set(runId, controller);
        this.cancelBuffers.set(runId, cancelBuffer);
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
        // 落结果：result_json + trial 明细 + 敏感度
        structuredLog({ level: 'info', module: 'optimizationManager', stage: 'run_completed', operation: 'optimization', runId, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff, strategyVersion: job.strategyVersion });
        this.repository.updateStatus(runId, { status: 'completed', stage: 'completed', progress: 1, result });
        this.repository.saveTrials(runId, result.trials);
        this.repository.saveSensitivity(runId, result.sensitivity);
      } catch (error) {
        if (this.cancelled.has(runId)) {
          structuredLog({ level: 'warn', module: 'optimizationManager', stage: 'run_cancelled', operation: 'optimization', runId });
          this.repository.updateStatus(runId, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
        } else {
          structuredLog({ level: 'error', module: 'optimizationManager', stage: 'run_failed', operation: 'optimization', runId, error: error instanceof Error ? error.message : String(error) });
          this.repository.updateStatus(runId, { status: 'failed', stage: 'worker', error: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        this.activeControllers.delete(runId);
        this.cancelBuffers.delete(runId);
        this.cancelled.delete(runId);
      }
    });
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
}

export { OptimizerOptions };
export type { OptimizationResult };
