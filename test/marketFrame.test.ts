import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMarketFrame } from '../backend/src/frames/marketFrame.js';
import type { CandleBar } from '../shared/types.js';
import { BAR_MS, TREND_SHORT_BARS } from '../shared/constants.js';

const BAR = BAR_MS;
function bar(symbol: string, timestamp: number, close: number): CandleBar {
  return { symbol, timestamp, closeTimestamp: timestamp + BAR - 1, open: close, high: close, low: close, close, volume: 1, estimatedNotionalVolume: close };
}

test('MarketFrame 通过 Polars 确定性排序、pivot 和 log return，并保留缺失 mask', () => {
  const frame = buildMarketFrame({
    candles: [bar('B', BAR, 3), bar('A', BAR, 2), bar('A', 0, 1), bar('B', 0, 1)],
    funding: [{ symbol: 'A', timestamp: BAR, fundingRate: 0.001 }],
  });
  assert.deepEqual(frame.symbols, ['A', 'B']);
  assert.deepEqual(frame.timestamps, [0, BAR]);
  const a = frame.symbolIndex.get('A')!;
  const b = frame.symbolIndex.get('B')!;
  assert.equal(frame.open[a * 2 + 1], 2);
  assert.equal(frame.openValid[a * 2 + 1], 1);
  assert.equal(frame.close[a * 2 + 1], 2);
  assert.equal(frame.returns[a * 2 + 1], Math.log(2));
  assert.equal(frame.returnValid[a * 2], 0, '首行 return 必须无效');
  assert.equal(frame.funding[a * 2 + 1], 0.001);
  assert.equal(frame.returnValid[b * 2 + 1], 1);
  assert.equal(frame.rollingWindow, TREND_SHORT_BARS[1]);
  assert.match(frame.featureEngineVersion, /polars/i);
  assert.equal(frame.rollingValid[a * 2 + 1], 0, 'rolling 窗口不足时必须无效');
});

test('MarketFrame rolling mean/std 的窗口边界由 Polars 契约固定', () => {
  const rollingWindow = TREND_SHORT_BARS[1];
  const candleCount = rollingWindow + 32;
  const candles = Array.from({ length: candleCount }, (_, i) => bar('A', i * BAR, Math.exp(i * .00025)));
  const frame = buildMarketFrame({ candles });
  const index = frame.symbolIndex.get('A')!;
  assert.equal(frame.rollingValid[index * candleCount + rollingWindow], 1);
  assert.equal(frame.rollingValid[index * candleCount + rollingWindow - 1], 0);
  assert.ok(Number.isFinite(frame.rollingMean[index * candleCount + rollingWindow]!));
  assert.ok(frame.rollingStd[index * candleCount + rollingWindow]! >= 0);
});

test('MarketFrame 使用调用方指定的 rolling window', () => {
  const candles = Array.from({ length: 12 }, (_, i) => bar('A', i * BAR, Math.exp(i * .001)));
  const frame = buildMarketFrame({ candles, rollingWindow: 4 });
  const index = frame.symbolIndex.get('A')!;
  assert.equal(frame.rollingWindow, 4);
  assert.equal(frame.rollingValid[index * 12 + 3], 0);
  assert.equal(frame.rollingValid[index * 12 + 4], 1);
});

test('MarketFrame 不把晚上市或缺 bar 填成 0', () => {
  const frame = buildMarketFrame({ candles: [bar('A', 0, 1), bar('A', BAR * 2, 2), bar('B', BAR, 4)] });
  const a = frame.symbolIndex.get('A')!;
  assert.equal(frame.closeValid[a * 3 + 1], 0);
  assert.equal(frame.close[a * 3 + 1], 0);
  assert.equal(frame.returnValid[a * 3 + 2], 0, '缺口后的 return 必须保持无效，不能跨缺口计算');
});

test('MarketFrame 对重复 symbol/timestamp 明确报错', () => {
  assert.throws(() => buildMarketFrame({ candles: [bar('A', 0, 1), bar('A', 0, 2)] }), /重复时间点/);
});

test('MarketFrame 在 dataCutoff 排除尚未收盘的 bar', () => {
  const frame = buildMarketFrame({
    candles: [
      { ...bar('A', 0, 1), closeTimestamp: BAR - 1 },
      { ...bar('A', BAR, 2), closeTimestamp: BAR * 2 + 1 },
      { ...bar('A', BAR * 2, 3), closeTimestamp: BAR * 2 },
    ],
    dataCutoff: BAR * 2,
  });
  assert.deepEqual(frame.timestamps, [0]);
});
