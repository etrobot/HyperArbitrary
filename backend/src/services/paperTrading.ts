/**
 * 模拟交易（Phase 6）。
 *
 * 与回测共享 `backtest/signals/leadLag.ts` 的信号与平仓判定、`backtest/costs.ts`
 * 的手续费与成本地板。差异只有三处，且都来自实时环境本身：
 *
 * 1. 成交价用实时 `impactPxs`（回测没有可重建的历史 impact 价差，DATA_MODEL 第 4 节）；
 * 2. funding 逐小时从 `funding_rates` 结算，而不是一次性算到平仓；
 * 3. 有保证金占用与模拟强平。
 *
 * 服务不持有内存状态：账户、持仓、订单每次都从 SQLite 读写，
 * 因此进程重启后账户状态可以完整恢复（STRATEGY.md 第 8 节）。
 */
import {
  BAR_MS,
  BARS_PER_HOUR,
  COST_FLOOR_MULTIPLE,
  DEFAULT_MAINTENANCE_MARGIN_RATIO,
  DEFAULT_MAX_LAG_BARS,
  DEFAULT_MAX_SYMBOL_EXPOSURE_PCT,
  DEFAULT_PAPER_ACCOUNT_NAME,
  DEFAULT_PAPER_INITIAL_CAPITAL,
  DEFAULT_RESEARCH_TTL_MS,
  RESEARCH_STRATEGY_VERSION,
  DEFAULT_SL_SIGMA_MULT,
  DEFAULT_TAKER_FEE_RATE,
  DEFAULT_TP_SIGMA_MULT,
  SIGNAL_MIN_VOLATILITY_SAMPLES,
  HOUR_MS,
} from '../../../shared/constants.js';
import type {
  AssetContext,
  MarketRankingSnapshot,
  PairResearchResult,
  PaperAccount,
  PaperAccountSnapshot,
  PaperEquityPoint,
  PaperEvaluationResult,
  PaperExitReason,
  PaperMetrics,
  PaperPosition,
  PaperPositionView,
  PaperSkipReason,
  PaperSkippedCandidate,
  PaperTrade,
  PaperTradingConfig,
  RollingResearchResult,
} from '../../../shared/types.js';
import { trendFilterAllows } from '../features/trend.js';
import { impactFillPrice, meetsCostFloor, roundTripCostPct, takerFee } from '../backtest/costs.js';
import {
  evaluatePairExit,
  evaluateShockSignal,
  pairBeta,
  pairGrossReturn,
  resolveMaxHoldBars,
  splitPairNotional,
} from '../backtest/signals/leadLag.js';
import type { DatabaseClient } from '../db/client.js';
import { DEFAULT_RESEARCH_CONFIG } from '../research/engine.js';
import { requiredResearchBars } from '../research/requirements.js';
import type { ResearchRunRepository } from '../repositories/pairs.js';
import type { PaperRepository } from '../repositories/paper.js';
import type { HistoryIngestService, MarketHistoryRepository } from './klineIngest.js';
import { computeCoverage } from './dataCoverage.js';
import { buildBacktestContext, getBacktestPairFeatures, markPriceFromContext, trendProfileFromContext, type BacktestContext } from '../backtest/context.js';
import { runInWorker } from './workerRunner.js';

export const DEFAULT_PAPER_CONFIG: PaperTradingConfig = {
  feeRate: DEFAULT_TAKER_FEE_RATE,
  positionPct: 0.2,
  maxPositions: 5,
  signalZ: 2,
  leverage: 1,
  maintenanceMarginRatio: DEFAULT_MAINTENANCE_MARGIN_RATIO,
  maxSymbolExposurePct: DEFAULT_MAX_SYMBOL_EXPOSURE_PCT,
  costFloorMultiple: COST_FLOOR_MULTIPLE,
  trendFilter: 'off',
  takeProfitSigmaMult: DEFAULT_TP_SIGMA_MULT,
  stopLossSigmaMult: DEFAULT_SL_SIGMA_MULT,
  maxHoldBars: null,
  lookbackBars: 240 * BARS_PER_HOUR,
  researchTtlMs: DEFAULT_RESEARCH_TTL_MS,
};

export interface MarketSnapshotSource {
  rankings(forceRefresh?: boolean): Promise<MarketRankingSnapshot>;
}

export interface PaperResearchProvider {
  tradablePairs(ttlMs: number): Promise<{ pairs: PairResearchResult[]; generatedAt: string | null }>;
}

interface FundingSettlement {
  amount: number;
  samples: number;
  missingSamples: number;
}

export interface PaperTradingDeps {
  database: DatabaseClient;
  repository: PaperRepository;
  history: MarketHistoryRepository;
  marketData: MarketSnapshotSource;
  research: PaperResearchProvider;
  /** 可选：评估前补齐 K 线与 funding 缺口。 */
  ingest?: Pick<HistoryIngestService, 'backfillSymbols'>;
  defaultInitialCapital?: number;
}

function alignToBar(timestamp: number): number {
  return Math.floor(timestamp / BAR_MS) * BAR_MS;
}

/** 向下取整到该市场的 szDecimals：宁可名义略小，也不要超出仓位上限。 */
function roundSize(size: number, szDecimals: number): number {
  const factor = 10 ** Math.max(0, Math.trunc(szDecimals));
  return Math.floor(size * factor) / factor;
}

/**
 * 缓存版研究结果来源。
 *
 * Top 50 一次扫描包含 `C(N,2)` 个组合、每组合若干正负 lag 假设和置换检验；
 * 每根 5m bar 都重扫没有意义。默认 24 小时才重扫一次，
 * 结果落在 `research_runs`。
 */
export class CachedResearchProvider implements PaperResearchProvider {
  constructor(
    private readonly runs: ResearchRunRepository,
    private readonly history: MarketHistoryRepository,
    private readonly marketData: MarketSnapshotSource,
    private readonly ingest?: Pick<HistoryIngestService, 'backfillSymbols'>,
  ) {}

  async tradablePairs(
    ttlMs: number,
  ): Promise<{ pairs: PairResearchResult[]; generatedAt: string | null }> {
    const config = DEFAULT_RESEARCH_CONFIG;
    const snapshot = await this.marketData.rankings();
    const symbols = snapshot.rankings.map((item) => item.symbol);
    if (symbols.length < 2) return { pairs: [], generatedAt: null };

    // The cutoff is part of the cache contract. 5m alignment keeps the TTL
    // cache reusable within one closed-bar boundary.
    const endTime = alignToBar(Date.now());
    const requiredBars = requiredResearchBars(config, { folds: 3 });
    const startTime = endTime - requiredBars * BAR_MS;
    await this.ingest?.backfillSymbols(symbols, { startTime, endTime });

    const bars = this.history.candles(symbols, startTime, endTime);
    const coverage = computeCoverage({
      rows: bars.map((bar) => ({ symbol: bar.symbol, timestamp: bar.timestamp })),
      symbols,
      requestedStart: startTime,
      requestedEnd: endTime,
    });
    const cached = coverage.datasetVersion
      ? this.runs.latest(ttlMs, config, {
        strategyVersion: RESEARCH_STRATEGY_VERSION,
        datasetVersion: coverage.datasetVersion,
        dataCutoff: endTime,
      })
      : null;
    if (cached) return { pairs: cached.result.pairs, generatedAt: cached.result.generatedAt };

    const barsBySymbol = new Map<string, typeof bars>();
    for (const bar of bars) {
      const bucket = barsBySymbol.get(bar.symbol);
      if (bucket) bucket.push(bar);
      else barsBySymbol.set(bar.symbol, [bar]);
    }
    const series = symbols
      .map((symbol) => ({ symbol, bars: barsBySymbol.get(symbol) ?? [] }))
      .filter((item) => item.bars.length > 0);
    if (series.length < 2) return { pairs: [], generatedAt: null };

    // Paper evaluation is called from an HTTP request or the scheduler. Keep
    // the CPU-heavy rolling scan off that event loop, just like the formal
    // research runs API. The result shape is intentionally shared by both
    // single and rolling research consumers.
    const result = await runInWorker<unknown, RollingResearchResult>('researchWorker', {
      series,
      config,
      options: {
        folds: 3,
        trend: true,
        strategyVersion: RESEARCH_STRATEGY_VERSION,
        dataCutoff: endTime,
      },
    });
    this.runs.save(result.config, result);
    this.runs.prune();
    return { pairs: result.pairs, generatedAt: result.generatedAt };
  }
}

interface Ledger {
  readonly cash: number;
  readonly status: PaperAccount['status'];
  spend(amount: number): void;
  receive(amount: number): void;
  addFees(amount: number): void;
  addFunding(amount: number): void;
  addSlippage(amount: number): void;
  addRealized(amount: number): void;
  liquidate(at: number): void;
  mutation(): {
    cash: number;
    realizedPnl: number;
    feesPaid: number;
    fundingPaid: number;
    slippagePaid: number;
    status: PaperAccount['status'];
    liquidatedAt?: number | null;
  };
}

interface Fill {
  price: number;
  /** 相对中价的滑点比例，已体现在 price 里，仅用于归因统计 */
  slippage: number;
}

interface MarkedPosition {
  position: PaperPosition;
  grossReturn: number | null;
  unrealizedPnl: number | null;
}

interface PairReturns {
  leaderReturns: number[];
  followerReturns: number[];
  lastTimestamp: number;
}

export class PaperTradingService {
  constructor(private readonly deps: PaperTradingDeps) {}

  account(): PaperAccount | null {
    return this.deps.repository.currentAccount();
  }

  /** 创建或重置模拟账户。没有账户时调度器完全空转，不会产生任何订单。 */
  createOrResetAccount(options?: {
    initialCapital?: number;
    config?: Partial<PaperTradingConfig>;
    name?: string;
  }): PaperAccount {
    const existing = this.deps.repository.currentAccount();
    const initialCapital = options?.initialCapital
      ?? existing?.initialCapital
      ?? this.deps.defaultInitialCapital
      ?? DEFAULT_PAPER_INITIAL_CAPITAL;
    const config: PaperTradingConfig = {
      ...DEFAULT_PAPER_CONFIG,
      ...(existing?.config ?? {}),
      ...(options?.config ?? {}),
    };
    if (existing) {
      return this.deps.repository.resetAccount({ id: existing.id, initialCapital, config });
    }
    return this.deps.repository.createAccount({
      name: options?.name ?? DEFAULT_PAPER_ACCOUNT_NAME,
      initialCapital,
      config,
    });
  }

  // -------------------------------------------------------------------------
  // 读取
  // -------------------------------------------------------------------------

  async snapshot(schedulerEnabled: boolean): Promise<PaperAccountSnapshot> {
    const account = this.deps.repository.currentAccount();
    if (!account) {
      return {
        account: null,
        positions: [],
        equity: [],
        trades: [],
        orders: [],
        metrics: null,
        marketCapturedAt: null,
        schedulerEnabled,
      };
    }

    let market: MarketRankingSnapshot | null = null;
    try {
      market = await this.deps.marketData.rankings();
    } catch {
      // 行情不可用时仍返回账本；未实现盈亏留空，由前端按 marketCapturedAt 标注。
    }

    const barTimestamp = alignToBar(Date.now());
    const views = this.deps.repository
      .openPositions(account.id)
      .map((position) => this.viewPosition(position, market, barTimestamp));

    return {
      account,
      positions: views,
      equity: this.deps.repository.equityCurve(account.id),
      trades: this.deps.repository.trades(account.id),
      orders: this.deps.repository.orders(account.id),
      metrics: this.buildMetrics(account, views),
      marketCapturedAt: market?.capturedAt ?? null,
      schedulerEnabled,
    };
  }

  private buildMetrics(account: PaperAccount, positions: PaperPositionView[]): PaperMetrics {
    const marginUsed = positions.reduce((sum, item) => sum + item.margin, 0);
    const unrealizedPnl = positions.reduce((sum, item) => sum + (item.unrealizedPnl ?? 0), 0);
    const grossNotional = positions.reduce((sum, item) => sum + item.notional, 0);
    const equity = account.cash + marginUsed + unrealizedPnl;
    const stats = this.deps.repository.closedTradeStats(account.id);
    return {
      equity,
      cash: account.cash,
      unrealizedPnl,
      realizedPnl: account.realizedPnl,
      totalReturnPct: account.initialCapital > 0 ? (equity / account.initialCapital - 1) * 100 : 0,
      marginUsed,
      marginLevel: marginUsed > 0 ? equity / marginUsed : null,
      grossNotional,
      openPositions: positions.length,
      feesPaid: account.feesPaid,
      fundingPaid: account.fundingPaid,
      slippagePaid: account.slippagePaid,
      closedTradeCount: stats.count,
      winRate: stats.count > 0 ? stats.wins / stats.count : null,
    };
  }

  // -------------------------------------------------------------------------
  // 定价
  // -------------------------------------------------------------------------

  /** 行情快照缺该合约时（例如已掉出 Top 50）保持缺价，不使用旧 close 回退。 */
  private priceOf(
    symbol: string,
    market: MarketRankingSnapshot | null,
    barTimestamp: number,
    context?: BacktestContext,
  ): number | null {
    const live = market?.rankings.find((item) => item.symbol === symbol);
    if (live && Number.isFinite(live.markPx) && live.markPx > 0) return live.markPx;
    if (context) return markPriceFromContext(context, symbol, barTimestamp);
    return null;
  }

  /** 按 impact 深度取成交价；盘口缺失时退回 markPx / 收盘价并记 0 滑点（成本未建模）。 */
  private fillPrice(
    symbol: string,
    direction: 1 | -1,
    market: MarketRankingSnapshot,
    barTimestamp: number,
    context?: BacktestContext,
  ): Fill | null {
    const live = market.rankings.find((item) => item.symbol === symbol);
    if (live) {
      const fill = impactFillPrice(live as AssetContext, direction);
      if (fill.price > 0) return { price: fill.price, slippage: fill.slippagePct };
    }
    const fallback = this.priceOf(symbol, market, barTimestamp, context);
    return fallback === null ? null : { price: fallback, slippage: 0 };
  }

  private markPosition(
    position: PaperPosition,
    leaderPrice: number | null,
    followerPrice: number | null,
  ): MarkedPosition {
    if (leaderPrice === null || followerPrice === null) {
      return { position, grossReturn: null, unrealizedPnl: null };
    }
    const grossReturn = pairGrossReturn({
      leaderNotional: position.leaderLeg.notional,
      followerNotional: position.followerLeg.notional,
      leaderDirection: position.leaderLeg.direction,
      followerDirection: position.followerLeg.direction,
      leaderEntryPrice: position.leaderLeg.price,
      followerEntryPrice: position.followerLeg.price,
      leaderPrice,
      followerPrice,
      notional: position.notional,
    });
    return {
      position,
      grossReturn,
      unrealizedPnl: grossReturn * position.notional + position.fundingAccrued,
    };
  }

  private viewPosition(
    position: PaperPosition,
    market: MarketRankingSnapshot | null,
    barTimestamp: number,
  ): PaperPositionView {
    const leaderPrice = this.priceOf(position.leaderLeg.symbol, market, barTimestamp);
    const followerPrice = this.priceOf(position.followerLeg.symbol, market, barTimestamp);
    const marked = this.markPosition(position, leaderPrice, followerPrice);
    return {
      ...position,
      leaderPrice,
      followerPrice,
      unrealizedPnl: marked.unrealizedPnl,
      returnPct: marked.unrealizedPnl === null || position.notional <= 0
        ? null
        : ((marked.unrealizedPnl - position.entryFee) / position.notional) * 100,
      heldBars: Math.max(0, Math.round((barTimestamp - position.entryBarTimestamp) / BAR_MS)),
    };
  }

  // -------------------------------------------------------------------------
  // 5m bar 评估
  // -------------------------------------------------------------------------

  async evaluate(options?: { now?: number }): Promise<PaperEvaluationResult> {
    const now = options?.now ?? Date.now();
    const barTimestamp = alignToBar(now);
    const account = this.deps.repository.currentAccount();
    const base: PaperEvaluationResult = {
      status: 'no_account',
      barTimestamp,
      opened: [],
      closed: [],
      skipped: [],
      liquidated: false,
      fundingSettled: 0,
      fundingMissingRate: null,
      equity: null,
      marketCapturedAt: null,
      researchGeneratedAt: null,
    };
    if (!account) return { ...base, detail: '尚未创建模拟账户' };
    if (this.deps.repository.hasEvaluated(account.id, barTimestamp)) {
      return { ...base, status: 'duplicate', detail: '该 bar 已评估，未产生新订单' };
    }

    // --- 网络 I/O 全部在事务之外完成 ---
    const market = await this.deps.marketData.rankings();
    const research = await this.deps.research.tradablePairs(account.config.researchTtlMs);
    const candidates = research.pairs.slice(0, Math.max(account.config.maxPositions * 4, 8));

    const symbols = new Set<string>();
    for (const position of this.deps.repository.openPositions(account.id)) {
      symbols.add(position.leaderLeg.symbol);
      symbols.add(position.followerLeg.symbol);
    }
    for (const pair of candidates) {
      symbols.add(pair.leader);
      symbols.add(pair.follower);
    }
    const historyStartTime = barTimestamp
      - (account.config.lookbackBars + DEFAULT_MAX_LAG_BARS + 24 * BARS_PER_HOUR) * BAR_MS;
    if (symbols.size && this.deps.ingest) {
      await this.deps.ingest.backfillSymbols([...symbols], { startTime: historyStartTime, endTime: now });
    }

    try {
      const contextSeries = [...symbols].map((symbol) => ({
        symbol,
        bars: this.deps.history.candles([symbol], historyStartTime, barTimestamp),
        funding: [],
      }));
      const context = buildBacktestContext({ series: contextSeries, dataCutoff: barTimestamp });
      return {
        ...this.runEvaluation({ account, market, candidates, barTimestamp, context }),
        marketCapturedAt: market.capturedAt,
        researchGeneratedAt: research.generatedAt,
      };
    } catch (error) {
      // 权益快照主键冲突 = 另一次执行已经处理过这个 bar，事务已整体回滚。
      if (this.deps.repository.hasEvaluated(account.id, barTimestamp)) {
        return { ...base, status: 'duplicate', detail: '该 bar 已由并发任务评估' };
      }
      throw error;
    }
  }

  /** 手动平掉一个配对，平仓原因记为 manual。 */
  async closePairPosition(pairKey: string, options?: { now?: number }): Promise<PaperTrade | null> {
    const now = options?.now ?? Date.now();
    const barTimestamp = alignToBar(now);
    const account = this.deps.repository.currentAccount();
    if (!account) return null;
    const position = this.deps.repository
      .openPositions(account.id)
      .find((item) => item.pairKey === pairKey);
    if (!position) return null;

    const market = await this.deps.marketData.rankings();
    return this.deps.database.transaction(() => {
      const ledger = this.newLedger(account);
      const trade = this.closeOne({
        ledger,
        position,
        market,
        barTimestamp,
        reason: 'manual',
        feeRate: account.config.feeRate,
      });
      this.deps.repository.updateAccount(account.id, ledger.mutation());
      return trade;
    });
  }

  /**
   * 单个 bar 的账本变更，整体在一个 BEGIN IMMEDIATE 事务里。
   * 顺序固定为「结算 funding -> 平仓 -> 强平检查 -> 开仓 -> 权益快照」（STRATEGY.md 7.1）。
   */
  private runEvaluation(input: {
    account: PaperAccount;
    market: MarketRankingSnapshot;
    candidates: PairResearchResult[];
    barTimestamp: number;
    context: BacktestContext;
  }): PaperEvaluationResult {
    const { account, market, candidates, barTimestamp, context } = input;
    const config = account.config;

    return this.deps.database.transaction(() => {
      const ledger = this.newLedger(account);
      const opened: PaperTrade[] = [];
      const closed: PaperTrade[] = [];
      const skipped: PaperSkippedCandidate[] = [];
      // 同一 bar 同一配对只允许一笔订单（paper_orders 唯一约束）。
      const touched = new Set<string>();
      let fundingSettled = 0;
      let fundingSamples = 0;
      let missingFundingSamples = 0;
      let liquidated = false;

      // 1. funding 逐小时结算
      for (const position of this.deps.repository.openPositions(account.id)) {
        const settlement = this.settleFunding(position, barTimestamp);
        fundingSettled += settlement.amount;
        fundingSamples += settlement.samples;
        missingFundingSamples += settlement.missingSamples;
      }

      // 2. 先平仓
      for (const position of this.deps.repository.openPositions(account.id)) {
        const leaderPrice = this.priceOf(position.leaderLeg.symbol, market, barTimestamp, context);
        const followerPrice = this.priceOf(position.followerLeg.symbol, market, barTimestamp, context);
        const marked = this.markPosition(position, leaderPrice, followerPrice);
        // 拿不到价格就保持持仓：配对掉出研究池不是强平理由（Phase 6）。
        if (marked.grossReturn === null) continue;
        const { reason } = evaluatePairExit({
          grossReturn: marked.grossReturn,
          funding: position.fundingAccrued,
          entryFee: position.entryFee,
          notional: position.notional,
          heldBars: Math.round((barTimestamp - position.entryBarTimestamp) / BAR_MS),
          takeProfitPct: position.takeProfitPct,
          stopLossPct: position.stopLossPct,
          maxHoldBars: position.maxHoldBars,
        });
        if (!reason) continue;
        const trade = this.closeOne({
          ledger,
          position,
          market,
          barTimestamp,
          reason,
          feeRate: config.feeRate,
          context,
        });
        if (trade) {
          closed.push(trade);
          touched.add(position.pairKey);
        }
      }

      // 3. 强平检查：口径同 open-alpha-arena 的 equity / marginUsed
      let marked = this.markAll(account.id, market, barTimestamp, context);
      let equity = this.equityOf(ledger.cash, marked);
      const marginUsed = marked.reduce((sum, item) => sum + item.position.margin, 0);
      if (marginUsed > 0 && equity / marginUsed < config.maintenanceMarginRatio) {
        for (const item of marked) {
          const trade = this.closeOne({
            ledger,
            position: item.position,
            market,
            barTimestamp,
          reason: 'liquidation',
          feeRate: config.feeRate,
          context,
          });
          if (trade) {
            closed.push(trade);
            touched.add(item.position.pairKey);
          }
        }
        ledger.liquidate(Date.now());
        liquidated = true;
        marked = this.markAll(account.id, market, barTimestamp, context);
        equity = this.equityOf(ledger.cash, marked);
      }

      // 4. 开仓
      if (ledger.status === 'active') {
        this.openCandidates({
          account,
          config,
          market,
          candidates,
          barTimestamp,
          ledger,
          equity,
          held: marked.map((item) => item.position),
          touched,
          opened,
          skipped,
          context,
        });
      } else {
        for (const pair of candidates) {
          if (touched.has(pair.pairId)) continue;
          skipped.push(this.recordSkip({
            accountId: account.id,
            barTimestamp,
            pair,
            reason: 'account_liquidated',
            signalZ: null,
          }));
          touched.add(pair.pairId);
        }
      }

      // 5. 权益快照。它的主键同时是「这个 bar 已经跑过」的标记。
      const finalMarked = this.markAll(account.id, market, barTimestamp, context);
      const point: PaperEquityPoint = {
        barTimestamp,
        cash: ledger.cash,
        equity: this.equityOf(ledger.cash, finalMarked),
        unrealizedPnl: finalMarked.reduce((sum, item) => sum + (item.unrealizedPnl ?? 0), 0),
        marginUsed: finalMarked.reduce((sum, item) => sum + item.position.margin, 0),
        grossNotional: finalMarked.reduce((sum, item) => sum + item.position.notional, 0),
        openPositions: finalMarked.length,
      };
      this.deps.repository.saveEquitySnapshot(account.id, point);
      this.deps.repository.updateAccount(account.id, ledger.mutation());

      return {
        status: 'evaluated' as const,
        barTimestamp,
        opened,
        closed,
        skipped,
        liquidated,
        fundingSettled,
        fundingMissingRate: fundingSamples ? missingFundingSamples / fundingSamples : null,
        equity: point,
        marketCapturedAt: null,
        researchGeneratedAt: null,
      };
    });
  }

  private markAll(
    accountId: string,
    market: MarketRankingSnapshot,
    barTimestamp: number,
    context?: BacktestContext,
  ): MarkedPosition[] {
    return this.deps.repository.openPositions(accountId).map((position) => this.markPosition(
      position,
      this.priceOf(position.leaderLeg.symbol, market, barTimestamp, context),
      this.priceOf(position.followerLeg.symbol, market, barTimestamp, context),
    ));
  }

  /**
   * 权益 = 自由现金 + 占用保证金 + 未实现盈亏（含已累计 funding）。
   * 开仓手续费在开仓时已从现金扣除，不在这里重复扣。
   */
  private equityOf(cash: number, marked: MarkedPosition[]): number {
    return marked.reduce(
      (sum, item) => sum + item.position.margin + (item.unrealizedPnl ?? 0),
      cash,
    );
  }

  /**
   * 逐小时结算 funding。缺数据的小时不推进水位，也不用当前值回填
   * （DATA_MODEL 第 4 节），等回补补齐后下一次评估自然会补上。
   */
  private settleFunding(position: PaperPosition, barTimestamp: number): FundingSettlement {
    const firstHour = Math.floor(position.fundingSettledThrough / HOUR_MS) * HOUR_MS + HOUR_MS;
    const lastHour = Math.floor(barTimestamp / HOUR_MS) * HOUR_MS;
    if (firstHour > lastHour) return { amount: 0, samples: 0, missingSamples: 0 };
    const to = lastHour + 1;
    const leaderRows = this.deps.history.funding(position.leaderLeg.symbol, firstHour, to);
    const followerRows = this.deps.history.funding(position.followerLeg.symbol, firstHour, to);
    const leaderByHour = new Map(leaderRows.map((row) => [row.timestamp, row.fundingRate]));
    const followerByHour = new Map(followerRows.map((row) => [row.timestamp, row.fundingRate]));
    const expectedHours = Math.floor((lastHour - firstHour) / HOUR_MS) + 1;
    const expectedSamples = expectedHours * 2;
    let missingSamples = 0;
    for (let hour = firstHour; hour <= lastHour; hour += HOUR_MS) {
      if (!leaderByHour.has(hour)) missingSamples += 1;
      if (!followerByHour.has(hour)) missingSamples += 1;
    }

    let accrued = 0;
    let watermark = position.fundingSettledThrough;
    // 只推进连续且双腿齐全的小时；有缺口时保留水位，回补后再一次性补结算。
    for (let hour = firstHour; hour <= lastHour; hour += HOUR_MS) {
      const leaderRate = leaderByHour.get(hour);
      const followerRate = followerByHour.get(hour);
      if (leaderRate === undefined || followerRate === undefined) break;
      accrued -= position.leaderLeg.notional * position.leaderLeg.direction * leaderRate;
      accrued -= position.followerLeg.notional * position.followerLeg.direction * followerRate;
      watermark = hour;
    }
    if (watermark > position.fundingSettledThrough) this.deps.repository.updatePositionFunding(
      position.id,
      position.fundingAccrued + accrued,
      watermark,
    );
    return { amount: accrued, samples: expectedSamples, missingSamples };
  }

  private newLedger(account: PaperAccount): Ledger {
    let cash = account.cash;
    let realizedPnl = account.realizedPnl;
    let feesPaid = account.feesPaid;
    let fundingPaid = account.fundingPaid;
    let slippagePaid = account.slippagePaid;
    let status: PaperAccount['status'] = account.status;
    let liquidatedAt: number | undefined;

    return {
      get cash() { return cash; },
      get status() { return status; },
      spend(amount) { cash -= amount; },
      receive(amount) { cash += amount; },
      addFees(amount) { feesPaid += amount; },
      addFunding(amount) { fundingPaid += amount; },
      addSlippage(amount) { slippagePaid += amount; },
      addRealized(amount) { realizedPnl += amount; },
      liquidate(at) { status = 'liquidated'; liquidatedAt = at; },
      mutation() {
        return {
          cash,
          realizedPnl,
          feesPaid,
          fundingPaid,
          slippagePaid,
          status,
          ...(liquidatedAt === undefined ? {} : { liquidatedAt }),
        };
      },
    };
  }

  private closeOne(input: {
    ledger: Ledger;
    position: PaperPosition;
    market: MarketRankingSnapshot;
    barTimestamp: number;
    reason: PaperExitReason;
    feeRate: number;
    context?: BacktestContext;
  }): PaperTrade | null {
    const { ledger, position, market, barTimestamp, reason, feeRate, context } = input;
    // 平仓方向与开仓相反：多头腿卖出、空头腿买回。
    const leaderExit: 1 | -1 = position.leaderLeg.direction === 1 ? -1 : 1;
    const followerExit: 1 | -1 = position.followerLeg.direction === 1 ? -1 : 1;
    const leaderFill = this.fillPrice(position.leaderLeg.symbol, leaderExit, market, barTimestamp, context);
    const followerFill = this.fillPrice(
      position.followerLeg.symbol,
      followerExit,
      market,
      barTimestamp,
      context,
    );
    if (!leaderFill || !followerFill) return null;

    const grossReturn = pairGrossReturn({
      leaderNotional: position.leaderLeg.notional,
      followerNotional: position.followerLeg.notional,
      leaderDirection: position.leaderLeg.direction,
      followerDirection: position.followerLeg.direction,
      leaderEntryPrice: position.leaderLeg.price,
      followerEntryPrice: position.followerLeg.price,
      leaderPrice: leaderFill.price,
      followerPrice: followerFill.price,
      notional: position.notional,
    });
    const exitFee = takerFee(position.notional, feeRate);
    const pnl = grossReturn * position.notional + position.fundingAccrued - exitFee;
    // 滑点已经体现在成交价里，这里只做归因统计，不再二次扣减。
    const slippage = position.leaderLeg.notional * leaderFill.slippage
      + position.followerLeg.notional * followerFill.slippage;

    ledger.receive(position.margin + pnl);
    ledger.addFees(exitFee);
    ledger.addFunding(position.fundingAccrued);
    ledger.addSlippage(slippage);
    ledger.addRealized(pnl);

    const order = this.deps.repository.insertOrder({
      accountId: position.accountId,
      barTimestamp,
      pairKey: position.pairKey,
      leader: position.leaderLeg.symbol,
      follower: position.followerLeg.symbol,
      intent: 'close',
      side: position.side,
      status: 'filled',
      requestedNotional: position.notional,
    });
    const trade = this.deps.repository.insertTrade({
      accountId: position.accountId,
      orderId: order.id,
      positionId: position.id,
      pairKey: position.pairKey,
      barTimestamp,
      action: 'close',
      side: position.side,
      exitReason: reason,
      leaderLeg: {
        symbol: position.leaderLeg.symbol,
        direction: leaderExit,
        size: position.leaderLeg.size,
        price: leaderFill.price,
        notional: position.leaderLeg.size * leaderFill.price,
      },
      followerLeg: {
        symbol: position.followerLeg.symbol,
        direction: followerExit,
        size: position.followerLeg.size,
        price: followerFill.price,
        notional: position.followerLeg.size * followerFill.price,
      },
      notional: position.notional,
      fees: position.entryFee + exitFee,
      slippage: position.entrySlippage + slippage,
      funding: position.fundingAccrued,
      pnl,
      returnPct: position.notional > 0 ? (pnl / position.notional) * 100 : 0,
    });
    this.deps.repository.deletePosition(position.id);
    return trade;
  }

  // -------------------------------------------------------------------------
  // 开仓
  // -------------------------------------------------------------------------

  private recordSkip(input: {
    accountId: string;
    barTimestamp: number;
    pair: PairResearchResult;
    reason: PaperSkipReason;
    signalZ: number | null;
  }): PaperSkippedCandidate {
    this.deps.repository.insertOrder({
      accountId: input.accountId,
      barTimestamp: input.barTimestamp,
      pairKey: input.pair.pairId,
      leader: input.pair.leader,
      follower: input.pair.follower,
      intent: 'open',
      side: input.pair.relationSign > 0 ? 'long_follower' : 'short_follower',
      status: 'skipped',
      skipReason: input.reason,
      signalZ: input.signalZ,
    });
    return {
      pairKey: input.pair.pairId,
      leader: input.pair.leader,
      follower: input.pair.follower,
      reason: input.reason,
      signalZ: input.signalZ,
    };
  }

  /**
   * 从共同时间轴构造两腿对数收益。
   *
   * `candles()` 的区间是 `[start, barTimestamp)`，正在形成的 bar 天然被排除，
   * 因此信号读不到判定时点之后的数据。
   */
  private pairReturns(
    pair: PairResearchResult,
    barTimestamp: number,
    lookbackBars: number,
    context?: BacktestContext,
  ): PairReturns | null {
    const latestBarSegment = (timestamps: number[]): number[] => {
      if (!timestamps.length) return [];
      let segmentStart = timestamps.length - 1;
      while (segmentStart > 0 && timestamps[segmentStart]! - timestamps[segmentStart - 1]! === BAR_MS) segmentStart -= 1;
      return timestamps.slice(Math.max(segmentStart, timestamps.length - (lookbackBars + 2)));
    };
    if (context) {
      const leaderBars = context.barsBySymbol.get(pair.leader);
      const followerBars = context.barsBySymbol.get(pair.follower);
      if (!leaderBars || !followerBars) return null;
      const timestamps = [...leaderBars.keys()]
        .filter((timestamp) => {
          const leader = leaderBars.get(timestamp);
          const follower = followerBars.get(timestamp);
          return follower !== undefined && timestamp < barTimestamp
            && leader !== undefined && Number.isFinite(leader.close) && leader.close > 0
            && Number.isFinite(follower.close) && follower.close > 0;
        })
        .sort((a, b) => a - b)
      const segment = latestBarSegment(timestamps);
      if (segment.length < SIGNAL_MIN_VOLATILITY_SAMPLES + 2) return null;
      const leaderReturns: number[] = [];
      const followerReturns: number[] = [];
      for (let index = 1; index < segment.length; index += 1) {
        const previous = segment[index - 1]!;
        const current = segment[index]!;
        const previousLeader = leaderBars.get(previous)!.close;
        const currentLeader = leaderBars.get(current)!.close;
        const previousFollower = followerBars.get(previous)!.close;
        const currentFollower = followerBars.get(current)!.close;
        if (!(previousLeader > 0 && currentLeader > 0 && previousFollower > 0 && currentFollower > 0)) return null;
        leaderReturns.push(Math.log(currentLeader / previousLeader));
        followerReturns.push(Math.log(currentFollower / previousFollower));
      }
      return { leaderReturns, followerReturns, lastTimestamp: segment.at(-1)! };
    }
    const startTime = barTimestamp - (lookbackBars + 2) * BAR_MS;
    const bars = this.deps.history.candles([pair.leader, pair.follower], startTime, barTimestamp);
    const leaderCloses = new Map<number, number>();
    const followerCloses = new Map<number, number>();
    for (const bar of bars) {
      if (!(bar.close > 0)) continue;
      if (bar.symbol === pair.leader) leaderCloses.set(bar.timestamp, bar.close);
      else if (bar.symbol === pair.follower) followerCloses.set(bar.timestamp, bar.close);
    }
    const timestamps = [...leaderCloses.keys()]
      .filter((timestamp) => followerCloses.has(timestamp))
      .sort((a, b) => a - b);
    const segment = latestBarSegment(timestamps);
    if (segment.length < SIGNAL_MIN_VOLATILITY_SAMPLES + 2) return null;

    const leaderReturns: number[] = [];
    const followerReturns: number[] = [];
    for (let index = 1; index < segment.length; index += 1) {
      const previous = segment[index - 1]!;
      const current = segment[index]!;
      leaderReturns.push(Math.log(leaderCloses.get(current)! / leaderCloses.get(previous)!));
      followerReturns.push(Math.log(followerCloses.get(current)! / followerCloses.get(previous)!));
    }
    return { leaderReturns, followerReturns, lastTimestamp: segment.at(-1)! };
  }

  private openCandidates(input: {
    account: PaperAccount;
    config: PaperTradingConfig;
    market: MarketRankingSnapshot;
    candidates: PairResearchResult[];
    barTimestamp: number;
    ledger: Ledger;
    equity: number;
    held: PaperPosition[];
    touched: Set<string>;
    opened: PaperTrade[];
    skipped: PaperSkippedCandidate[];
    context?: BacktestContext;
  }): void {
    const { account, config, market, candidates, barTimestamp, ledger, equity, context } = input;
    const heldPairs = new Set(input.held.map((position) => position.pairKey));
    // 单标的按净名义敞口统计，方向相反的两腿净额化（STRATEGY.md 7.1）。
    const netExposure = new Map<string, number>();
    for (const position of input.held) {
      for (const leg of [position.leaderLeg, position.followerLeg]) {
        netExposure.set(leg.symbol, (netExposure.get(leg.symbol) ?? 0) + leg.notional * leg.direction);
      }
    }
    const exposureLimit = Math.max(0, equity) * config.maxSymbolExposurePct;
    let openCount = input.held.length;

    const skip = (pair: PairResearchResult, reason: PaperSkipReason, signalZ: number | null): void => {
      input.skipped.push(this.recordSkip({
        accountId: account.id,
        barTimestamp,
        pair,
        reason,
        signalZ,
      }));
      input.touched.add(pair.pairId);
    };

    for (const pair of candidates) {
      if (input.touched.has(pair.pairId)) continue;
      if (heldPairs.has(pair.pairId)) { skip(pair, 'already_open', null); continue; }
      if (openCount >= config.maxPositions) { skip(pair, 'max_positions', null); continue; }

      const leaderMarket = market.rankings.find((item) => item.symbol === pair.leader);
      const followerMarket = market.rankings.find((item) => item.symbol === pair.follower);
      if (!leaderMarket || !followerMarket) { skip(pair, 'missing_price', null); continue; }

      const returns = this.pairReturns(pair, barTimestamp, config.lookbackBars, context);
      // 最近一根已收盘 bar 必须就是上一个 5m bar，否则是陈旧数据。
      if (!returns || returns.lastTimestamp < barTimestamp - BAR_MS) {
        skip(pair, 'insufficient_history', null);
        continue;
      }

      const features = context ? getBacktestPairFeatures(context, pair) : null;
      const latestGlobalIndex = context?.timestampIndex.get(returns.lastTimestamp);
      const latestLocalIndex = latestGlobalIndex === undefined || !features
        ? -1
        : features.localIndexByGlobal[latestGlobalIndex]!;
      const signal = latestLocalIndex >= 0 && features
        ? evaluateShockSignal({
          leaderReturns: features.leaderReturns,
          index: latestLocalIndex,
          signalZ: config.signalZ,
          relationSign: pair.relationSign,
          precomputedVolatility: features.signalVolatility[latestLocalIndex],
        })
        : evaluateShockSignal({
          leaderReturns: returns.leaderReturns,
          index: returns.leaderReturns.length - 1,
          signalZ: config.signalZ,
          relationSign: pair.relationSign,
        });
      if (!signal.triggered) { skip(pair, 'no_signal', signal.z); continue; }

      if (config.trendFilter !== 'off') {
        // Paper 在当前 5m 边界评估上一根已收盘 bar；barTimestamp 本身通常还没有
        // candle，因此趋势必须与冲击信号使用同一个 lastTimestamp。
        const profile = context && latestGlobalIndex !== undefined
          ? trendProfileFromContext(context, pair.follower, latestGlobalIndex)
          : null;
        if (!profile || !trendFilterAllows({ profile, mode: config.trendFilter })) {
          skip(pair, 'trend_filter', signal.z);
          continue;
        }
      }

      const beta = features?.beta ?? pairBeta(returns.followerReturns, returns.leaderReturns);
      const sigmaSpread = features?.sigmaSpread ?? (() => {
        if (!returns.leaderReturns.length) return 0;
        let sum = 0;
        for (let index = 0; index < returns.leaderReturns.length; index += 1) {
          const spread = returns.followerReturns[index]! - beta * returns.leaderReturns[index]!;
          sum += spread * spread;
        }
        return Math.sqrt(sum / returns.leaderReturns.length);
      })();
      const maxHoldBars = resolveMaxHoldBars(pair.lagBars, config.maxHoldBars);
      const scale = Math.sqrt(maxHoldBars);
      const takeProfitPct = config.takeProfitSigmaMult * sigmaSpread * scale;
      const stopLossPct = config.stopLossSigmaMult * sigmaSpread * scale;
      const expectedReturnPct = Math.abs(signal.z ?? config.signalZ) * sigmaSpread * scale;

      const cost = roundTripCostPct({
        feeRate: config.feeRate,
        leaderSpreadBps: leaderMarket.spreadBps,
        followerSpreadBps: followerMarket.spreadBps,
      });
      if (!(expectedReturnPct > 0) || !meetsCostFloor(expectedReturnPct, cost, config.costFloorMultiple)) {
        skip(pair, 'cost_floor', signal.z);
        continue;
      }

      const leaderFill = this.fillPrice(pair.leader, signal.leaderDirection, market, barTimestamp, context);
      const followerFill = this.fillPrice(
        pair.follower,
        signal.followerDirection,
        market,
        barTimestamp,
        context,
      );
      if (!leaderFill || !followerFill) { skip(pair, 'missing_price', signal.z); continue; }

      const target = Math.max(0, equity) * config.positionPct;
      const split = splitPairNotional(target, beta);
      const leaderSize = roundSize(split.leaderNotional / leaderFill.price, leaderMarket.szDecimals);
      const followerSize = roundSize(
        split.followerNotional / followerFill.price,
        followerMarket.szDecimals,
      );
      if (leaderSize <= 0 || followerSize <= 0) { skip(pair, 'size_rounding', signal.z); continue; }

      // 取整后按实际成交数量重新校准两腿名义，不沿用取整前的目标值。
      const leaderNotional = leaderSize * leaderFill.price;
      const followerNotional = followerSize * followerFill.price;
      const notional = leaderNotional + followerNotional;

      const nextLeaderExposure = (netExposure.get(pair.leader) ?? 0)
        + leaderNotional * signal.leaderDirection;
      const nextFollowerExposure = (netExposure.get(pair.follower) ?? 0)
        + followerNotional * signal.followerDirection;
      if (
        Math.abs(nextLeaderExposure) > exposureLimit
        || Math.abs(nextFollowerExposure) > exposureLimit
      ) {
        skip(pair, 'symbol_exposure', signal.z);
        continue;
      }

      const margin = notional / Math.max(1, config.leverage);
      const entryFee = takerFee(notional, config.feeRate);
      if (ledger.cash < margin + entryFee) { skip(pair, 'insufficient_cash', signal.z); continue; }

      const entrySlippage = leaderNotional * leaderFill.slippage
        + followerNotional * followerFill.slippage;
      ledger.spend(margin + entryFee);
      ledger.addFees(entryFee);
      ledger.addSlippage(entrySlippage);

      const order = this.deps.repository.insertOrder({
        accountId: account.id,
        barTimestamp,
        pairKey: pair.pairId,
        leader: pair.leader,
        follower: pair.follower,
        intent: 'open',
        side: signal.side,
        status: 'filled',
        signalZ: signal.z,
        requestedNotional: notional,
      });
      const position = this.deps.repository.insertPosition({
        accountId: account.id,
        pairKey: pair.pairId,
        leaderLeg: {
          symbol: pair.leader,
          direction: signal.leaderDirection,
          size: leaderSize,
          price: leaderFill.price,
          notional: leaderNotional,
        },
        followerLeg: {
          symbol: pair.follower,
          direction: signal.followerDirection,
          size: followerSize,
          price: followerFill.price,
          notional: followerNotional,
        },
        lagBars: pair.lagBars,
        side: signal.side,
        notional,
        margin,
        entryFee,
        entrySlippage,
        fundingAccrued: 0,
        // 开仓所在小时的 funding 不由本仓位承担，从下一完整小时开始计提。
        fundingSettledThrough: barTimestamp,
        takeProfitPct,
        stopLossPct,
        maxHoldBars,
        entryBarTimestamp: barTimestamp,
      });
      const trade = this.deps.repository.insertTrade({
        accountId: account.id,
        orderId: order.id,
        positionId: position.id,
        pairKey: pair.pairId,
        barTimestamp,
        action: 'open',
        side: signal.side,
        exitReason: null,
        leaderLeg: position.leaderLeg,
        followerLeg: position.followerLeg,
        notional,
        fees: entryFee,
        slippage: entrySlippage,
        funding: 0,
        pnl: 0,
        returnPct: 0,
      });

      input.opened.push(trade);
      input.touched.add(pair.pairId);
      heldPairs.add(pair.pairId);
      netExposure.set(pair.leader, nextLeaderExposure);
      netExposure.set(pair.follower, nextFollowerExposure);
      openCount += 1;
    }
  }
}
