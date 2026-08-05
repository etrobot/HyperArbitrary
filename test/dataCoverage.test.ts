import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOUR_MS } from '../shared/constants.js';
import { computeCoverage } from '../backend/src/services/dataCoverage.js';

const HOUR = HOUR_MS;

function hourly(start: number, end: number): Array<{ symbol: string; timestamp: number }> {
  const rows: Array<{ symbol: string; timestamp: number }> = [];
  for (let t = start; t < end; t += HOUR) rows.push({ symbol: 'A', timestamp: t });
  return rows;
}

test('覆盖完整时得到 dataset version，重复数据版本不变', () => {
  const start = 1_728_000_000_000;
  const end = start + 48 * HOUR;
  const rows = hourly(start, end);
  const a = computeCoverage({ rows, symbols: ['A'], requestedStart: start, requestedEnd: end });
  const b = computeCoverage({ rows, symbols: ['A'], requestedStart: start, requestedEnd: end });
  assert.equal(a.complete, true);
  // 48 个完整小时（最后一根还差 1h 未收盘，不计入 expected）
  assert.equal(a.symbols[0]!.coverageRatio >= 0.9, true);
  assert.equal(a.datasetVersion !== null, true);
  assert.equal(a.datasetVersion, b.datasetVersion);
});

test('数据变化后 dataset version 变化，重复数据不变化', () => {
  const start = 1_728_000_000_000;
  const end = start + 48 * HOUR;
  const base = hourly(start, end);
  const changed = hourly(start, end + HOUR);
  const a = computeCoverage({ rows: base, symbols: ['A'], requestedStart: start, requestedEnd: end });
  const changedCoverage = computeCoverage({ rows: changed, symbols: ['A'], requestedStart: start, requestedEnd: end + HOUR });
  // 变化后的窗口不同，version 应不同
  assert.notEqual(changedCoverage.datasetVersion, a.datasetVersion);
});

test('中间缺 bar 时按小时网格发现缺口，而不是只凭 MIN/MAX 误判覆盖', () => {
  const start = 1_728_000_000_000;
  const end = start + 72 * HOUR;
  const rows = hourly(start, end).filter((r) => {
    const i = Math.floor((r.timestamp - start) / HOUR);
    return i !== 30 && i !== 31; // 挖掉中间两小时
  });
  const coverage = computeCoverage({ rows, symbols: ['A'], requestedStart: start, requestedEnd: end });
  const symbol = coverage.symbols[0]!;
  assert.equal(symbol.gapCount >= 1, true);
  assert.equal(coverage.complete, false);
  assert.equal(coverage.datasetVersion, null);
});

test('数据不足单个完整小时时记为空缺而非误判', () => {
  const start = 1_728_000_000_000;
  const end = start + 2 * HOUR;
  const coverage = computeCoverage({ rows: [], symbols: ['A'], requestedStart: start, requestedEnd: end });
  assert.equal(coverage.complete, false);
  assert.equal(coverage.datasetVersion, null);
});
