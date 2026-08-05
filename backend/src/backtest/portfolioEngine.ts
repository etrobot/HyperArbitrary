/**
 * 多配对组合回测（Phase 5）：共享现金账户、跨配对排序、单标的净额化风控。
 *
 * 与单配对回测的关键差异：
 * - 多个配对共享同一 cash / equity，受并发持仓数、总名义与单标的净额化约束。
 * - 每个 bar 先平仓、再按「研究分 + 趋势调整」排序候选并开仓，下一根 bar 开盘成交。
 * - 止盈止损按配对残差价差波动率标定（§9.5）。
 * - 支持 `window` 限定回测时间轴，供寻优做样本内外切分。
 */
import {
  BARS_PER_YEAR,
  DEFAULT_PORTFOLIO_GROSS_NOTIONAL_PCT,
  DEFAULT_PORTFOLIO_SYMBOL_EXPOSURE_PCT,
  DEFAULT_SL_SIGMA_MULT,
  DEFAULT_TP_SIGMA_MULT,
  HOUR_MS,
} from '../../../shared/constants.js';
import { TrendCache } from '../features/trendCache.js';
import { trendFilterAllows } from '../features/trend.js';
import type {
  CandleBar,
  FundingBar,
  PairResearchResult,
  PairContribution,
  PortfolioBacktestConfig,
  PortfolioBacktestResult,
  PortfolioEquityPoint,
  PortfolioMetrics,
  PortfolioTrade,
  TrendContribution,
  TrendProfile,
} from '../../../shared/types.js';
import { computePortfolioMetrics } from './metrics.js';
import {
  evaluatePairExit,
  evaluateShockSignal,
  pairBeta,
  pairGrossReturn,
  resolveMaxHoldBars,
  sidesForRelation,
  splitPairNotional,
} from './signals/leadLag.js';

export interface BacktestSeries {
  symbol: string;
  bars: CandleBar[];
  funding?: FundingBar[];
}

export interface PortfolioWindow {
  start: number;
  end: number;
}

export interface PortfolioFoldWindow extends PortfolioWindow {
  foldIndex: number;
}

export const DEFAULT_PORTFOLIO_CONFIG: PortfolioBacktestConfig = {
  initialCapital: 100_000,
  feeRate: 0.00045,
  leverage: 1,
  maxPositions: 5,
  positionPct: 0.2,
  maxSymbolExposurePct: DEFAULT_PORTFOLIO_SYMBOL_EXPOSURE_PCT,
  grossNotionalPct: DEFAULT_PORTFOLIO_GROSS_NOTIONAL_PCT,
  signalZ: 2,
  maxHoldBars: null,
  takeProfitSigmaMult: DEFAULT_TP_SIGMA_MULT,
  stopLossSigmaMult: DEFAULT_SL_SIGMA_MULT,
  minLagEdge: 0.03,
  costFloorMultiple: 3,
  features: [],
  trendFilter: 'off',
  slippageBps: 0,
  seed: 1,
};

function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`组合回测序列缺少下标 ${index}`);
  return value;
}
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface PairRuntime {
  pair: PairResearchResult;
  /** 配对共同时间线（两腿都有 bar） */
  localTs: number[];
  leaderReturns: number[];
  followerReturns: number[];
  localIndexByGlobal: Map<number, number>;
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
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
  side: 'long_follower' | 'short_follower';
  margin: number;
  entryFee: number;
  entrySlippage: number;
  funding: number;
  lagBars: number;
}

interface PendingEntry {
  pair: PairRuntime;
  notional: number;
  entryGlobalIndex: number;
  entryTimestamp: number;
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
  side: 'long_follower' | 'short_follower';
  margin: number;
  entryFee: number;
  entrySlippage: number;
}

export function runPortfolioBacktest(input: {
  pairs: PairResearchResult[];
  series: BacktestSeries[];
  config?: Partial<PortfolioBacktestConfig>;
  window?: PortfolioWindow;
  foldWindows?: PortfolioFoldWindow[];
  datasetVersion?: string | null;
  dataCutoff?: number | null;
}): PortfolioBacktestResult {
  const config = { ...DEFAULT_PORTFOLIO_CONFIG, ...input.config };
  const seriesBySymbol = new Map(input.series.map((s) => [s.symbol, s]));
  const barsBySymbol = new Map<string, Map<number, CandleBar>>();
  const fundingBySymbol = new Map<string, Map<number, number>>();
  const allTimestamps = new Set<number>();
  for (const series of input.series) {
    const sorted = [...series.bars].sort((a, b) => a.timestamp - b.timestamp);
    const map = new Map<number, CandleBar>();
    for (const bar of sorted) map.set(bar.timestamp, bar);
    barsBySymbol.set(series.symbol, map);
    for (const bar of sorted) allTimestamps.add(bar.timestamp);
    const fundingMap = new Map<number, number>();
    for (const row of series.funding ?? []) fundingMap.set(row.timestamp, row.fundingRate);
    fundingBySymbol.set(series.symbol, fundingMap);
  }
  let globalTimestamps = [...allTimestamps].sort((a, b) => a - b);
  const window = input.window;
  if (window) {
    globalTimestamps = globalTimestamps.filter((t) => t >= window.start && t < window.end);
  }

  // 只保留字段齐备（含 lag/sign/score）的配对
  const validPairs = input.pairs.filter((p) => Number.isInteger(p.lagBars) && p.lagBars > 0 && (p.relationSign === 1 || p.relationSign === -1));
  const runtimes: PairRuntime[] = validPairs.flatMap((pair) => {
    const leaderMap = barsBySymbol.get(pair.leader);
    const followerMap = barsBySymbol.get(pair.follower);
    if (!leaderMap || !followerMap) return [];
    const localTs = globalTimestamps.filter((t) => leaderMap.has(t) && followerMap.has(t));
    if (localTs.length < 30) return [];
    const leaderReturns: number[] = [];
    const followerReturns: number[] = [];
    for (let i = 1; i < localTs.length; i += 1) {
      const pl = leaderMap.get(at(localTs, i - 1))!.close;
      const cl = leaderMap.get(at(localTs, i))!.close;
      const pf = followerMap.get(at(localTs, i - 1))!.close;
      const cf = followerMap.get(at(localTs, i))!.close;
      leaderReturns.push(pl > 0 && cl > 0 ? Math.log(cl / pl) : 0);
      followerReturns.push(pf > 0 && cf > 0 ? Math.log(cf / pf) : 0);
    }
    const beta = pairBeta(followerReturns, leaderReturns);
    const maxHold = resolveMaxHoldBars(pair.lagBars, config.maxHoldBars);
    const spread = followerReturns.map((f, i) => f - beta * at(leaderReturns, i));
    const sigmaSpread = spread.length ? Math.sqrt(spread.reduce((s, v) => s + v * v, 0) / spread.length) : 0;
    const { side, leaderDirection, followerDirection } = sidesForRelation(pair.relationSign);
    const localIndexByGlobal = new Map<number, number>();
    for (let i = 0; i < localTs.length; i += 1) localIndexByGlobal.set(at(localTs, i), i);
    return [{
      pair,
      localTs,
      leaderReturns,
      followerReturns,
      localIndexByGlobal,
      beta,
      maxHold,
      sigmaSpread,
      takeProfit: config.takeProfitSigmaMult * sigmaSpread * Math.sqrt(maxHold),
      stopLoss: config.stopLossSigmaMult * sigmaSpread * Math.sqrt(maxHold),
      side,
      leaderDirection,
      followerDirection,
    }];
  });
  const trendCache = new TrendCache();
  const trendsAt = (symbol: string, timestamp: number): TrendProfile | null => {
    const series = seriesBySymbol.get(symbol);
    if (!series) return null;
    const bars = [...series.bars].filter((b) => b.timestamp <= timestamp);
    if (bars.length < 24) return null;
    return trendCache.profile(symbol, timestamp, bars, series.funding);
  };

  const trendAdjust = (pair: PairResearchResult, timestamp: number): number | null => {
    const follower = trendsAt(pair.follower, timestamp);
    const leader = trendsAt(pair.leader, timestamp);
    if (!follower || !leader) return 0;
    return 0.7 * follower.score + 0.7 * (follower.direction === (pair.relationSign > 0 ? 'up' : 'down') ? 0.5 : -0.5) + 0.3 * leader.score;
  };

  const open: OpenPosition[] = [];
  const pending: PendingEntry[] = [];
  const trades: PortfolioTrade[] = [];
  const equity: PortfolioEquityPoint[] = [];
  const exitReasons: Record<string, number> = {};
  const skipReasons: Record<string, number> = {};
  const pairAgg = new Map<string, PairContribution>();
  const trendAgg = new Map<string, TrendContribution>();

  let cash = config.initialCapital;
  const takerFee = (notional: number): number => Math.abs(notional) * config.feeRate;
  const slippageCost = (notional: number): number => Math.abs(notional) * (config.slippageBps / 10_000);

  const markPrice = (symbol: string, timestamp: number): number | null => {
    const map = barsBySymbol.get(symbol);
    if (!map) return null;
    const exact = map.get(timestamp);
    if (exact) return exact.close;
    // 退回到 <= timestamp 的最近 bar 收盘价
    let best: CandleBar | null = null;
    for (const [t, bar] of map) if (t <= timestamp && (!best || t > best.timestamp)) best = bar;
    return best?.close ?? null;
  };

  const currentEquity = (timestamp: number): number => {
    let unrealized = 0;
    for (const pos of open) {
      const cl = markPrice(pos.pair.pair.leader, timestamp);
      const cf = markPrice(pos.pair.pair.follower, timestamp);
      if (cl !== null && cf !== null) {
        const gl = pos.leaderNotional * pos.leaderDirection * (cl / pos.entryLeader - 1);
        const gf = pos.followerNotional * pos.followerDirection * (cf / pos.entryFollower - 1);
        unrealized += gl + gf + pos.funding;
      }
    }
    return cash + unrealized;
  };

  const symbolNetExposure = (timestamp: number): Map<string, number> => {
    const net = new Map<string, number>();
    for (const pos of open) {
      net.set(pos.pair.pair.leader, (net.get(pos.pair.pair.leader) ?? 0) + pos.leaderNotional * pos.leaderDirection);
      net.set(pos.pair.pair.follower, (net.get(pos.pair.pair.follower) ?? 0) + pos.followerNotional * pos.followerDirection);
    }
    return net;
  };

  let pendingForNext: PendingEntry[] = [];

  for (let p = 0; p < globalTimestamps.length; p += 1) {
    const timestamp = at(globalTimestamps, p);

    // A. 兑现上一根 bar 决定的开仓：以当前 bar 开盘价成交。
    for (const entry of pendingForNext) {
      const leaderOpen = markPrice(entry.pair.pair.leader, timestamp);
      const followerOpen = markPrice(entry.pair.pair.follower, timestamp);
      if (leaderOpen === null || followerOpen === null) {
        skipReasons.missing_price = (skipReasons.missing_price ?? 0) + 1;
        cash += entry.margin; // 归还占用的保证金
        continue;
      }
      open.push({
        pair: entry.pair,
        entryGlobalIndex: p,
        entryTimestamp: timestamp,
        entryLeader: leaderOpen,
        entryFollower: followerOpen,
        notional: entry.notional,
        leaderNotional: splitPairNotional(entry.notional, entry.pair.beta).leaderNotional,
        followerNotional: splitPairNotional(entry.notional, entry.pair.beta).followerNotional,
        leaderDirection: entry.leaderDirection,
        followerDirection: entry.followerDirection,
        side: entry.side,
        margin: entry.margin,
        entryFee: entry.entryFee,
        entrySlippage: entry.entrySlippage,
        funding: 0,
        lagBars: entry.pair.pair.lagBars,
      });
      cash -= entry.entryFee + entry.entrySlippage;
    }
    pendingForNext = [];

    // B. 结算 funding 并检查平仓（先平仓）。
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const pos = at(open, i);
      if (p < pos.entryGlobalIndex) continue;
      const leaderRate = fundingBySymbol.get(pos.pair.pair.leader)?.get(timestamp) ?? 0;
      const followerRate = fundingBySymbol.get(pos.pair.pair.follower)?.get(timestamp) ?? 0;
      pos.funding += -(pos.leaderNotional * pos.leaderDirection * leaderRate + pos.followerNotional * pos.followerDirection * followerRate);
      const cl = markPrice(pos.pair.pair.leader, timestamp);
      const cf = markPrice(pos.pair.pair.follower, timestamp);
      if (cl === null || cf === null) continue;
      const grossReturn = pairGrossReturn({
        leaderNotional: pos.leaderNotional,
        followerNotional: pos.followerNotional,
        leaderDirection: pos.leaderDirection,
        followerDirection: pos.followerDirection,
        leaderEntryPrice: pos.entryLeader,
        followerEntryPrice: pos.entryFollower,
        leaderPrice: cl,
        followerPrice: cf,
        notional: pos.notional,
      });
      const { reason } = evaluatePairExit({
        grossReturn,
        funding: pos.funding,
        entryFee: pos.entryFee,
        notional: pos.notional,
        heldBars: p - pos.entryGlobalIndex,
        takeProfitPct: pos.pair.takeProfit,
        stopLossPct: pos.pair.stopLoss,
        maxHoldBars: pos.pair.maxHold,
      });
      if (reason) {
        const exitFee = takerFee(pos.notional);
        const exitSlippage = slippageCost(pos.notional);
        const pnl = pos.notional * grossReturn + pos.funding - exitFee - exitSlippage;
        cash += pos.margin + pnl;
        const exitIndex = p;
        const heldBars = p - pos.entryGlobalIndex;
        trades.push({
          pairId: pos.pair.pair.pairId,
          entryTimestamp: pos.entryTimestamp,
          entryIndex: pos.entryGlobalIndex,
          exitTimestamp: timestamp,
          exitIndex,
          leader: pos.pair.pair.leader,
          follower: pos.pair.pair.follower,
          side: pos.side,
          exitReason: reason,
          entryNotional: pos.notional,
          leaderNotional: pos.leaderNotional,
          followerNotional: pos.followerNotional,
          pnl,
          fees: pos.entryFee + exitFee,
          funding: pos.funding,
          slippage: pos.entrySlippage + exitSlippage,
          returnPct: pos.notional > 0 ? pnl / pos.notional * 100 : 0,
          heldBars,
          lagBars: pos.lagBars,
        });
        exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
        const agg = pairAgg.get(pos.pair.pair.pairId) ?? { pairId: pos.pair.pair.pairId, tradeCount: 0, pnl: 0, fees: 0, funding: 0, returnPct: 0 };
        agg.tradeCount += 1; agg.pnl += pnl; agg.fees += pos.entryFee + exitFee; agg.funding += pos.funding;
        agg.returnPct += pos.notional > 0 ? pnl / pos.notional * 100 : 0;
        pairAgg.set(pos.pair.pair.pairId, agg);
        const profile = trendsAt(pos.pair.pair.follower, timestamp) ?? { regime: 'unknown' as const, score: 0, direction: 'unknown' as const };
        const tAgg = trendAgg.get(profile.regime) ?? { regime: profile.regime, tradeCount: 0, pnl: 0, returnPct: 0 };
        tAgg.tradeCount += 1; tAgg.pnl += pnl; tAgg.returnPct += pos.notional > 0 ? pnl / pos.notional * 100 : 0;
        trendAgg.set(profile.regime, tAgg);
        open.splice(i, 1);
      }
    }

    // C. 开仓决策（信号用上一根 bar 数据，下一根 bar 成交）。
    if (p < globalTimestamps.length - 1) {
      const equityNow = currentEquity(timestamp);
      const netExp = symbolNetExposure(timestamp);
      let grossNotionalNow = open.reduce((s, pos) => s + pos.notional, 0);
      // 过滤已持仓或已排队的配对
      const openPairIds = new Set(open.map((pos) => pos.pair.pair.pairId));
      const pendingPairIds = new Set(pendingForNext.map((e) => e.pair.pair.pairId));
      const ranked: Array<{ runtime: PairRuntime; rank: number; trendAdj: number; allowed: boolean }> = [];
      for (const runtime of runtimes) {
        if (openPairIds.has(runtime.pair.pairId) || pendingPairIds.has(runtime.pair.pairId)) continue;
        const localIdx = runtime.localIndexByGlobal.get(timestamp);
        if (localIdx === undefined) continue;
        const signal = evaluateShockSignal({
          leaderReturns: runtime.leaderReturns,
          index: localIdx - 1,
          signalZ: config.signalZ,
          relationSign: runtime.pair.relationSign,
        });
        if (!signal.triggered) continue;
        const trendAdj = trendAdjust(runtime.pair, timestamp) ?? 0;
        const follower = trendsAt(runtime.pair.follower, timestamp);
        const allowed = config.trendFilter === 'off' || (follower !== null && trendFilterAllows({ profile: follower, mode: config.trendFilter }));
        if (!allowed) { skipReasons.trend_filter = (skipReasons.trend_filter ?? 0) + 1; continue; }
        // 成本地板：预期收益 = z * sigma * sqrt(maxHold)
        const expectedReturnPct = config.signalZ * runtime.sigmaSpread * Math.sqrt(runtime.maxHold);
        const costPct = 4 * config.feeRate + 2 * (config.slippageBps / 10_000);
        if (expectedReturnPct < config.costFloorMultiple * costPct) {
          skipReasons.cost_floor = (skipReasons.cost_floor ?? 0) + 1;
          continue;
        }
        ranked.push({ runtime, rank: runtime.pair.score + 40 * clamp(trendAdj, -1, 1), trendAdj, allowed });
      }
      ranked.sort((a, b) => b.rank - a.rank);
      for (const item of ranked) {
        const { runtime } = item;
        if (open.length + pendingForNext.length >= config.maxPositions) { skipReasons.max_positions = (skipReasons.max_positions ?? 0) + 1; continue; }
        const notional = equityNow * config.positionPct;
        if (notional <= 0) continue;
        const margin = notional / Math.max(1e-9, config.leverage);
        if (cash - margin - takerFee(notional) - slippageCost(notional) < 0) { skipReasons.insufficient_cash = (skipReasons.insufficient_cash ?? 0) + 1; continue; }
        if ((grossNotionalNow + notional) / equityNow > config.grossNotionalPct) { skipReasons.gross_notional = (skipReasons.gross_notional ?? 0) + 1; continue; }
        // 单标的净额化风控
        const { leaderNotional, followerNotional } = splitPairNotional(notional, runtime.beta);
        const leaderNetAfter = Math.abs((netExp.get(runtime.pair.leader) ?? 0) + leaderNotional * runtime.leaderDirection);
        const followerNetAfter = Math.abs((netExp.get(runtime.pair.follower) ?? 0) + followerNotional * runtime.followerDirection);
        if (leaderNetAfter > config.maxSymbolExposurePct * equityNow || followerNetAfter > config.maxSymbolExposurePct * equityNow) {
          skipReasons.symbol_exposure = (skipReasons.symbol_exposure ?? 0) + 1;
          continue;
        }
        // 已配对锁定
        pendingForNext.push({
          pair: runtime,
          notional,
          entryGlobalIndex: p + 1,
          entryTimestamp: at(globalTimestamps, p + 1),
          leaderDirection: runtime.leaderDirection,
          followerDirection: runtime.followerDirection,
          side: runtime.side,
          margin,
          entryFee: takerFee(notional),
          entrySlippage: slippageCost(notional),
        });
        cash -= margin; // 占用保证金
        grossNotionalNow += notional;
      }
    }

    // D. 标记权益。
    const equityNow = currentEquity(timestamp);
    const grossNotional = open.reduce((s, pos) => s + pos.notional, 0);
    const unrealized = equityNow - cash;
    equity.push({
      timestamp,
      equity: equityNow,
      cash,
      unrealizedPnl: unrealized,
      grossNotional,
      openPositions: open.length + pendingForNext.length,
    });
  }

  // 数据结束：强制平仓
  if (open.length && globalTimestamps.length) {
    const lastTs = globalTimestamps.at(-1)!;
    const lastIdx = globalTimestamps.length - 1;
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const pos = at(open, i);
      const cl = markPrice(pos.pair.pair.leader, lastTs) ?? pos.entryLeader;
      const cf = markPrice(pos.pair.pair.follower, lastTs) ?? pos.entryFollower;
      const grossReturn = pairGrossReturn({
        leaderNotional: pos.leaderNotional, followerNotional: pos.followerNotional,
        leaderDirection: pos.leaderDirection, followerDirection: pos.followerDirection,
        leaderEntryPrice: pos.entryLeader, followerEntryPrice: pos.entryFollower,
        leaderPrice: cl, followerPrice: cf, notional: pos.notional,
      });
      const exitFee = takerFee(pos.notional); const exitSlippage = slippageCost(pos.notional);
      const pnl = pos.notional * grossReturn + pos.funding - exitFee - exitSlippage;
      cash += pos.margin + pnl;
      trades.push({
        pairId: pos.pair.pair.pairId, entryTimestamp: pos.entryTimestamp, entryIndex: pos.entryGlobalIndex,
        exitTimestamp: lastTs, exitIndex: lastIdx, leader: pos.pair.pair.leader, follower: pos.pair.pair.follower,
        side: pos.side, exitReason: 'end_of_data', entryNotional: pos.notional,
        leaderNotional: pos.leaderNotional, followerNotional: pos.followerNotional,
        pnl, fees: pos.entryFee + exitFee, funding: pos.funding, slippage: pos.entrySlippage + exitSlippage,
        returnPct: pos.notional > 0 ? pnl / pos.notional * 100 : 0, heldBars: lastIdx - pos.entryGlobalIndex, lagBars: pos.lagBars,
      });
      exitReasons.end_of_data = (exitReasons.end_of_data ?? 0) + 1;
      const agg = pairAgg.get(pos.pair.pair.pairId) ?? { pairId: pos.pair.pair.pairId, tradeCount: 0, pnl: 0, fees: 0, funding: 0, returnPct: 0 };
      agg.tradeCount += 1; agg.pnl += pnl; agg.fees += pos.entryFee + exitFee; agg.funding += pos.funding;
      agg.returnPct += pos.notional > 0 ? pnl / pos.notional * 100 : 0; pairAgg.set(pos.pair.pair.pairId, agg);
      open.splice(i, 1);
    }
    const finalEquity = currentEquity(lastTs);
    equity[equity.length - 1] = { ...equity.at(-1)!, equity: finalEquity, cash, unrealizedPnl: finalEquity - cash, grossNotional: 0, openPositions: 0 };
  }

  const finalCapital = equity.length ? equity.at(-1)!.equity : config.initialCapital;
  const metrics = computePortfolioMetrics({ equity, trades, initialCapital: config.initialCapital, finalCapital });

  const foldResults = (input.foldWindows ?? []).map((w) => {
    const slice = equity.filter((e) => e.timestamp >= w.start && e.timestamp < w.end);
    const sliceTrades = trades.filter((t) => t.entryTimestamp >= w.start && t.entryTimestamp < w.end);
    const startCapital = slice.length ? slice[0]!.equity : config.initialCapital;
    const endCapital = slice.length ? slice.at(-1)!.equity : startCapital;
    const m = computePortfolioMetrics({ equity: slice, trades: sliceTrades, initialCapital: startCapital, finalCapital: endCapital });
    return { foldIndex: w.foldIndex, windowStart: w.start, windowEnd: w.end, metrics: m, tradeCount: sliceTrades.length, totalReturnPct: m.totalReturnPct };
  });

  const warnings: string[] = [];
  if (trades.length < 10) warnings.push(`交易数过少（${trades.length}），样本外结论不可靠`);
  if (metrics.costShareOfGrossPnl !== null && metrics.costShareOfGrossPnl > 0.5) warnings.push('成本占毛利比例过高，扣除成本后策略可能无利可图');
  if (runTimesConstrained(trades, config)) warnings.push('持有期与 lag 不匹配，超时窗口主导平仓');

  return {
    config,
    metrics,
    equity,
    trades,
    foldResults,
    skipReasons,
    exitReasons,
    pairContributions: [...pairAgg.values()].sort((a, b) => b.pnl - a.pnl),
    trendContributions: [...trendAgg.values()].sort((a, b) => b.pnl - a.pnl),
    warnings,
    datasetVersion: input.datasetVersion ?? null,
    dataCutoff: input.dataCutoff ?? null,
  };
}

function runTimesConstrained(trades: PortfolioTrade[], config: PortfolioBacktestConfig): boolean {
  if (!trades.length) return false;
  const timeoutCount = trades.filter((t) => t.exitReason === 'timeout').length;
  return timeoutCount / trades.length > 0.6;
}

export { HOUR_MS as PORTFOLIO_HOUR_MS, BARS_PER_YEAR as PORTFOLIO_BARS_PER_YEAR };
