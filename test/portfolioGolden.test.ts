import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { runPortfolioBacktest } from '../backend/src/backtest/portfolioEngine.js';
import { buildBacktestContext } from '../backend/src/backtest/context.js';
import { HOUR, lagPair, makeBars, makeFunding, syntheticPair } from './helpers.js';

const GOLDEN_HASH = 'eb9cb1b38cf175e0cba47a82da9287d504b3cffceddec39f6a1e6712f0c031d6';

test('组合回测交易序列与权益曲线保持 golden 一致', () => {
  const leaderReturns = Array.from({ length: 400 }, (_, i) => Math.sin(i * 0.61) * 0.01 + Math.sin(i * 0.17) * 0.003);
  const followerReturns = lagPair(leaderReturns, 2);
  const pair = syntheticPair('A', 'B', leaderReturns, followerReturns, 2);
  const input = {
    pairs: [pair],
    series: [
      { symbol: 'A', bars: makeBars('A', leaderReturns), funding: makeFunding('A', 400) },
      { symbol: 'B', bars: makeBars('B', followerReturns), funding: makeFunding('B', 400) },
    ],
    config: { initialCapital: 100_000, positionPct: .2, maxPositions: 2, signalZ: 1, costFloorMultiple: 1, takeProfitSigmaMult: 3, stopLossSigmaMult: 4, leverage: 1 },
    dataCutoff: 400 * HOUR,
  };
  const result = runPortfolioBacktest(input);
  const sharedContextResult = runPortfolioBacktest({ ...input, context: buildBacktestContext({ series: input.series, dataCutoff: input.dataCutoff }) });
  assert.deepEqual(sharedContextResult.trades, result.trades);
  assert.deepEqual(sharedContextResult.equity, result.equity);
  const payload = JSON.stringify({ trades: result.trades, equity: result.equity });
  assert.equal(createHash('sha256').update(payload).digest('hex'), GOLDEN_HASH);
  assert.equal(result.trades.length, 62);
  assert.equal(result.trades[0]?.entryTimestamp, 14 * HOUR);
  assert.equal(result.trades.at(-1)?.exitReason, 'timeout');
});
