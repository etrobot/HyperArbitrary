import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectCandleReadiness } from '../backend/src/services/dataCoverage.js';
import { HOUR, makeBars } from './helpers.js';

test('candle readiness 同时检查已收盘 bar 数量和最新 bar 新鲜度', () => {
  const bars = makeBars('A', Array.from({ length: 10 }, () => 0));
  const report = inspectCandleReadiness({
    bars,
    symbols: ['A', 'B'],
    requiredBars: 8,
    endTime: 10 * HOUR,
  });
  assert.equal(report.ready, false);
  assert.deepEqual(report.symbols[0], {
    symbol: 'A',
    barCount: 10,
    latestTimestamp: 9 * HOUR,
    enoughBars: true,
    fresh: true,
    missingBars: 0,
    staleByMs: 0,
  });
  assert.equal(report.symbols[1]?.enoughBars, false);
  assert.equal(report.symbols[1]?.fresh, false);
});

test('candle readiness 不把未收盘或窗口外 bar 计入门槛', () => {
  const bars = makeBars('A', Array.from({ length: 5 }, () => 0));
  const report = inspectCandleReadiness({
    bars,
    symbols: ['A'],
    requiredBars: 5,
    endTime: 4 * HOUR,
  });
  assert.equal(report.symbols[0]?.barCount, 4);
  assert.equal(report.ready, false);
});
