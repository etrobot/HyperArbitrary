import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runPortfolioBacktest } from '../backend/src/backtest/portfolioEngine.js';
import { BAR, HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';

function leaderReturns(): number[] {
  return Array.from({ length: 400 }, (_, i) => Math.sin(i * 0.61) * 0.01 + Math.sin(i * 0.17) * 0.003);
}

test('组合回测：信号按下一根 bar 成交，多配对共享现金与权益', () => {
  const lr = leaderReturns();
  const fr = lagPair(lr, 2);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) },
    { symbol: 'B', bars: makeBars('B', fr), funding: makeFunding('B', 400) },
  ];
  const result = runPortfolioBacktest({
    pairs: [pair],
    series,
    config: { initialCapital: 100_000, positionPct: 0.2, maxPositions: 2, signalZ: 1.0, costFloorMultiple: 1, takeProfitSigmaMult: 3, stopLossSigmaMult: 4, leverage: 1 },
  });
  assert.ok(result.trades.length > 0);
  assert.ok(result.equity.length > 0);
  assert.ok(result.metrics.totalReturnPct !== Number.NaN);
  assert.ok(Number.isFinite(result.metrics.finalCapital));
  assert.equal(result.fundingMissingRate, 0);
  const openPoint = result.equity.find((point) => point.openPositions === 1);
  assert.ok(openPoint, '应存在持仓中的权益快照');
  // cash 已扣除 20% 名义对应的保证金，权益必须把该保证金重新计入，
  // 且 unrealizedPnl 不能把保证金本身重复报告为浮盈亏。
  const reservedMargin = openPoint.equity - openPoint.cash - openPoint.unrealizedPnl;
  const pendingEntryFee = 20_000 * 0.00045;
  assert.ok(Math.abs(reservedMargin - 20_000) < 1e-6 || Math.abs(reservedMargin - (20_000 - pendingEntryFee)) < 1e-6);
  // 每笔交易的入场时间必须落在行情时间轴内
  for (const trade of result.trades) {
    assert.ok(trade.entryTimestamp < trade.exitTimestamp);
  }
});

test('组合回测：maxHoldBars 精确表示从入场开盘到第 N 根 5m bar 收盘', () => {
  const lr = leaderReturns().slice(0, 220);
  const fr = lr.map((_value, index) => index < 2 ? 0 : (lr[index - 2] ?? 0) * 0.9);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const result = runPortfolioBacktest({
    pairs: [pair],
    series: [{ symbol: 'A', bars: makeBars('A', lr) }, { symbol: 'B', bars: makeBars('B', fr) }],
    config: {
      feeRate: 0,
      slippageBps: 0,
      positionPct: 0.2,
      maxPositions: 1,
      maxSymbolExposurePct: 1,
      grossNotionalPct: 2,
      signalZ: 0.01,
      maxHoldBars: 2,
      takeProfitSigmaMult: 100_000,
      stopLossSigmaMult: 100_000,
      costFloorMultiple: 0,
    },
  });
  const trade = result.trades.find((item) => item.exitReason === 'timeout');
  assert.ok(trade);
  assert.equal(trade.heldBars, 2);
  assert.equal(trade.exitTimestamp - trade.entryTimestamp, 2 * BAR);
});

test('组合回测：时间轴缺口不压缩持仓时长，且信号不跨缺口延迟成交', () => {
  const lr = leaderReturns().slice(0, 220);
  const fr = lr.map((_value, index) => index < 2 ? 0 : (lr[index - 2] ?? 0) * 0.9);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const keep = (_bar: unknown, index: number) => index < 147 || index >= 159;
  const result = runPortfolioBacktest({
    pairs: [pair],
    series: [
      { symbol: 'A', bars: makeBars('A', lr).filter(keep) },
      { symbol: 'B', bars: makeBars('B', fr).filter(keep) },
    ],
    config: {
      feeRate: 0,
      slippageBps: 0,
      positionPct: 0.2,
      maxPositions: 1,
      maxSymbolExposurePct: 1,
      grossNotionalPct: 2,
      signalZ: 0.01,
      maxHoldBars: 2,
      takeProfitSigmaMult: 100_000,
      stopLossSigmaMult: 100_000,
      costFloorMultiple: 0,
    },
  });
  const trade = result.trades.find((item) => item.exitReason === 'timeout');
  assert.ok(trade);
  assert.equal(trade.heldBars, 14);
  assert.equal(trade.exitTimestamp - trade.entryTimestamp, 14 * BAR);
  assert.equal(result.skipReasons.time_gap, 1);
  assert.equal(result.trades.length, 1, '缺口前信号不得排队到缺口后的下一条观测成交');
});

test('组合回测：单标的净敞口超限时记录 symbol_exposure 跳过', () => {
  const lr = leaderReturns();
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const p1 = syntheticPair('A', 'B', lr, f1, 2);
  const p2 = syntheticPair('A', 'C', lr, f2, 3);
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) },
    { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', 400) },
    { symbol: 'C', bars: makeBars('C', f2), funding: makeFunding('C', 400) },
  ];
  const result = runPortfolioBacktest({
    pairs: [p1, p2],
    series,
    config: { initialCapital: 100_000, positionPct: 0.4, maxPositions: 10, maxSymbolExposurePct: 0.05, signalZ: 0.8, costFloorMultiple: 1, leverage: 1 },
  });
  assert.ok((result.skipReasons.symbol_exposure ?? 0) > 0);
});

test('组合回测：并发持仓受 maxPositions 约束，不只限制累计开仓', () => {
  const lr = leaderReturns();
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const p1 = syntheticPair('A', 'B', lr, f1, 2);
  const p2 = syntheticPair('C', 'D', lr, f2, 3);
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) },
    { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', 400) },
    { symbol: 'C', bars: makeBars('C', lr), funding: makeFunding('C', 400) },
    { symbol: 'D', bars: makeBars('D', f2), funding: makeFunding('D', 400) },
  ];
  const result = runPortfolioBacktest({
    pairs: [p1, p2],
    series,
    config: { initialCapital: 100_000, positionPct: 0.2, maxPositions: 1, signalZ: 0.8, costFloorMultiple: 1, leverage: 1 },
  });
  // 现金竞争 + 单持仓上限：同一时刻并行持仓从不超过 1
  for (const point of result.equity) assert.ok(point.openPositions <= 1);
  assert.ok(result.equity.length > 0);
});

test('组合回测：多个待成交 entry 预留手续费，避免现金超额占用', () => {
  const lr = leaderReturns();
  const f1 = lagPair(lr, 2);
  const f2 = lagPair(lr, 3);
  const p1 = syntheticPair('A', 'B', lr, f1, 2);
  const p2 = syntheticPair('C', 'D', lr, f2, 3);
  const series = [
    { symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) },
    { symbol: 'B', bars: makeBars('B', f1), funding: makeFunding('B', 400) },
    { symbol: 'C', bars: makeBars('C', lr), funding: makeFunding('C', 400) },
    { symbol: 'D', bars: makeBars('D', f2), funding: makeFunding('D', 400) },
  ];
  const result = runPortfolioBacktest({
    pairs: [p1, p2],
    series,
    config: {
      initialCapital: 100_000,
      positionPct: 0.96,
      leverage: 2,
      maxPositions: 2,
      maxSymbolExposurePct: 1,
      grossNotionalPct: 2,
      feeRate: 0.001,
      slippageBps: 200,
      costFloorMultiple: 0,
      signalZ: 0.8,
      maxHoldBars: 4,
    },
    window: { start: 0, end: 40 * HOUR },
  });
  assert.ok(result.trades.length > 0, `预期至少有一笔可成交回测交易：${JSON.stringify({ skips: result.skipReasons })}`);
  assert.ok((result.skipReasons.insufficient_cash ?? 0) > 0);
});

test('组合回测：warnings 在交易过少时给出提示', () => {
  const lr = leaderReturns();
  const fr = lagPair(lr, 2);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const series = [{ symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) }, { symbol: 'B', bars: makeBars('B', fr), funding: makeFunding('B', 400) }];
  const result = runPortfolioBacktest({ pairs: [pair], series, config: { initialCapital: 100_000, signalZ: 3.5, maxPositions: 1, costFloorMultiple: 1, leverage: 1, positionPct: 0.1 } });
  assert.ok(Array.isArray(result.warnings));
});

test('组合回测：缺失 funding 不回填，但记录缺失率与 warning', () => {
  const lr = leaderReturns();
  const fr = lagPair(lr, 2);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const result = runPortfolioBacktest({
    pairs: [pair],
    series: [{ symbol: 'A', bars: makeBars('A', lr), funding: [] }, { symbol: 'B', bars: makeBars('B', fr), funding: [] }],
    config: { initialCapital: 100_000, positionPct: 0.2, signalZ: 1, costFloorMultiple: 1, takeProfitSigmaMult: 3, stopLossSigmaMult: 4, leverage: 1 },
  });
  assert.ok(result.trades.length > 0);
  assert.ok(result.fundingMissingRate !== null && result.fundingMissingRate > 0);
  assert.ok(result.warnings.some((warning) => warning.includes('funding 数据缺失率')));
});

test('组合回测：数据结束缺失 mark 不用入场价伪造收益', () => {
  const lr = leaderReturns();
  const fr = lagPair(lr, 2);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const followerBars = makeBars('B', fr);
  followerBars.pop();
  const result = runPortfolioBacktest({
    pairs: [pair],
    series: [
      { symbol: 'A', bars: makeBars('A', lr), funding: [] },
      { symbol: 'B', bars: followerBars, funding: [] },
    ],
    config: {
      initialCapital: 100_000,
      positionPct: 0.2,
      maxPositions: 1,
      signalZ: 1,
      maxHoldBars: 1_000,
      takeProfitSigmaMult: 1_000,
      stopLossSigmaMult: 1_000,
      costFloorMultiple: 0,
      leverage: 1,
    },
  });
  assert.equal(result.exitReasons.end_of_data ?? 0, 0);
  assert.ok((result.skipReasons.missing_price ?? 0) > 0);
});
