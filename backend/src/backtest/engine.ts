import { BARS_PER_YEAR, DEFAULT_TAKER_FEE_RATE, HOUR_MS } from '../../../shared/constants.js';
import type {
  BacktestConfig,
  BacktestResult,
  BacktestTrade,
  CandleBar,
  FundingBar,
  PairResearchResult,
} from '../../../shared/types.js';
import { takerFee } from './costs.js';
import {
  evaluatePairExit,
  evaluateShockSignal,
  pairBeta,
  pairGrossReturn,
  resolveMaxHoldBars,
  splitPairNotional,
} from './signals/leadLag.js';

export interface BacktestSeries {
  symbol: string;
  bars: CandleBar[];
  funding?: FundingBar[];
}

export const DEFAULT_BACKTEST_CONFIG: BacktestConfig = {
  initialCapital: 100_000,
  feeRate: DEFAULT_TAKER_FEE_RATE,
  maxPositions: 5,
  positionPct: 0.2,
  signalZ: 2,
  maxHoldBars: null,
  takeProfitPct: 0.03,
  stopLossPct: 0.02,
};

function average(values: number[]): number { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0; }
function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const m = average(values);
  return Math.sqrt(average(values.map((value) => (value - m) ** 2)));
}
function at<T>(values: T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`回测序列缺少下标 ${index}`);
  return value;
}

function indexBars(series: BacktestSeries): Map<number, CandleBar> {
  return new Map([...series.bars].sort((a, b) => a.timestamp - b.timestamp).map((bar) => [bar.timestamp, bar]));
}

function fundingMap(series: BacktestSeries): Map<number, number> {
  return new Map((series.funding ?? []).map((row) => [row.timestamp, row.fundingRate]));
}

interface OpenPosition {
  entryIndex: number;
  entryTimestamp: number;
  entryLeader: number;
  entryFollower: number;
  notional: number;
  leaderNotional: number;
  followerNotional: number;
  side: 'long_follower' | 'short_follower';
  leaderDirection: 1 | -1;
  followerDirection: 1 | -1;
  entryFee: number;
  funding: number;
}

/**
 * 双腿、下一根 bar 成交的回测器。信号只读到 signalIndex 及以前的数据，
 * 因而不会把当前 bar 的收盘价用于当前 bar 的成交。
 */
export function runBacktest(input: {
  pair: PairResearchResult;
  leader: BacktestSeries;
  follower: BacktestSeries;
  config?: Partial<BacktestConfig>;
}): BacktestResult {
  const config = { ...DEFAULT_BACKTEST_CONFIG, ...input.config };
  const leaderBars = indexBars(input.leader); const followerBars = indexBars(input.follower);
  const leaderFunding = fundingMap(input.leader); const followerFunding = fundingMap(input.follower);
  const timestamps = [...leaderBars.keys()].filter((timestamp) => followerBars.has(timestamp)).sort((a, b) => a - b);
  const leaderReturns: number[] = []; const followerReturns: number[] = [];
  for (let i = 1; i < timestamps.length; i += 1) {
    const previousTimestamp = at(timestamps, i - 1); const currentTimestamp = at(timestamps, i);
    const previousLeader = leaderBars.get(previousTimestamp)!.close;
    const previousFollower = followerBars.get(previousTimestamp)!.close;
    leaderReturns.push(Math.log(leaderBars.get(currentTimestamp)!.close / previousLeader));
    followerReturns.push(Math.log(followerBars.get(currentTimestamp)!.close / previousFollower));
  }
  const beta = pairBeta(followerReturns, leaderReturns);
  const maxHold = resolveMaxHoldBars(input.pair.lagBars, config.maxHoldBars);
  const trades: BacktestTrade[] = [];
  const equity: Array<{ timestamp: number; equity: number }> = [];
  let capital = config.initialCapital;
  let open: OpenPosition | null = null;
  let positionsOpened = 0;
  let peak = capital;
  let maxDrawdown = 0;

  const closePosition = (position: OpenPosition, index: number, reason: BacktestTrade['exitReason'], exitLeader: number, exitFollower: number): void => {
    const leaderReturn = exitLeader / position.entryLeader - 1;
    const followerReturn = exitFollower / position.entryFollower - 1;
    const gross = position.leaderNotional * position.leaderDirection * leaderReturn + position.followerNotional * position.followerDirection * followerReturn;
    const exitFee = takerFee(position.notional, config.feeRate);
    // entryFee was already deducted from cash at entry; deduct it only in the
    // reported trade breakdown, not a second time from account capital.
    const pnl = gross + position.funding - exitFee;
    capital += pnl;
    trades.push({
      pairId: input.pair.pairId,
      entryTimestamp: position.entryTimestamp,
      exitTimestamp: at(timestamps, index),
      leader: input.pair.leader,
      follower: input.pair.follower,
      side: position.side,
      exitReason: reason,
      pnl,
      fees: position.entryFee + exitFee,
      funding: position.funding,
      returnPct: position.notional > 0 ? pnl / position.notional * 100 : 0,
    });
  };

  for (let index = 0; index < timestamps.length; index += 1) {
    const timestamp = at(timestamps, index);
    if (open && index >= open.entryIndex) {
      const currentLeader = leaderBars.get(timestamp)!.close;
      const currentFollower = followerBars.get(timestamp)!.close;
      if (timestamp % HOUR_MS === 0) {
        const leaderRate = leaderFunding.get(timestamp) ?? 0;
        const followerRate = followerFunding.get(timestamp) ?? 0;
        open.funding += -(open.leaderNotional * open.leaderDirection * leaderRate + open.followerNotional * open.followerDirection * followerRate);
      }
      const grossReturn = pairGrossReturn({
        leaderNotional: open.leaderNotional,
        followerNotional: open.followerNotional,
        leaderDirection: open.leaderDirection,
        followerDirection: open.followerDirection,
        leaderEntryPrice: open.entryLeader,
        followerEntryPrice: open.entryFollower,
        leaderPrice: currentLeader,
        followerPrice: currentFollower,
        notional: open.notional,
      });
      const { reason } = evaluatePairExit({
        grossReturn,
        funding: open.funding,
        entryFee: open.entryFee,
        notional: open.notional,
        heldBars: index - open.entryIndex,
        takeProfitPct: config.takeProfitPct,
        stopLossPct: config.stopLossPct,
        maxHoldBars: maxHold,
      });
      if (reason) {
        closePosition(open, index, reason, currentLeader, currentFollower);
        open = null;
      }
    }

    // This bar's signal can only be filled at the next bar's open.
    if (!open && index < timestamps.length - 1 && positionsOpened < config.maxPositions) {
      const signal = evaluateShockSignal({
        leaderReturns,
        index: index - 1,
        signalZ: config.signalZ,
        relationSign: input.pair.relationSign,
      });
      if (signal.triggered) {
        const entryIndex = index + 1;
        const entryTimestamp = at(timestamps, entryIndex);
        const notional = capital * config.positionPct;
        const { leaderNotional, followerNotional } = splitPairNotional(notional, beta);
        open = {
          entryIndex,
          entryTimestamp,
          entryLeader: leaderBars.get(entryTimestamp)!.open,
          entryFollower: followerBars.get(entryTimestamp)!.open,
          notional,
          leaderNotional,
          followerNotional,
          side: signal.side,
          leaderDirection: signal.leaderDirection,
          followerDirection: signal.followerDirection,
          entryFee: takerFee(notional, config.feeRate),
          funding: 0,
        };
        capital -= open.entryFee;
        positionsOpened += 1;
      }
    }
    const marked = open && index >= open.entryIndex
      ? capital + open.leaderNotional * open.leaderDirection * (leaderBars.get(timestamp)!.close / open.entryLeader - 1) + open.followerNotional * open.followerDirection * (followerBars.get(timestamp)!.close / open.entryFollower - 1) + open.funding
      : capital;
    equity.push({ timestamp, equity: marked });
    peak = Math.max(peak, marked);
    maxDrawdown = Math.max(maxDrawdown, peak > 0 ? (peak - marked) / peak : 0);
  }
  if (open && timestamps.length) {
    closePosition(open, timestamps.length - 1, 'end_of_data', leaderBars.get(timestamps.at(-1)!)!.close, followerBars.get(timestamps.at(-1)!)!.close);
    equity[equity.length - 1] = { timestamp: timestamps.at(-1)!, equity: capital };
  }

  const returns = equity.slice(1).map((point, index) => at(equity, index).equity > 0 ? point.equity / at(equity, index).equity - 1 : 0);
  const meanReturn = average(returns); const deviation = standardDeviation(returns);
  const wins = trades.filter((trade) => trade.pnl > 0); const losses = trades.filter((trade) => trade.pnl < 0);
  const grossProfit = wins.reduce((sum, trade) => sum + trade.pnl, 0); const grossLoss = -losses.reduce((sum, trade) => sum + trade.pnl, 0);
  const elapsedYears = timestamps.length / BARS_PER_YEAR;
  return {
    config,
    metrics: {
      initialCapital: config.initialCapital,
      finalCapital: capital,
      totalReturnPct: (capital / config.initialCapital - 1) * 100,
      annualizedReturnPct: elapsedYears > 0 ? (Math.pow(Math.max(capital / config.initialCapital, 1e-12), 1 / elapsedYears) - 1) * 100 : 0,
      maxDrawdownPct: maxDrawdown * 100,
      sharpe: deviation > 0 ? meanReturn / deviation * Math.sqrt(BARS_PER_YEAR) : null,
      winRate: trades.length ? wins.length / trades.length : null,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
      tradeCount: trades.length,
    },
    equity,
    trades,
  };
}
