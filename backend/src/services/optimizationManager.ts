/**
 * 参数寻优任务管理（Phase 6 的轻量实现）。
 *
 * 理想形态是 `worker_threads` + worker 自建只读 SQLite 连接，主线程统一落结果；
 * 本首版以「主线程串行队列 + 每 trial 检查取消 + 进度落库」落地，保证 API 健康
 * 检查和普通查询仍可用，并满足 unit 可测。后续可把 `run` 迁移到 worker 而保持
 * 相同的 manager/repository 契约。
 */
import type {
  OptimizationAxis,
  OptimizationResult,
  OptimizationTrial,
  PairResearchResult,
  PortfolioBacktestConfig,
} from '../../../shared/types.js';
import { runOptimization, type OptimizerOptions } from '../optimization/optimizer.js';
import { applyParams, signature } from '../optimization/searchSpace.js';
import type { BacktestSeries } from '../backtest/portfolioEngine.js';
import { OptimizationRunRepository } from '../repositories/optimizations.js';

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
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly repository: OptimizationRunRepository) {}

  /** 命中已完成缓存则直接返回，否则排队执行。 */
  async run(job: OptimizationManagerJob): Promise<string> {
    const cacheKey = job.cacheKey ?? signature(job.baseConfig, Object.fromEntries(job.axes.map((a) => [a.key, (a.min + a.max) / 2])), job.axes);
    const cached = cacheKey ? this.repository.findByCacheKey(cacheKey) : null;
    if (cached) return cached.id;
    const runId = this.repository.create(
      { pairs: job.pairs.map((p) => p.pairId), baseConfig: job.baseConfig, axes: job.axes },
      { cacheKey, strategyVersion: job.strategyVersion, datasetVersion: job.datasetVersion, dataCutoff: job.dataCutoff },
    );
    this.enqueue(runId, job);
    return runId;
  }

  private enqueue(runId: string, job: OptimizationManagerJob): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) return;
      try {
        const shouldAbort = () => this.cancelled.has(runId);
        const result = runOptimization({
          pairs: job.pairs,
          series: job.series,
          baseConfig: job.baseConfig,
          axes: job.axes,
          seed: job.baseConfig.seed,
          strategyVersion: job.strategyVersion,
          datasetVersion: job.datasetVersion,
          dataCutoff: job.dataCutoff,
          options: { ...job.options, shouldAbort },
        });
        // 落结果：result_json + trial 明细 + 敏感度
        this.repository.updateStatus(runId, { status: 'completed', progress: 1, result });
        this.repository.saveTrials(runId, result.trials);
        this.repository.saveSensitivity(runId, result.sensitivity);
      } catch (error) {
        if (this.cancelled.has(runId)) {
          this.repository.updateStatus(runId, { status: 'cancelled', progress: 0, error: 'cancelled by user' });
        } else {
          this.repository.updateStatus(runId, { status: 'failed', progress: 0, error: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        this.cancelled.delete(runId);
      }
    });
  }

  cancel(runId: string): void {
    this.cancelled.add(runId);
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
