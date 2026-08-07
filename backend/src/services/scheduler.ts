/**
 * 模拟交易的 15m bar 调度器。
 *
 * 对齐每个 15m 边界触发：信号只读已收盘 bar；funding 仍按小时结算。
 *
 * 没有 paper 账户时 `evaluate()` 直接返回 `no_account`，因此默认开启调度器
 * 不会让 `npm run dev` 凭空产生交易；账户必须显式创建。
 */
import { PAPER_EVALUATION_INTERVAL_MS } from '../../../shared/constants.js';
import type { PaperEvaluationResult } from '../../../shared/types.js';
import type { PaperTradingService } from './paperTrading.js';

/** bar 边界后延迟一小段时间再评估，给行情与回补留出落库窗口。 */
const BAR_OFFSET_MS = 20_000;

export interface SchedulerOptions {
  intervalMs?: number;
  /** 启动后是否立即评估一次；默认 true，便于重启后补上错过的 bar。 */
  runOnStart?: boolean;
  onResult?: (result: PaperEvaluationResult) => void;
  onError?: (error: unknown) => void;
}

export class PaperTradingScheduler {
  private timer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  /** 防止一次慢执行与下一次触发重叠 */
  private inFlight = false;
  private started = false;

  constructor(
    private readonly service: PaperTradingService,
    private readonly options: SchedulerOptions = {},
  ) {}

  get running(): boolean {
    return this.started;
  }

  get intervalMs(): number {
    return this.options.intervalMs ?? PAPER_EVALUATION_INTERVAL_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const interval = this.intervalMs;
    const delay = interval >= PAPER_EVALUATION_INTERVAL_MS
      ? Math.max(0, interval - (Date.now() % interval)) + BAR_OFFSET_MS
      : interval;

    if (this.options.runOnStart !== false) void this.tick();

    // 先等到下一个 bar 边界，再进入固定周期，避免时间轴漂移。
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (!this.started) return;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), interval);
      this.timer.unref?.();
    }, delay);
    this.startTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** 手动触发一次；与定时触发共用同一个防重入闸门。 */
  async tick(): Promise<PaperEvaluationResult | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      const result = await this.service.evaluate();
      this.options.onResult?.(result);
      return result;
    } catch (error) {
      // 单次评估失败不能让调度器或进程退出，下根 bar 会重试。
      if (this.options.onError) this.options.onError(error);
      else console.error('[paper] 评估失败：', error);
      return null;
    } finally {
      this.inFlight = false;
    }
  }
}
