/**
 * 数据回补异步任务管理（§11.1）。
 *
 * `POST /api/data/backfill/runs` 立即返回任务 id，这里在后台逐 symbol 增量
 * 补齐（只拉缺失窗口，重复回补幂等），每完成一个 symbol 就把 progress 与累计
 * 结果落库，前端轮询即可看到进度。支持取消；任务之间串行执行避免打爆交易所限流。
 */
import type { BackfillSummary, BackfillSymbolResult } from '../../../shared/types.js';
import { HistoryIngestService } from './klineIngest.js';
import { DataBackfillRepository } from '../repositories/backfills.js';
import { structuredLog } from '../util/structuredLog.js';

const DEFAULT_CONCURRENCY = 3;

export interface BackfillJob {
  days: number;
  startTime: number;
  endTime: number;
  symbols: string[];
  minimumBars?: number;
  pipelineRunId?: string;
  onSymbolCompleted?: (result: BackfillSymbolResult, durationMs: number) => void;
}

export class BackfillManager {
  private readonly cancelled = new Set<string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly repository: DataBackfillRepository,
    private readonly ingest: HistoryIngestService,
    private readonly concurrency = DEFAULT_CONCURRENCY,
  ) {}

  /** 创建并排队一个异步回补任务，立即返回任务 id。 */
  run(job: BackfillJob): string {
    const runId = this.repository.create({ days: job.days, startTime: job.startTime, endTime: job.endTime, symbols: job.symbols });
    this.enqueue(runId, job);
    return runId;
  }

  private enqueue(runId: string, job: BackfillJob): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.update(runId, { status: 'cancelled', error: 'cancelled by user' });
        this.cancelled.delete(runId);
        return;
      }
      try {
        await this.execute(runId, job);
      } catch (error) {
        if (this.cancelled.has(runId)) {
          this.repository.update(runId, { status: 'cancelled', error: 'cancelled by user' });
        } else {
          this.repository.update(runId, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        this.cancelled.delete(runId);
      }
    });
  }

  private async execute(runId: string, job: BackfillJob): Promise<void> {
    const { symbols } = job;
    const results: Array<BackfillSymbolResult | undefined> = new Array(symbols.length);
    let candlesSaved = 0;
    let dailyCandlesSaved = 0;
    let fundingSaved = 0;

    const flush = (): void => {
      const completedResults = results.filter((r): r is BackfillSymbolResult => r !== undefined && r.error === undefined);
      const failed = results.filter((r) => r !== undefined && r.error !== undefined).length;
      const done = results.filter((r) => r !== undefined).length;
      const summary: BackfillSummary = {
        requested: symbols.length,
        completed: completedResults.length,
        failed,
        candlesSaved,
        dailyCandlesSaved,
        fundingSaved,
        days: job.days,
        startTime: job.startTime,
        endTime: job.endTime,
        // 序列化时给全长度占位，前端按 requested 展示
        results: results.map((r) => r ?? { symbol: '', candles: 0, dailyCandles: 0, funding: 0 }),
      };
      this.repository.update(runId, { progress: done / symbols.length, result: summary });
    };

    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelled.has(runId)) { break; }
        const index = cursor;
        cursor += 1;
        if (index >= symbols.length) return;
        const symbol = symbols[index];
        if (symbol === undefined) return;
        const entry: BackfillSymbolResult = { symbol, candles: 0, dailyCandles: 0, funding: 0 };
        results[index] = entry;
        const started = performance.now();
        try {
          const summary = await this.ingest.backfillSymbols([symbol], {
            startTime: job.startTime,
            endTime: job.endTime,
            minimumBars: job.minimumBars,
            includeDailyCandles: true,
          });
          const row = summary.results[0];
          entry.candles = row?.candles ?? 0;
          entry.dailyCandles = row?.dailyCandles ?? 0;
          entry.funding = row?.funding ?? 0;
          if (row?.error) entry.error = row.error;
          candlesSaved += entry.candles;
          dailyCandlesSaved += entry.dailyCandles;
          fundingSaved += entry.funding;
        } catch (error) {
          entry.error = error instanceof Error ? error.message : String(error);
        }
        const durationMs = Number((performance.now() - started).toFixed(1));
        job.onSymbolCompleted?.(entry, durationMs);
        structuredLog({
          level: entry.error ? 'warn' : 'info',
          module: 'backfillManager',
          stage: 'backfill_symbol_completed',
          operation: 'backfill',
          pipelineRunId: job.pipelineRunId,
          backfillRunId: runId,
          symbol,
          startTime: job.startTime,
          endTime: job.endTime,
          savedBars: entry.candles,
          savedDailyBars: entry.dailyCandles,
          durationMs,
          error: entry.error,
        });
        flush();
      }
    };

    await Promise.all(Array.from({ length: Math.min(this.concurrency, symbols.length) }, () => worker()));

    if (this.cancelled.has(runId)) {
      this.repository.update(runId, { status: 'cancelled', progress: this.progressOf(results) });
      return;
    }
    const failed = results.filter((r) => r !== undefined && r.error !== undefined).length;
    const status = failed === 0 ? 'completed' : failed < symbols.length ? 'partial_failed' : 'failed';
    flush();
    this.repository.update(runId, { status, progress: 1 });
  }

  private progressOf(results: Array<BackfillSymbolResult | undefined>): number {
    const done = results.filter((r) => r !== undefined).length;
    return results.length ? done / results.length : 0;
  }

  cancel(runId: string): void {
    this.cancelled.add(runId);
  }

  get(id: string) {
    return this.repository.get(id);
  }
}
