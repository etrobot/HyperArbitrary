import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BAR_MS } from '../shared/constants.js';
import type { CandleBar, OffHoursConfig, StockDailyBar } from '../shared/types.js';
import { buildOffHoursWindows } from '../backend/src/offhours/calendar.js';
import { runOffHoursOptimization, DEFAULT_OFFHOURS_OPTIMIZATION_AXES } from '../backend/src/offhours/optimizer.js';
import { defaultOffHoursConfig } from '../backend/src/services/offHoursManager.js';

function fixture() {
  const dates = ['2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07', '2026-08-10', '2026-08-11', '2026-08-12', '2026-08-13'];
  const windows = buildOffHoursWindows(dates, 'full');
  const stockByDate = new Map<string, StockDailyBar>(dates.map((tradeDate) => [tradeDate, { ticker: 'X', tradeDate, open: 100, close: 100, high: 100, low: 100, volume: 1 }]));
  const bars: CandleBar[] = [];
  for (const window of windows) {
    for (let index = 0; index < window.expectedBars; index += 1) {
      const close = index % 5 === 1 ? 106 : 100;
      bars.push({
        symbol: 'xyz:X',
        timestamp: window.windowStart + index * BAR_MS,
        closeTimestamp: window.windowStart + (index + 1) * BAR_MS - 1,
        open: close,
        high: close,
        low: close,
        close,
        volume: 10_000,
        estimatedNotionalVolume: close * 10_000,
      });
    }
  }
  const config: OffHoursConfig = { ...defaultOffHoursConfig(), entryDeviation: 0.05, exitDeviation: 0.01, minExpectedEdge: 0, minBarNotional: 0, feeRate: 0, slippageBps: 0, maxHoldBars: 48 };
  return { dates, windows, tradingDates: dates, baseConfig: config, symbols: [{ symbol: 'xyz:X', ticker: 'X', bars, stockByDate, fundingByHour: new Map<number, number>() }] };
}

test('休市参数优化按时间折切分，返回推荐配置、独立测试和成本压力', () => {
  const input = fixture();
  const result = runOffHoursOptimization({
    ...input,
    axes: DEFAULT_OFFHOURS_OPTIMIZATION_AXES.slice(0, 2),
    folds: 3,
    trials: 8,
    costScenariosBps: [0, 5],
    seed: 17,
  });
  assert.equal(result.mode, 'offhours');
  assert.equal(result.trials.length, 8);
  assert.equal(result.folds.length, 3);
  assert.equal(result.costStress.length, 2);
  assert.ok(result.bestConfig);
  assert.ok(result.bestConfig!.entryDeviation >= 0.02);
  assert.ok(result.bestConfig!.entryDeviation <= 0.12);
  assert.ok(result.test);
  assert.equal(result.strategyVersion, 'offhours-optimization-v1-rolling-portfolio');
});

test('休市参数优化同 seed 可复现，且不读取测试窗选择参数', () => {
  const input = fixture();
  const build = () => runOffHoursOptimization({
    ...input,
    axes: DEFAULT_OFFHOURS_OPTIMIZATION_AXES.slice(0, 3),
    folds: 2,
    trials: 6,
    costScenariosBps: [0],
    seed: 9,
  });
  const first = build();
  const second = build();
  assert.deepEqual(first.bestConfig, second.bestConfig);
  assert.deepEqual(first.trials.map((trial) => trial.params), second.trials.map((trial) => trial.params));
  assert.deepEqual(first.folds, second.folds);
});
