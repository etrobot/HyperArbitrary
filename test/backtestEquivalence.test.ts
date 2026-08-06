import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runBacktest } from '../backend/src/backtest/engine.js';
import { buildBacktestContext, getBacktestPairFeatures } from '../backend/src/backtest/context.js';
import { runPortfolioBacktest } from '../backend/src/backtest/portfolioEngine.js';
import { HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';

test('旧单配对实现与组合状态机在共同语义配置下逐笔交易和权益等价', () => {
  const leaderReturns = Array.from({ length: 400 }, (_, i) => Math.sin(i * 0.61) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const followerReturns = lagPair(leaderReturns, 2);
  const pair = syntheticPair('A', 'B', leaderReturns, followerReturns, 2);
  const series = [
    { symbol: 'A', bars: makeBars('A', leaderReturns), funding: makeFunding('A', 400) },
    { symbol: 'B', bars: makeBars('B', followerReturns), funding: makeFunding('B', 400) },
  ];
  const oldConfig = {
    initialCapital: 100_000,
    feeRate: 0.00045,
    maxPositions: 100,
    positionPct: 0.2,
    signalZ: 1,
    maxHoldBars: 4,
    takeProfitPct: 0.003,
    stopLossPct: 0.003,
  };
  const oldResult = runBacktest({ pair, leader: series[0]!, follower: series[1]!, config: oldConfig });
  const context = buildBacktestContext({ series, dataCutoff: 400 * HOUR });
  const features = getBacktestPairFeatures(context, pair);
  assert.ok(features);
  const sigmaScale = features.sigmaSpread * Math.sqrt(oldConfig.maxHoldBars);
  assert.ok(sigmaScale > 0);
  const newResult = runPortfolioBacktest({
    pairs: [pair],
    series,
    context,
    config: {
      initialCapital: oldConfig.initialCapital,
      feeRate: oldConfig.feeRate,
      maxPositions: 1,
      positionPct: oldConfig.positionPct,
      maxSymbolExposurePct: 1,
      grossNotionalPct: 2,
      signalZ: oldConfig.signalZ,
      maxHoldBars: oldConfig.maxHoldBars,
      takeProfitSigmaMult: oldConfig.takeProfitPct / sigmaScale,
      stopLossSigmaMult: oldConfig.stopLossPct / sigmaScale,
      leverage: 1,
      costFloorMultiple: 0,
      trendFilter: 'off',
      slippageBps: 0,
      features: [],
      seed: 1,
    },
  });

  assert.equal(newResult.trades.length, oldResult.trades.length);
  assert.deepEqual(newResult.trades.map((trade) => ({
    pairId: trade.pairId,
    entryTimestamp: trade.entryTimestamp,
    exitTimestamp: trade.exitTimestamp,
    leader: trade.leader,
    follower: trade.follower,
    side: trade.side,
    exitReason: trade.exitReason,
  })), oldResult.trades.map((trade) => ({
    pairId: trade.pairId,
    entryTimestamp: trade.entryTimestamp,
    exitTimestamp: trade.exitTimestamp,
    leader: trade.leader,
    follower: trade.follower,
    side: trade.side,
    exitReason: trade.exitReason,
  })));
  for (const [index, oldTrade] of oldResult.trades.entries()) {
    const newTrade = newResult.trades[index]!;
    for (const key of ['pnl', 'fees', 'funding', 'returnPct'] as const) {
      assert.ok(Math.abs(newTrade[key] - oldTrade[key]) <= 1e-8, `trade ${index} ${key} differs`);
    }
  }
  assert.equal(newResult.equity.length, oldResult.equity.length);
  for (const [index, oldPoint] of oldResult.equity.entries()) {
    const newPoint = newResult.equity[index]!;
    assert.equal(newPoint.timestamp, oldPoint.timestamp);
    assert.ok(Math.abs(newPoint.equity - oldPoint.equity) <= 1e-8, `equity ${index} differs: old=${oldPoint.equity} new=${newPoint.equity}`);
  }
});
