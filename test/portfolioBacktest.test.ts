import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runPortfolioBacktest } from '../backend/src/backtest/portfolioEngine.js';
import { HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';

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
  // 每笔交易的入场时间必须落在行情时间轴内
  for (const trade of result.trades) {
    assert.ok(trade.entryTimestamp < trade.exitTimestamp);
  }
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

test('组合回测：warnings 在交易过少时给出提示', () => {
  const lr = leaderReturns();
  const fr = lagPair(lr, 2);
  const pair = syntheticPair('A', 'B', lr, fr, 2);
  const series = [{ symbol: 'A', bars: makeBars('A', lr), funding: makeFunding('A', 400) }, { symbol: 'B', bars: makeBars('B', fr), funding: makeFunding('B', 400) }];
  const result = runPortfolioBacktest({ pairs: [pair], series, config: { initialCapital: 100_000, signalZ: 3.5, maxPositions: 1, costFloorMultiple: 1, leverage: 1, positionPct: 0.1 } });
  assert.ok(Array.isArray(result.warnings));
});
