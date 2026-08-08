/**
 * 历史每日动态候选池组合回测。
 *
 * 这个引擎刻意与静态 `runPortfolioBacktest` 分开：静态入口表达“固定一组
 * 配对回看”，本入口表达“每个 UTC 决策日只允许当日 Top-K 开新仓”。两者
 * 共享信号、资金、费用、funding 和风险约束，但不共享会造成未来参数污染的
 * PairRuntime。
 */
import {
  BAR_MS,
  PORTFOLIO_STRATEGY_VERSION,
  RESEARCH_STRATEGY_VERSION,
  TREND_CONFIG_VERSION,
  HOUR_MS,
} from '../../../shared/constants.js';
import type {
  DailyPairSelectionSnapshot,
  PairContribution,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
  PortfolioEquityPoint,
  PortfolioMetrics,
  PortfolioTrade,
  PairResearchResult,
  TrendContribution,
  TrendProfile,
  WalkForwardBacktestResult,
} from '../../../shared/types.js';
import { trendFilterAllows } from '../features/trend.js';
import { computePortfolioMetrics } from './metrics.js';
import { BACKTEST_FEATURE_ENGINE_VERSION, type BacktestContext, getBacktestPairFeatures, pairTrendAdjustmentFor, trendProfileFromContext, executionPriceFromContext, markPriceFromContext } from './context.js';
import { getBacktestContext } from './contextCache.js';
import type { BacktestSeries } from './portfolioEngine.js';
import {
  barCloseBoundaryTimestamp,
  evaluatePairExit,
  evaluateShockSignal,
  heldBarsAtBarClose,
  pairGrossReturn,
  resolveMaxHoldBars,
  sidesForRelation,
  splitPairNotional,
} from './signals/leadLag.js';
import { DEFAULT_PORTFOLIO_CONFIG } from './portfolioEngine.js';

interface PairRuntime {
  selectionId: string;
  selection: DailyPairSelectionSnapshot['pairs'][number];
  pair: PairResearchResult;
  signalFeatures: NonNullable<ReturnType<typeof getBacktestPairFeatures>>;
  modelFeatures: NonNullable<ReturnType<typeof getBacktestPairFeatures>>;
  leaderSymbolIndex: number;
  followerSymbolIndex: number;
  beta: number;
  maxHold: number;
  sigmaSpread: number;
  takeProfit: number;
  stopLoss: number;
  side: 'long_follower' | 'short_follower';
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
}

interface OpenPosition {
  pair: PairRuntime;
  entryGlobalIndex: number;
  entryTimestamp: number;
  entryLeader: number;
  entryFollower: number;
  notional: number;
  leaderNotional: number;
  followerNotional: number;
  margin: number;
  entryFee: number;
  entrySlippage: number;
  funding: number;
}

interface PendingEntry {
  pair: PairRuntime;
  notional: number;
  entryGlobalIndex: number;
  entryTimestamp: number;
  margin: number;
  entryFee: number;
  entrySlippage: number;
}

function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`动态组合序列缺少下标 ${index}`);
  return value;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function pairKey(pair: PairResearchResult): string {
  return `${pair.leader}->${pair.follower}`;
}

function selectionAt(schedule: DailyPairSelectionSnapshot[], timestamp: number): DailyPairSelectionSnapshot | null {
  let active: DailyPairSelectionSnapshot | null = null;
  for (const selection of schedule) {
    if (selection.effectiveFrom > timestamp) break;
    if (timestamp < selection.effectiveUntil) active = selection;
  }
  return active;
}

function buildRuntime(input: {
  selection: DailyPairSelectionSnapshot['pairs'][number];
  context: BacktestContext;
  config: PortfolioBacktestConfig;
}): PairRuntime | null {
  const { selection, context, config } = input;
  // Model parameters (beta/sigma) are estimated only through decisionTime.
  // Signal returns use the full already-loaded backtest axis, but each signal's
  // volatility is itself computed from earlier returns only.
  const modelFeatures = getBacktestPairFeatures(context, selection.pair, selection.decisionTime);
  const signalFeatures = getBacktestPairFeatures(context, selection.pair);
  if (!modelFeatures || !signalFeatures) return null;
  const maxHold = resolveMaxHoldBars(selection.pair.lagBars, config.maxHoldBars);
  const { side, leaderDirection, followerDirection } = sidesForRelation(selection.pair.relationSign);
  const beta = modelFeatures.beta;
  return {
    selectionId: selection.selectionId,
    selection,
    pair: selection.pair,
    signalFeatures,
    modelFeatures,
    leaderSymbolIndex: context.symbols.indexOf(selection.pair.leader),
    followerSymbolIndex: context.symbols.indexOf(selection.pair.follower),
    beta,
    maxHold,
    sigmaSpread: modelFeatures.sigmaSpread,
    takeProfit: config.takeProfitSigmaMult * modelFeatures.sigmaSpread * Math.sqrt(maxHold),
    stopLoss: config.stopLossSigmaMult * modelFeatures.sigmaSpread * Math.sqrt(maxHold),
    side,
    leaderDirection,
    followerDirection,
  };
}

function baseResult(input: {
  config: PortfolioBacktestConfig;
  selections: DailyPairSelectionSnapshot[];
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  strategyVersion?: string;
}): WalkForwardBacktestResult {
  const emptyMetrics: PortfolioMetrics = computePortfolioMetrics({ equity: [], trades: [], initialCapital: input.config.initialCapital, finalCapital: input.config.initialCapital });
  return {
    config: input.config,
    metrics: emptyMetrics,
    equity: [],
    trades: [],
    foldResults: [],
    skipReasons: {},
    exitReasons: {},
    pairContributions: [],
    trendContributions: [],
    warnings: [],
    fundingMissingRate: null,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
    strategyVersion: input.strategyVersion ?? PORTFOLIO_STRATEGY_VERSION,
    trendConfigVersion: TREND_CONFIG_VERSION,
    selections: input.selections,
    universes: [],
    dailySelectionStats: { requestedDays: input.selections.length, readyDays: 0, emptyDays: 0, unavailableDays: 0, failedDays: 0, uniquePairs: 0, turnover: 0 },
    survivorBias: input.selections.some((selection) => selection.warnings.some((warning) => warning.includes('survivor'))),
    marketUniverseMode: 'daily_candle_notional',
    researchStrategyVersion: RESEARCH_STRATEGY_VERSION,
    backtestStrategyVersion: input.strategyVersion ?? PORTFOLIO_STRATEGY_VERSION,
    featureEngineVersion: BACKTEST_FEATURE_ENGINE_VERSION,
    fallbackPolicy: 'strict',
    selectedPairCount: input.selections.reduce((sum, selection) => sum + selection.pairs.length, 0),
    signalEvaluatedCount: 0,
    signalTriggeredCount: 0,
    skippedNoShock: 0,
    skippedResponseCompleted: 0,
    skippedCostFloor: 0,
    skippedPositionLimit: 0,
    skippedSymbolExposure: 0,
    skippedInsufficientMargin: 0,
    openedPairCount: 0,
    closedTradeCount: 0,
  };
}

export function runDynamicPortfolioBacktest(input: {
  schedule: DailyPairSelectionSnapshot[];
  series: BacktestSeries[];
  config?: Partial<PortfolioBacktestConfig>;
  startTime: number;
  endTime: number;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  context?: BacktestContext;
  progress?: (progress: number) => void;
  strategyVersion?: string;
}): WalkForwardBacktestResult {
  const config = { ...DEFAULT_PORTFOLIO_CONFIG, ...input.config };
  const schedule = [...input.schedule].sort((a, b) => a.effectiveFrom - b.effectiveFrom || a.decisionTime - b.decisionTime);
  const context = input.context ?? getBacktestContext({
    series: input.series,
    datasetVersion: input.datasetVersion,
    dataCutoff: input.dataCutoff ?? input.endTime,
    featureConfigVersion: JSON.stringify({ features: config.features }),
  });
  const result = baseResult({ config, selections: schedule, datasetVersion: input.datasetVersion, dataCutoff: input.dataCutoff ?? input.endTime, strategyVersion: input.strategyVersion });
  result.featureEngineVersion = context.featureEngineVersion;
  result.marketUniverseMode = (schedule.find((selection) => selection.marketUniverseId)?.marketUniverseId.includes('recorded') ? 'recorded_snapshot' : 'daily_candle_notional');
  result.dailySelectionStats = {
    requestedDays: schedule.length,
    readyDays: schedule.filter((selection) => selection.status === 'ready').length,
    emptyDays: schedule.filter((selection) => selection.status === 'empty').length,
    unavailableDays: schedule.filter((selection) => selection.status === 'unavailable').length,
    failedDays: schedule.filter((selection) => selection.status === 'failed').length,
    uniquePairs: new Set(schedule.flatMap((selection) => selection.pairs.map((pair) => pair.pairKey))).size,
    turnover: schedule.length > 1 ? schedule.slice(1).reduce((sum, selection, index) => {
      const previous = new Set(at(schedule, index).pairs.map((pair) => pair.pairKey));
      const current = new Set(selection.pairs.map((pair) => pair.pairKey));
      const changed = new Set([...previous, ...current]).size;
      return sum + (changed ? [...previous].filter((key) => !current.has(key)).length / changed : 0);
    }, 0) / (schedule.length - 1) : 0,
  };
  if (!schedule.length) return result;

  const runtimes: PairRuntime[] = [];
  for (const selection of schedule) {
    if (selection.status !== 'ready') continue;
    for (const pair of selection.pairs) {
      const runtime = buildRuntime({ selection: pair, context, config });
      if (runtime) runtimes.push(runtime);
      else result.skipReasons.insufficient_history = (result.skipReasons.insufficient_history ?? 0) + 1;
    }
  }
  const runtimeBySelection = new Map(runtimes.map((runtime) => [runtime.selectionId, runtime]));
  const fundingBySymbol = context.fundingBySymbol;
  const globalTimestamps = context.timestamps.filter((timestamp) => timestamp >= input.startTime && timestamp < input.endTime);
  if (!globalTimestamps.length) {
    const selectedPairCount = schedule.reduce((sum, selection) => sum + selection.pairs.length, 0);
    if (!selectedPairCount) {
      const unavailableDays = schedule.filter((selection) => selection.status === 'unavailable').length;
      const failedDays = schedule.filter((selection) => selection.status === 'failed').length;
      const emptyDays = schedule.filter((selection) => selection.status === 'empty').length;
      const notResearchedDays = unavailableDays + failedDays;
      if (emptyDays && notResearchedDays) {
        result.warnings.push(`动态组合回测已完成，但交易数为 0：${emptyDays} 个决策日已执行滚动评分却没有形成可评分配对；${unavailableDays} 个行情/市场池不可用、${failedDays} 个研究失败的决策日未执行滚动评分`);
      } else if (notResearchedDays) {
        result.warnings.push(`没有生成动态 Top K：${unavailableDays} 个决策日行情/市场池不可用，${failedDays} 个决策日研究失败；这些日期未执行滚动评分`);
      } else if (emptyDays) {
        result.warnings.push(`每日滚动评分已执行；动态组合回测已完成，但 ${emptyDays} 个决策日均未形成具备共同样本的可评分配对，本次交易数为 0`);
      } else {
        result.warnings.push('selection 日程为空，未生成动态 Top K');
      }
    } else if (!context.timestamps.length) {
      result.warnings.push(`已选择 ${selectedPairCount} 个配对，但入选标的没有加载到可用的 5m K 线`);
    } else {
      const first = context.timestamps[0];
      const last = context.timestamps.at(-1);
      result.warnings.push(`5m K 线与动态回测区间不重叠：requested=[${new Date(input.startTime).toISOString()}, ${new Date(input.endTime).toISOString()})，available=[${first === undefined ? '—' : new Date(first).toISOString()}, ${last === undefined ? '—' : new Date(last).toISOString()}]`);
    }
    return result;
  }

  const open: OpenPosition[] = [];
  let pendingForNext: PendingEntry[] = [];
  const trades: PortfolioTrade[] = [];
  const equity: PortfolioEquityPoint[] = [];
  const exitReasons: Record<string, number> = {};
  const skipReasons = result.skipReasons;
  const pairAgg = new Map<string, PairContribution>();
  const trendAgg = new Map<string, TrendContribution>();
  let cash = config.initialCapital;
  let pendingExecutionCosts = 0;
  let fundingSamples = 0;
  let missingFundingSamples = 0;
  const takerFee = (notional: number) => Math.abs(notional) * config.feeRate;
  const slippageCost = (notional: number) => Math.abs(notional) * (config.slippageBps / 10_000);
  const markPrice = (symbol: string, timestamp: number) => markPriceFromContext(context, symbol, timestamp);
  const trendsAt = (symbol: string, timestamp: number): TrendProfile | null => {
    const index = context.timestampIndex.get(timestamp);
    return index === undefined ? null : trendProfileFromContext(context, symbol, index);
  };
  const currentEquity = (timestamp: number): number => {
    const margins = open.reduce((sum, position) => sum + position.margin, 0);
    const pending = pendingForNext.reduce((sum, entry) => sum + entry.margin, 0);
    let unrealized = 0;
    for (const position of open) {
      const leader = markPrice(position.pair.pair.leader, timestamp);
      const follower = markPrice(position.pair.pair.follower, timestamp);
      if (leader === null || follower === null) continue;
      unrealized += position.leaderNotional * position.pair.leaderDirection * (leader / position.entryLeader - 1);
      unrealized += position.followerNotional * position.pair.followerDirection * (follower / position.entryFollower - 1);
      unrealized += position.funding;
    }
    return cash + margins + pending - pendingExecutionCosts + unrealized;
  };
  const exposure = (): Float64Array => {
    const net = new Float64Array(context.symbols.length);
    for (const position of open) {
      if (position.pair.leaderSymbolIndex >= 0) net[position.pair.leaderSymbolIndex] = (net[position.pair.leaderSymbolIndex] ?? 0) + position.leaderNotional * position.pair.leaderDirection;
      if (position.pair.followerSymbolIndex >= 0) net[position.pair.followerSymbolIndex] = (net[position.pair.followerSymbolIndex] ?? 0) + position.followerNotional * position.pair.followerDirection;
    }
    return net;
  };

  for (let p = 0; p < globalTimestamps.length; p += 1) {
    const timestamp = at(globalTimestamps, p);
    const active = selectionAt(schedule, timestamp);
    const activeKeys = new Set(active?.pairs.map((pair) => pair.pairKey) ?? []);

    // 在新 selection 生效时先取消已掉榜、尚未成交的 entry；已有持仓不动。
    if (pendingForNext.length) {
      const retained: PendingEntry[] = [];
      for (const entry of pendingForNext) {
        if (activeKeys.has(pairKey(entry.pair.pair))) {
          retained.push(entry);
          continue;
        }
        cash += entry.margin;
        pendingExecutionCosts -= entry.entryFee + entry.entrySlippage;
        skipReasons.selection_changed = (skipReasons.selection_changed ?? 0) + 1;
      }
      pendingForNext = retained;
    }

    // A. 上一根 bar 排队的订单在当前 bar 开盘成交。
    for (const entry of pendingForNext) {
      const leaderOpen = executionPriceFromContext(context, entry.pair.pair.leader, timestamp);
      const followerOpen = executionPriceFromContext(context, entry.pair.pair.follower, timestamp);
      if (leaderOpen === null || followerOpen === null) {
        cash += entry.margin;
        pendingExecutionCosts -= entry.entryFee + entry.entrySlippage;
        skipReasons.missing_price = (skipReasons.missing_price ?? 0) + 1;
        continue;
      }
      const split = splitPairNotional(entry.notional, entry.pair.beta);
      open.push({
        pair: entry.pair,
        entryGlobalIndex: p,
        entryTimestamp: timestamp,
        entryLeader: leaderOpen,
        entryFollower: followerOpen,
        notional: entry.notional,
        leaderNotional: split.leaderNotional,
        followerNotional: split.followerNotional,
        margin: entry.margin,
        entryFee: entry.entryFee,
        entrySlippage: entry.entrySlippage,
        funding: 0,
      });
      result.openedPairCount = (result.openedPairCount ?? 0) + 1;
      cash -= entry.entryFee + entry.entrySlippage;
    }
    pendingForNext = [];
    pendingExecutionCosts = 0;

    // B. funding、止盈止损和超时；position 中保存的 runtime 永远不随每日换榜改变。
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const position = at(open, i);
      // 5m 时间轴上 funding 仍只在 UTC 整点结算一次，不能十二根 bar 重复计提。
      if (timestamp % HOUR_MS === 0) {
        const leaderRate = fundingBySymbol.get(position.pair.pair.leader)?.get(timestamp);
        const followerRate = fundingBySymbol.get(position.pair.pair.follower)?.get(timestamp);
        fundingSamples += 2;
        if (leaderRate === undefined) missingFundingSamples += 1;
        if (followerRate === undefined) missingFundingSamples += 1;
        position.funding += -(position.leaderNotional * position.pair.leaderDirection * (leaderRate ?? 0) + position.followerNotional * position.pair.followerDirection * (followerRate ?? 0));
      }
      const leader = markPrice(position.pair.pair.leader, timestamp);
      const follower = markPrice(position.pair.pair.follower, timestamp);
      if (leader === null || follower === null) continue;
      const grossReturn = pairGrossReturn({
        leaderNotional: position.leaderNotional,
        followerNotional: position.followerNotional,
        leaderDirection: position.pair.leaderDirection,
        followerDirection: position.pair.followerDirection,
        leaderEntryPrice: position.entryLeader,
        followerEntryPrice: position.entryFollower,
        leaderPrice: leader,
        followerPrice: follower,
        notional: position.notional,
      });
      const heldBars = heldBarsAtBarClose(position.entryTimestamp, timestamp);
      const decision = evaluatePairExit({
        grossReturn,
        funding: position.funding,
        entryFee: position.entryFee,
        notional: position.notional,
        heldBars,
        takeProfitPct: position.pair.takeProfit,
        stopLossPct: position.pair.stopLoss,
        maxHoldBars: position.pair.maxHold,
      });
      if (!decision.reason) continue;
      const exitFee = takerFee(position.notional);
      const exitSlippage = slippageCost(position.notional);
      const pnl = position.notional * grossReturn + position.funding - exitFee - exitSlippage;
      cash += position.margin + pnl;
      const trade: PortfolioTrade = {
        pairId: position.pair.pair.pairId,
        entryTimestamp: position.entryTimestamp,
        entryIndex: position.entryGlobalIndex,
        exitTimestamp: barCloseBoundaryTimestamp(timestamp),
        exitIndex: p,
        leader: position.pair.pair.leader,
        follower: position.pair.pair.follower,
        side: position.pair.side,
        exitReason: decision.reason,
        entryNotional: position.notional,
        leaderNotional: position.leaderNotional,
        followerNotional: position.followerNotional,
        pnl,
        fees: position.entryFee + exitFee,
        funding: position.funding,
        slippage: position.entrySlippage + exitSlippage,
        returnPct: position.notional > 0 ? pnl / position.notional * 100 : 0,
        heldBars,
        lagBars: position.pair.pair.lagBars,
        selectionId: position.pair.selectionId,
        selectionDecisionTime: position.pair.selection.decisionTime,
        selectionRank: position.pair.selection.rank,
        researchRunId: position.pair.selection.researchRunId,
      };
      trades.push(trade);
      exitReasons[decision.reason] = (exitReasons[decision.reason] ?? 0) + 1;
      const key = position.pair.pair.pairId;
      const aggregate = pairAgg.get(key) ?? { pairId: key, tradeCount: 0, pnl: 0, fees: 0, funding: 0, returnPct: 0 };
      aggregate.tradeCount += 1;
      aggregate.pnl += pnl;
      aggregate.fees += position.entryFee + exitFee;
      aggregate.funding += position.funding;
      aggregate.returnPct += position.notional > 0 ? pnl / position.notional * 100 : 0;
      pairAgg.set(key, aggregate);
      const profile = trendsAt(position.pair.pair.follower, timestamp) ?? { regime: 'unknown' as const, score: 0, direction: 'unknown' as const };
      const trend = trendAgg.get(profile.regime) ?? { regime: profile.regime, tradeCount: 0, pnl: 0, returnPct: 0 };
      trend.tradeCount += 1;
      trend.pnl += pnl;
      trend.returnPct += position.notional > 0 ? pnl / position.notional * 100 : 0;
      trendAgg.set(profile.regime, trend);
      open.splice(i, 1);
    }

    // C. 仅 active selection 的候选可以产生新订单，信号仍在下一根 bar 开盘成交。
    const hasExactNextBar = p < globalTimestamps.length - 1
      && at(globalTimestamps, p + 1) === timestamp + BAR_MS;
    if (hasExactNextBar && active?.status === 'ready') {
      const equityNow = currentEquity(timestamp);
      const net = exposure();
      const globalIndex = context.timestampIndex.get(timestamp);
      if (globalIndex !== undefined) {
        let grossNotional = open.reduce((sum, position) => sum + position.notional, 0);
        const openKeys = new Set(open.map((position) => pairKey(position.pair.pair)));
        const pendingKeys = new Set(pendingForNext.map((entry) => pairKey(entry.pair.pair)));
        const ranked: Array<{ runtime: PairRuntime; trendAdj: number }> = [];
        for (const selected of active.pairs) {
          const runtime = runtimeBySelection.get(selected.selectionId);
          if (!runtime) continue;
          const key = pairKey(runtime.pair);
          if (openKeys.has(key) || pendingKeys.has(key)) {
            result.skippedResponseCompleted = (result.skippedResponseCompleted ?? 0) + 1;
            continue;
          }
          const localIndex = runtime.signalFeatures.localIndexByGlobal[globalIndex] ?? -1;
          if (localIndex < 0) continue;
          result.signalEvaluatedCount = (result.signalEvaluatedCount ?? 0) + 1;
          const signal = evaluateShockSignal({
            leaderReturns: runtime.signalFeatures.leaderReturns,
            index: localIndex,
            signalZ: config.signalZ,
            relationSign: runtime.pair.relationSign,
            precomputedVolatility: runtime.signalFeatures.signalVolatility[localIndex],
          });
          if (!signal.triggered) {
            result.skippedNoShock = (result.skippedNoShock ?? 0) + 1;
            continue;
          }
          result.signalTriggeredCount = (result.signalTriggeredCount ?? 0) + 1;
          const trendAdj = pairTrendAdjustmentFor(context, runtime.signalFeatures, runtime.pair.relationSign, globalIndex);
          const follower = trendsAt(runtime.pair.follower, timestamp);
          if (config.trendFilter !== 'off' && (!follower || !trendFilterAllows({ profile: follower, mode: config.trendFilter }))) {
            skipReasons.trend_filter = (skipReasons.trend_filter ?? 0) + 1;
            continue;
          }
          const expectedReturnPct = config.signalZ * runtime.sigmaSpread * Math.sqrt(runtime.maxHold);
          const costPct = 4 * config.feeRate + 2 * (config.slippageBps / 10_000);
          if (expectedReturnPct < config.costFloorMultiple * costPct) {
            skipReasons.cost_floor = (skipReasons.cost_floor ?? 0) + 1;
            result.skippedCostFloor = (result.skippedCostFloor ?? 0) + 1;
            continue;
          }
          ranked.push({ runtime, trendAdj });
        }
        ranked.sort((a, b) => a.runtime.selection.rank - b.runtime.selection.rank
          || b.trendAdj - a.trendAdj
          || pairKey(a.runtime.pair).localeCompare(pairKey(b.runtime.pair)));
        for (const item of ranked) {
          const runtime = item.runtime;
          if (open.length + pendingForNext.length >= config.maxPositions) {
            skipReasons.max_positions = (skipReasons.max_positions ?? 0) + 1;
            result.skippedPositionLimit = (result.skippedPositionLimit ?? 0) + 1;
            continue;
          }
          const notional = equityNow * config.positionPct;
          if (!(notional > 0)) continue;
          const margin = notional / Math.max(1e-9, config.leverage);
          const entryFee = takerFee(notional);
          const entrySlippage = slippageCost(notional);
          if (cash - pendingExecutionCosts - margin - entryFee - entrySlippage < 0) {
            skipReasons.insufficient_cash = (skipReasons.insufficient_cash ?? 0) + 1;
            result.skippedInsufficientMargin = (result.skippedInsufficientMargin ?? 0) + 1;
            continue;
          }
          if ((grossNotional + notional) / equityNow > config.grossNotionalPct) {
            skipReasons.gross_notional = (skipReasons.gross_notional ?? 0) + 1;
            continue;
          }
          const split = splitPairNotional(notional, runtime.beta);
          if (runtime.leaderSymbolIndex < 0 || runtime.followerSymbolIndex < 0
            || Math.abs(net[runtime.leaderSymbolIndex]! + split.leaderNotional * runtime.leaderDirection) > config.maxSymbolExposurePct * equityNow
            || Math.abs(net[runtime.followerSymbolIndex]! + split.followerNotional * runtime.followerDirection) > config.maxSymbolExposurePct * equityNow) {
            skipReasons.symbol_exposure = (skipReasons.symbol_exposure ?? 0) + 1;
            result.skippedSymbolExposure = (result.skippedSymbolExposure ?? 0) + 1;
            continue;
          }
          const leaderIndex = runtime.leaderSymbolIndex;
          const followerIndex = runtime.followerSymbolIndex;
          if (leaderIndex < 0 || followerIndex < 0) {
            skipReasons.missing_price = (skipReasons.missing_price ?? 0) + 1;
            continue;
          }
          pendingForNext.push({ pair: runtime, notional, entryGlobalIndex: p + 1, entryTimestamp: at(globalTimestamps, p + 1), margin, entryFee, entrySlippage });
          cash -= margin;
          pendingExecutionCosts += entryFee + entrySlippage;
          grossNotional += notional;
          net[leaderIndex] = (net[leaderIndex] ?? 0) + split.leaderNotional * runtime.leaderDirection;
          net[followerIndex] = (net[followerIndex] ?? 0) + split.followerNotional * runtime.followerDirection;
        }
      }
    } else if (p < globalTimestamps.length - 1 && !hasExactNextBar) {
      skipReasons.time_gap = (skipReasons.time_gap ?? 0) + 1;
    }

    const unrealized = currentEquity(timestamp) - cash - open.reduce((sum, position) => sum + position.margin, 0) - pendingForNext.reduce((sum, entry) => sum + entry.margin, 0) + pendingExecutionCosts;
    equity.push({ timestamp, equity: currentEquity(timestamp), cash, unrealizedPnl: unrealized, grossNotional: open.reduce((sum, position) => sum + position.notional, 0), openPositions: open.length + pendingForNext.length });
    input.progress?.((p + 1) / globalTimestamps.length);
  }

  // 数据结束按现有组合口径平仓；selection 归因仍保留入场 selection。
  const lastTimestamp = at(globalTimestamps, globalTimestamps.length - 1);
  const lastIndex = globalTimestamps.length - 1;
  for (let i = open.length - 1; i >= 0; i -= 1) {
    const position = at(open, i);
    const leader = markPrice(position.pair.pair.leader, lastTimestamp);
    const follower = markPrice(position.pair.pair.follower, lastTimestamp);
    if (leader === null || follower === null) continue;
    const grossReturn = pairGrossReturn({ leaderNotional: position.leaderNotional, followerNotional: position.followerNotional, leaderDirection: position.pair.leaderDirection, followerDirection: position.pair.followerDirection, leaderEntryPrice: position.entryLeader, followerEntryPrice: position.entryFollower, leaderPrice: leader, followerPrice: follower, notional: position.notional });
    const exitFee = takerFee(position.notional);
    const exitSlippage = slippageCost(position.notional);
    const pnl = position.notional * grossReturn + position.funding - exitFee - exitSlippage;
    const heldBars = heldBarsAtBarClose(position.entryTimestamp, lastTimestamp);
    cash += position.margin + pnl;
    trades.push({
      pairId: position.pair.pair.pairId, entryTimestamp: position.entryTimestamp, entryIndex: position.entryGlobalIndex,
      exitTimestamp: barCloseBoundaryTimestamp(lastTimestamp), exitIndex: lastIndex, leader: position.pair.pair.leader, follower: position.pair.pair.follower,
      side: position.pair.side, exitReason: 'end_of_data', entryNotional: position.notional, leaderNotional: position.leaderNotional,
      followerNotional: position.followerNotional, pnl, fees: position.entryFee + exitFee, funding: position.funding,
      slippage: position.entrySlippage + exitSlippage, returnPct: position.notional > 0 ? pnl / position.notional * 100 : 0,
      heldBars, lagBars: position.pair.pair.lagBars, selectionId: position.pair.selectionId,
      selectionDecisionTime: position.pair.selection.decisionTime, selectionRank: position.pair.selection.rank,
      researchRunId: position.pair.selection.researchRunId,
    });
    exitReasons.end_of_data = (exitReasons.end_of_data ?? 0) + 1;
    const key = position.pair.pair.pairId;
    const aggregate = pairAgg.get(key) ?? { pairId: key, tradeCount: 0, pnl: 0, fees: 0, funding: 0, returnPct: 0 };
    aggregate.tradeCount += 1; aggregate.pnl += pnl; aggregate.fees += position.entryFee + exitFee; aggregate.funding += position.funding; aggregate.returnPct += position.notional > 0 ? pnl / position.notional * 100 : 0;
    pairAgg.set(key, aggregate);
    open.splice(i, 1);
  }
  if (equity.length) equity[equity.length - 1] = { ...at(equity, equity.length - 1), equity: cash, cash, unrealizedPnl: 0, grossNotional: 0, openPositions: 0 };

  const metrics = computePortfolioMetrics({ equity, trades, initialCapital: config.initialCapital, finalCapital: equity.at(-1)?.equity ?? config.initialCapital });
  result.metrics = metrics;
  result.equity = equity;
  result.trades = trades.sort((a, b) => a.entryTimestamp - b.entryTimestamp || a.exitTimestamp - b.exitTimestamp);
  result.closedTradeCount = result.trades.length;
  result.exitReasons = exitReasons;
  result.pairContributions = [...pairAgg.values()].sort((a, b) => b.pnl - a.pnl);
  result.trendContributions = [...trendAgg.values()].sort((a, b) => b.pnl - a.pnl);
  result.fundingMissingRate = fundingSamples ? missingFundingSamples / fundingSamples : null;
  if (result.fundingMissingRate && result.fundingMissingRate > 0) result.warnings.push(`funding 数据缺失率 ${(result.fundingMissingRate * 100).toFixed(2)}%，缺失小时按 0 计入`);
  if (trades.length < 10) result.warnings.push(`交易数过少（${trades.length}），样本外结论不可靠`);
  if (metrics.costShareOfGrossPnl !== null && metrics.costShareOfGrossPnl > 0.5) result.warnings.push('成本占毛利比例过高，扣除成本后策略可能无利可图');
  return result;
}

export type DynamicPortfolioResult = WalkForwardBacktestResult;
