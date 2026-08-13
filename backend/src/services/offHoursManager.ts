/**
 * 休市偏离任务管理。
 *
 * 任务串行排队执行：正股日 K 与 Hyperliquid 5m bar 的回补都要打外部接口，
 * 并发跑多个任务只会互相抢限流额度。进度逐阶段落库，前端轮询即可。
 */
import { createHash } from 'node:crypto';
import {
  DAY_MS,
  DEFAULT_OFFHOURS_WINDOW_END_ET,
  DEFAULT_OFFHOURS_WINDOW_START_ET,
  DEFAULT_OFFHOURS_ENTRY_DEVIATION,
  DEFAULT_OFFHOURS_EXIT_DEVIATION,
  DEFAULT_OFFHOURS_HEDGE_FRACTION,
  DEFAULT_OFFHOURS_HEDGE_STEP,
  DEFAULT_OFFHOURS_GROSS_NOTIONAL_PCT,
  DEFAULT_OFFHOURS_INITIAL_CAPITAL,
  DEFAULT_OFFHOURS_MAX_HOLD_BARS,
  DEFAULT_OFFHOURS_MAX_CORE_NOTIONAL,
  DEFAULT_OFFHOURS_MAX_FUNDING,
  DEFAULT_OFFHOURS_MAX_HEDGE_RATIO,
  DEFAULT_OFFHOURS_MAX_NOTIONAL,
  DEFAULT_OFFHOURS_MAX_POSITIONS,
  DEFAULT_OFFHOURS_MIN_BAR_NOTIONAL,
  DEFAULT_OFFHOURS_MIN_EXPECTED_EDGE,
  DEFAULT_OFFHOURS_SLIPPAGE_BPS,
  DEFAULT_OFFHOURS_STOP_LOSS,
  DEFAULT_OFFHOURS_SYMBOLS,
  DEFAULT_OFFHOURS_TAKE_PROFIT,
  DEFAULT_STOCK_BACKFILL_DAYS,
  DEFAULT_TAKER_FEE_RATE,
  OFFHOURS_MIN_SESSION_COVERAGE,
  OFFHOURS_REFERENCE_MISMATCH_LIMIT,
  OFFHOURS_STRATEGY_VERSION,
  OFFHOURS_OPTIMIZATION_VERSION,
  OFFHOURS_OPTIMIZATION_TIMEOUT_MS,
  OFFHOURS_OPTIMIZATION_BUDGETS,
  OFFHOURS_SYMBOL_MAP,
  OFFHOURS_WINDOW_PRESETS,
  TOTAL_HISTORY_DAYS,
  US_REGULAR_CLOSE_ET,
} from '../../../shared/constants.js';
import type {
  CandleBar,
  OffHoursConfig,
  OffHoursRunRequest,
  OffHoursRunView,
  OffHoursOptimizationRequest,
  OffHoursOptimizationRunView,
  OffHoursOptimizationBudget,
  OffHoursOptimizationResult,
  OffHoursSymbolInfo,
  StockDailyBar,
} from '../../../shared/types.js';
import { buildOffHoursWindows, formatEtClock, parseEtClock, tradeDateTimeUtc } from '../offhours/calendar.js';
import { runOffHoursAnalysis, type OffHoursSymbolInput } from '../offhours/engine.js';
import type { OffHoursRunRepository } from '../repositories/offHours.js';
import type { HistoryIngestService, MarketHistoryRepository } from './klineIngest.js';
import type { StockDailyRepository, StockQuoteService } from './stockQuotes.js';
import { structuredLog } from '../util/structuredLog.js';
import { OffHoursOptimizationRepository } from '../repositories/offHoursOptimization.js';
import { prepareOffHoursData } from '../offhours/data.js';
import { DEFAULT_OFFHOURS_OPTIMIZATION_AXES } from '../offhours/optimizer.js';
import { runInWorker } from './workerRunner.js';

export function tickerOf(symbol: string): string {
  return symbol.includes(':') ? symbol.slice(symbol.indexOf(':') + 1) : symbol;
}

export function defaultOffHoursConfig(): OffHoursConfig {
  return {
    windowMode: 'full',
    windowStartEt: DEFAULT_OFFHOURS_WINDOW_START_ET,
    windowEndEt: DEFAULT_OFFHOURS_WINDOW_END_ET,
    referenceMode: 'stock_close',
    entryDeviation: DEFAULT_OFFHOURS_ENTRY_DEVIATION,
    exitDeviation: DEFAULT_OFFHOURS_EXIT_DEVIATION,
    hedgeStep: DEFAULT_OFFHOURS_HEDGE_STEP,
    hedgeFraction: DEFAULT_OFFHOURS_HEDGE_FRACTION,
    maxHedgeRatio: DEFAULT_OFFHOURS_MAX_HEDGE_RATIO,
    maxCoreNotional: DEFAULT_OFFHOURS_MAX_CORE_NOTIONAL,
    maxNotional: DEFAULT_OFFHOURS_MAX_NOTIONAL,
    maxPositions: DEFAULT_OFFHOURS_MAX_POSITIONS,
    grossNotionalPct: DEFAULT_OFFHOURS_GROSS_NOTIONAL_PCT,
    takeProfit: DEFAULT_OFFHOURS_TAKE_PROFIT,
    stopLoss: DEFAULT_OFFHOURS_STOP_LOSS,
    maxHoldBars: DEFAULT_OFFHOURS_MAX_HOLD_BARS,
    minExpectedEdge: DEFAULT_OFFHOURS_MIN_EXPECTED_EDGE,
    maxFunding: DEFAULT_OFFHOURS_MAX_FUNDING,
    minBarNotional: DEFAULT_OFFHOURS_MIN_BAR_NOTIONAL,
    feeRate: DEFAULT_TAKER_FEE_RATE,
    slippageBps: DEFAULT_OFFHOURS_SLIPPAGE_BPS,
    initialCapital: DEFAULT_OFFHOURS_INITIAL_CAPITAL,
  };
}

function positive(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegative(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizedWindowClock(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const parsed = parseEtClock(value);
  // 行情与策略均为 5m 粒度；拒绝无法落到 bar 边界上的分钟值。
  return parsed && parsed.minute % 5 === 0 ? formatEtClock(parsed) : fallback;
}

function clockMinutes(value: string): number {
  const parsed = parseEtClock(value);
  return parsed ? parsed.hour * 60 + parsed.minute : -1;
}

function windowMode(startEt: string, endEt: string): OffHoursConfig['windowMode'] {
  if (startEt === OFFHOURS_WINDOW_PRESETS.full.startEt && endEt === OFFHOURS_WINDOW_PRESETS.full.endEt) return 'full';
  if (startEt === OFFHOURS_WINDOW_PRESETS.core_night.startEt && endEt === OFFHOURS_WINDOW_PRESETS.core_night.endEt) return 'core_night';
  return 'custom';
}

/** 只接受白名单内的取值与正数参数，避免前端传入让状态机永不收敛的配置。 */
export function normalizeOffHoursConfig(patch: Partial<OffHoursConfig> | undefined): OffHoursConfig {
  const base = defaultOffHoursConfig();
  if (!patch) return base;
  // 兼容旧任务只保存 `windowMode` 的配置；新配置的起止时间始终是计算依据。
  const legacyPreset = patch.windowMode === 'core_night' ? OFFHOURS_WINDOW_PRESETS.core_night : OFFHOURS_WINDOW_PRESETS.full;
  const hasExplicitWindow = patch.windowStartEt !== undefined || patch.windowEndEt !== undefined;
  const startFallback = hasExplicitWindow ? base.windowStartEt : legacyPreset.startEt;
  const endFallback = hasExplicitWindow ? base.windowEndEt : legacyPreset.endEt;
  let windowStartEt = normalizedWindowClock(patch.windowStartEt, startFallback);
  let windowEndEt = normalizedWindowClock(patch.windowEndEt, endFallback);
  // 本策略仍以正股收盘价为基准，因此只允许收盘后起始、下一交易日开盘前结束。
  if (clockMinutes(windowStartEt) < 16 * 60) windowStartEt = base.windowStartEt;
  if (clockMinutes(windowEndEt) > 9 * 60 + 30) windowEndEt = base.windowEndEt;
  const config: OffHoursConfig = {
    ...base,
    windowMode: windowMode(windowStartEt, windowEndEt),
    windowStartEt,
    windowEndEt,
    referenceMode: patch.referenceMode === 'hl_session_close' ? 'hl_session_close' : 'stock_close',
    entryDeviation: positive(patch.entryDeviation, base.entryDeviation),
    exitDeviation: positive(patch.exitDeviation, base.exitDeviation),
    hedgeStep: positive(patch.hedgeStep, base.hedgeStep),
    hedgeFraction: positive(patch.hedgeFraction, base.hedgeFraction),
    maxHedgeRatio: positive(patch.maxHedgeRatio, base.maxHedgeRatio),
    maxCoreNotional: positive(patch.maxCoreNotional, base.maxCoreNotional),
    maxNotional: positive(patch.maxNotional, base.maxNotional),
    maxPositions: Math.max(1, Math.min(31, Math.trunc(positive(patch.maxPositions, base.maxPositions)))),
    grossNotionalPct: Math.min(5, positive(patch.grossNotionalPct, base.grossNotionalPct)),
    takeProfit: positive(patch.takeProfit, base.takeProfit),
    stopLoss: positive(patch.stopLoss, base.stopLoss),
    maxHoldBars: Math.max(1, Math.min(7 * 24 * 12, Math.trunc(positive(patch.maxHoldBars, base.maxHoldBars)))),
    minExpectedEdge: nonNegative(patch.minExpectedEdge, base.minExpectedEdge),
    maxFunding: nonNegative(patch.maxFunding, base.maxFunding),
    minBarNotional: nonNegative(patch.minBarNotional, base.minBarNotional),
    feeRate: nonNegative(patch.feeRate, base.feeRate),
    slippageBps: nonNegative(patch.slippageBps, base.slippageBps),
    initialCapital: positive(patch.initialCapital, base.initialCapital),
  };
  // 退出阈值必须严格小于开仓阈值，否则开仓当根就满足平仓条件，状态机原地空转。
  if (config.exitDeviation >= config.entryDeviation) config.exitDeviation = config.entryDeviation / 2;
  config.hedgeFraction = Math.min(1, config.hedgeFraction);
  config.maxHedgeRatio = Math.min(1, config.maxHedgeRatio);
  config.maxNotional = Math.max(config.maxNotional, config.maxCoreNotional);
  return config;
}

export function resolveOffHoursSymbols(requested: string[] | undefined): { symbols: string[]; rejected: string[] } {
  const candidates = requested?.length ? requested : [...DEFAULT_OFFHOURS_SYMBOLS];
  const symbols: string[] = [];
  const rejected: string[] = [];
  for (const raw of candidates) {
    const symbol = raw.trim();
    if (!symbol) continue;
    // 允许前端只传 ticker（NVDA），补上 HIP-3 前缀再查表。
    const normalized = symbol in OFFHOURS_SYMBOL_MAP ? symbol : `xyz:${tickerOf(symbol).toUpperCase()}`;
    if (normalized in OFFHOURS_SYMBOL_MAP) {
      if (!symbols.includes(normalized)) symbols.push(normalized);
    } else if (!rejected.includes(symbol)) {
      rejected.push(symbol);
    }
  }
  return { symbols, rejected };
}

function normalizeRunView(run: OffHoursRunView | null): OffHoursRunView | null {
  if (!run?.result) return run;
  if (run.result.strategyVersion !== OFFHOURS_STRATEGY_VERSION) {
    return { ...run, result: null, error: '休市组合策略已升级，请重新运行分析' };
  }
  return {
    ...run,
    result: {
      ...run.result,
      config: normalizeOffHoursConfig(run.result.config),
    },
  };
}

function normalizeOptimizationRunView(run: OffHoursOptimizationRunView | null): OffHoursOptimizationRunView | null {
  if (!run?.result) return run;
  if (run.result.strategyVersion !== OFFHOURS_OPTIMIZATION_VERSION) {
    return { ...run, result: null, error: '休市参数优化策略已升级，请重新运行优化' };
  }
  return run;
}

/**
 * 交易日历取"至少半数标的都有日 K"的日期。
 * 用并集会让某个标的的脏数据（例如周末多出一行）凭空切开整个周末休市段。
 */
export function consensusTradingDates(
  perTicker: Array<{ dates: string[] }>,
  startTime: number,
  endTime: number,
): string[] {
  if (!perTicker.length) return [];
  const counts = new Map<string, number>();
  for (const entry of perTicker) {
    for (const date of new Set(entry.dates)) counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  const quorum = Math.max(1, Math.ceil(perTicker.length / 2));
  return [...counts.entries()]
    .filter(([, count]) => count >= quorum)
    .map(([date]) => date)
    .filter((date) => {
      const closeAt = tradeDateTimeUtc(date, US_REGULAR_CLOSE_ET);
      return closeAt >= startTime && closeAt <= endTime;
    })
    .sort();
}

export class OffHoursManager {
  private readonly cancelled = new Set<string>();
  /**
   * 超时是失败而不是用户取消。两者都需要打断 Worker，但前端和审计记录
   * 必须能区分这两个终态。
   */
  private readonly optimizationTimedOut = new Set<string>();
  private readonly optimizationControllers = new Map<string, AbortController>();
  private readonly optimizationBuffers = new Map<string, Int32Array>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly repository: OffHoursRunRepository,
    private readonly optimizationRepository: OffHoursOptimizationRepository,
    private readonly history: MarketHistoryRepository,
    private readonly ingest: HistoryIngestService,
    private readonly stockQuotes: StockQuoteService,
    private readonly stockDaily: StockDailyRepository,
  ) {}

  /** 服务重启后遗留的任务不会自动续跑，直接标记失败。 */
  resume(): void {
    this.repository.failStaleRunning();
    this.optimizationRepository.failStaleRunning();
  }

  symbolCatalog(): OffHoursSymbolInfo[] {
    return Object.entries(OFFHOURS_SYMBOL_MAP).map(([symbol, quoteCode]) => {
      const ticker = tickerOf(symbol);
      const latestBar = this.history.latestCandleTimestamp(symbol);
      const endTime = Date.now();
      return {
        symbol,
        ticker,
        quoteCode,
        barCount: this.history.countCandles(symbol, endTime - TOTAL_HISTORY_DAYS * DAY_MS, endTime),
        latestBarTimestamp: latestBar,
        stockDayCount: this.stockDaily.count(ticker),
        latestTradeDate: this.stockDaily.latestTradeDate(ticker),
      };
    });
  }

  create(request: OffHoursRunRequest): string {
    const runId = this.repository.create(request);
    this.enqueue(runId, request);
    return runId;
  }

  get(id: string): OffHoursRunView | null {
    return normalizeRunView(this.repository.get(id));
  }

  latest(): OffHoursRunView | null {
    return normalizeRunView(this.repository.latestCompleted(OFFHOURS_STRATEGY_VERSION));
  }

  createOptimization(request: OffHoursOptimizationRequest): string {
    const id = this.optimizationRepository.create(request);
    this.enqueueOptimization(id, request);
    return id;
  }

  getOptimization(id: string): OffHoursOptimizationRunView | null {
    return normalizeOptimizationRunView(this.optimizationRepository.get(id));
  }

  latestOptimization(): OffHoursOptimizationRunView | null {
    return normalizeOptimizationRunView(this.optimizationRepository.latestCompleted(OFFHOURS_OPTIMIZATION_VERSION));
  }

  cancelOptimization(id: string): void {
    const run = this.optimizationRepository.get(id);
    if (!run || !['queued', 'running'].includes(run.status)) return;
    if (run.status === 'queued') {
      this.cancelled.add(id);
      this.optimizationRepository.update(id, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
      return;
    }
    // Interrupt an active preparation/Worker and mark the row terminal
    // immediately; the late completion guard below prevents resurrection.
    this.cancelled.add(id);
    const buffer = this.optimizationBuffers.get(id);
    if (buffer) Atomics.store(buffer, 0, 1);
    this.optimizationControllers.get(id)?.abort();
    this.optimizationRepository.update(id, { status: 'cancelled', stage: 'cancelled', error: 'cancelled by user' });
  }

  cancel(id: string): void {
    this.cancelled.add(id);
    const run = this.repository.get(id);
    if (run && (run.status === 'queued' || run.status === 'running')) {
      this.repository.update(id, { status: 'cancelled', error: 'cancelled by user' });
    }
  }

  private enqueue(runId: string, request: OffHoursRunRequest): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        this.repository.update(runId, { status: 'cancelled', error: 'cancelled by user' });
        this.cancelled.delete(runId);
        return;
      }
      try {
        await this.execute(runId, request);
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

  private ensureRunning(runId: string): void {
    if (this.cancelled.has(runId)) throw new Error('cancelled by user');
  }

  private async prepareOptimizationData(runId: string, request: OffHoursOptimizationRequest, config: OffHoursConfig) {
    return prepareOffHoursData(
      { history: this.history, ingest: this.ingest, stockQuotes: this.stockQuotes, stockDaily: this.stockDaily },
      request,
      config,
      {
        onStage: (stage, progress) => this.optimizationRepository.update(runId, { stage: stage === 'preparing' ? 'preparing' : stage, progress }),
        shouldAbort: () => { if (this.cancelled.has(runId)) throw new Error('cancelled by user'); },
      },
    );
  }

  private enqueueOptimization(runId: string, request: OffHoursOptimizationRequest): void {
    this.queue = this.queue.then(async () => {
      if (this.cancelled.has(runId)) {
        const timedOut = this.optimizationTimedOut.has(runId);
        this.optimizationRepository.update(runId, {
          status: timedOut ? 'failed' : 'cancelled',
          stage: timedOut ? 'failed' : 'cancelled',
          error: timedOut ? 'wall-clock timeout' : 'cancelled by user',
        });
        this.cancelled.delete(runId);
        this.optimizationTimedOut.delete(runId);
        return;
      }
      try {
        await this.executeOptimization(runId, request);
      } catch (error) {
        const timedOut = this.optimizationTimedOut.has(runId);
        const cancelled = this.cancelled.has(runId);
        this.optimizationRepository.update(runId, {
          status: timedOut || !cancelled ? 'failed' : 'cancelled',
          stage: timedOut || !cancelled ? 'failed' : 'cancelled',
          error: timedOut ? 'wall-clock timeout' : cancelled ? 'cancelled by user' : error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.cancelled.delete(runId);
        this.optimizationTimedOut.delete(runId);
      }
    });
  }

  private async executeOptimization(runId: string, request: OffHoursOptimizationRequest): Promise<void> {
    const config = normalizeOffHoursConfig(request.config);
    const budget: OffHoursOptimizationBudget = request.budget && request.budget in OFFHOURS_OPTIMIZATION_BUDGETS ? request.budget : 'standard';
    const preset = OFFHOURS_OPTIMIZATION_BUDGETS[budget];
    const trials = Math.max(4, Math.min(300, Math.trunc(request.trials ?? preset.trials)));
    const folds = Math.max(2, Math.min(6, Math.trunc(request.folds ?? preset.folds)));
    const axes = request.axes === undefined
      ? DEFAULT_OFFHOURS_OPTIMIZATION_AXES
      : DEFAULT_OFFHOURS_OPTIMIZATION_AXES.filter((axis) => request.axes!.includes(axis.key));
    const costScenariosBps = Array.isArray(request.costScenariosBps) && request.costScenariosBps.length
      ? request.costScenariosBps.map(Number).filter((value) => Number.isFinite(value) && value >= 0).slice(0, 5)
      : [0, 2, 5];
    const cancelBuffer = new Int32Array(new SharedArrayBuffer(4));
    const controller = new AbortController();
    this.optimizationBuffers.set(runId, cancelBuffer);
    this.optimizationControllers.set(runId, controller);
    // 从数据准备阶段开始计时，避免外部行情接口卡住时绕过 wall-clock 限制。
    const timeout = setTimeout(() => {
      const current = this.optimizationRepository.get(runId);
      if (!current || current.status !== 'running') return;
      this.optimizationTimedOut.add(runId);
      this.cancelled.add(runId);
      Atomics.store(cancelBuffer, 0, 1);
      controller.abort();
      // Persist the terminal state immediately. Preparation may be waiting on
      // an external quote request that does not observe AbortSignal; the UI
      // must still stop polling at the wall-clock deadline.
      this.optimizationRepository.update(runId, { status: 'failed', stage: 'failed', error: 'wall-clock timeout' });
    }, OFFHOURS_OPTIMIZATION_TIMEOUT_MS);
    try {
      this.optimizationRepository.update(runId, { status: 'running', stage: 'stock_backfill', progress: 0.02 });
      const prepared = await this.prepareOptimizationData(runId, request, config);
      if (this.cancelled.has(runId)) throw new Error('cancelled by user');
      const datasetHash = createHash('sha256');
      datasetHash.update(JSON.stringify({
        startTime: prepared.startTime,
        endTime: prepared.endTime,
        tradingDates: prepared.tradingDates,
        windows: prepared.windows.map((window) => ({ sessionDate: window.sessionDate, nextTradeDate: window.nextTradeDate, windowStart: window.windowStart, windowEnd: window.windowEnd })),
        config: { windowStartEt: config.windowStartEt, windowEndEt: config.windowEndEt, referenceMode: config.referenceMode },
      }));
      for (const symbolInput of [...prepared.symbolInputs].sort((a, b) => a.symbol.localeCompare(b.symbol))) {
        datasetHash.update(symbolInput.symbol);
        for (const bar of symbolInput.bars) datasetHash.update(`${bar.timestamp}|${bar.close}|${bar.volume}|${bar.estimatedNotionalVolume};`);
        for (const [date, row] of [...symbolInput.stockByDate.entries()].sort(([a], [b]) => a.localeCompare(b))) datasetHash.update(`${date}|${row.open}|${row.close}|${row.high}|${row.low}|${row.volume};`);
        for (const [timestamp, rate] of [...symbolInput.fundingByHour.entries()].sort(([a], [b]) => a - b)) datasetHash.update(`${timestamp}|${rate};`);
      }
      const datasetVersion = `sha256-v1:${datasetHash.digest('hex').slice(0, 16)}`;
      this.optimizationRepository.update(runId, { stage: 'optimizing', progress: Math.max(0.15, 0.6), warnings: prepared.warnings });
      const result = await runInWorker<unknown, OffHoursOptimizationResult>('offHoursOptimizationWorker', {
        symbols: prepared.symbolInputs,
        windows: prepared.windows,
        tradingDates: prepared.tradingDates,
        baseConfig: config,
        axes,
        folds,
        trials,
        costScenariosBps,
        seed: request.seed ?? 7,
        datasetVersion,
        dataCutoff: prepared.endTime,
        cancelBuffer: cancelBuffer.buffer,
      }, {
        signal: controller.signal,
        onProgress: (progress, stage) => this.optimizationRepository.update(runId, { progress, stage: stage === 'stress_testing' ? 'stress_testing' : 'optimizing' }),
      });
      // cancel() may have marked the row terminal while the Worker was
      // finishing. Never let a late result overwrite that cancellation.
      if (this.cancelled.has(runId)) throw new Error('cancelled by user');
      const current = this.optimizationRepository.get(runId);
      // A cancellation may have made the row terminal while the Worker was
      // finishing. Never allow a late result to overwrite that terminal row.
      if (!current || current.status !== 'running' || this.cancelled.has(runId)) throw new Error('cancelled by user');
      this.optimizationRepository.update(runId, { status: 'completed', stage: 'completed', progress: 1, result, warnings: result.warnings, strategyVersion: result.strategyVersion, datasetVersion: result.datasetVersion });
      structuredLog({ level: 'info', module: 'offhours', stage: 'optimization_completed', runId, datasetVersion, message: `${trials} trials, ${prepared.windows.length} windows` });
    } finally {
      clearTimeout(timeout);
      this.optimizationBuffers.delete(runId);
      this.optimizationControllers.delete(runId);
    }
  }

  private async execute(runId: string, request: OffHoursRunRequest): Promise<void> {
    const config = normalizeOffHoursConfig(request.config);
    const { symbols, rejected } = resolveOffHoursSymbols(request.symbols);
    const warnings: string[] = [];
    if (rejected.length) warnings.push(`不在休市偏离标的表内，已忽略：${rejected.join(', ')}`);
    if (!symbols.length) throw new Error('没有可用的休市偏离标的');

    const days = Math.max(2, Math.min(90, Math.trunc(request.days ?? TOTAL_HISTORY_DAYS)));
    const endTime = Date.now();
    const startTime = endTime - days * DAY_MS;
    const shouldBackfill = request.backfill !== false;
    const entries = symbols.map((symbol) => ({ symbol, ticker: tickerOf(symbol), quoteCode: OFFHOURS_SYMBOL_MAP[symbol]! }));

    this.repository.update(runId, { status: 'running', stage: 'stock_backfill', progress: 0.05, warnings });

    if (shouldBackfill) {
      const stale = entries.filter((entry) => !this.stockQuotes.hasFreshCoverage(entry.ticker, endTime, days));
      if (stale.length) {
        const results = await this.stockQuotes.backfill(
          stale.map((entry) => ({ ticker: entry.ticker, quoteCode: entry.quoteCode })),
          DEFAULT_STOCK_BACKFILL_DAYS,
          endTime,
        );
        for (const result of results) {
          if (result.error) warnings.push(`${result.ticker} 正股日 K 回补失败：${result.error}`);
        }
      }
    }
    this.ensureRunning(runId);

    this.repository.update(runId, { stage: 'candle_backfill', progress: 0.3, warnings });
    if (shouldBackfill) {
      const summary = await this.ingest.backfillSymbols(symbols, {
        startTime,
        endTime,
        includeCandles: true,
        includeDailyCandles: false,
        includeFunding: true,
      });
      for (const result of summary.results) {
        if (result?.error) warnings.push(`${result.symbol} 行情回补失败：${result.error}`);
      }
    }
    this.ensureRunning(runId);

    this.repository.update(runId, { stage: 'analysis', progress: 0.7, warnings });

    const startDate = new Date(startTime - 5 * DAY_MS).toISOString().slice(0, 10);
    const endDate = new Date(endTime + DAY_MS).toISOString().slice(0, 10);
    const stockRows = new Map<string, StockDailyBar[]>();
    for (const entry of entries) {
      stockRows.set(entry.ticker, this.stockDaily.range(entry.ticker, startDate, endDate));
    }
    const tradingDates = consensusTradingDates(
      entries.map((entry) => ({ dates: (stockRows.get(entry.ticker) ?? []).map((row) => row.tradeDate) })),
      startTime,
      endTime,
    );
    const windows = buildOffHoursWindows(tradingDates, {
      startEt: config.windowStartEt,
      endEt: config.windowEndEt,
    });

    const barsBySymbol = new Map<string, CandleBar[]>();
    for (const bar of this.history.candles(symbols, startTime - DAY_MS, endTime)) {
      const rows = barsBySymbol.get(bar.symbol);
      if (rows) rows.push(bar);
      else barsBySymbol.set(bar.symbol, [bar]);
    }

    const symbolInputs: OffHoursSymbolInput[] = entries.map((entry) => {
      const stockByDate = new Map((stockRows.get(entry.ticker) ?? []).map((row) => [row.tradeDate, row]));
      const fundingByHour = new Map(
        this.history.funding(entry.symbol, startTime - DAY_MS, endTime).map((row) => [row.timestamp, row.fundingRate]),
      );
      return {
        symbol: entry.symbol,
        ticker: entry.ticker,
        bars: barsBySymbol.get(entry.symbol) ?? [],
        stockByDate,
        fundingByHour,
      };
    });

    for (const symbolInput of symbolInputs) {
      if (!symbolInput.bars.length) warnings.push(`${symbolInput.symbol} 本地没有 5m 行情，全部休市段将被排除`);
      if (!symbolInput.stockByDate.size) warnings.push(`${symbolInput.ticker} 本地没有正股日 K，全部休市段将被排除`);
    }

    const result = runOffHoursAnalysis({
      symbols: symbolInputs,
      windows,
      tradingDates,
      config,
      windowStart: startTime,
      windowEnd: endTime,
      minCoverage: OFFHOURS_MIN_SESSION_COVERAGE,
      mismatchLimit: OFFHOURS_REFERENCE_MISMATCH_LIMIT,
      warnings,
    });

    this.repository.update(runId, {
      status: 'completed',
      stage: 'completed',
      progress: 1,
      result,
      warnings: result.warnings,
      error: null,
      strategyVersion: OFFHOURS_STRATEGY_VERSION,
      datasetVersion: result.datasetVersion,
    });
    structuredLog({
      level: 'info',
      module: 'offhours',
      stage: 'completed',
      runId,
      symbolCount: symbolInputs.length,
      datasetVersion: result.datasetVersion,
      message: `${windows.length} sessions, ${result.trades.length} trades`,
    });
  }
}
