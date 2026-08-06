import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBacktestContext } from '../backend/src/backtest/contextCache.js';
import { makeBars } from './helpers.js';

test('BacktestContext 按数据版本和截止时间复用，避免重复构建 Polars frame', () => {
  const series = [{ symbol: 'A', bars: makeBars('A', Array.from({ length: 40 }, () => .001)) }];
  const a = getBacktestContext({ series, datasetVersion: 'dataset:1', dataCutoff: 100 });
  const b = getBacktestContext({ series, datasetVersion: 'dataset:1', dataCutoff: 100 });
  const c = getBacktestContext({ series, datasetVersion: 'dataset:1', dataCutoff: 101 });
  const d = getBacktestContext({ series, datasetVersion: 'dataset:1', dataCutoff: 100, window: { start: 0, end: 10 } });
  const e = getBacktestContext({ series, datasetVersion: 'dataset:1', dataCutoff: 100, featureConfigVersion: 'feature-config:other' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.notEqual(a, e);
});
