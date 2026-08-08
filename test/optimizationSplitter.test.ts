import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSplitSchedule, assertSchedule, isStrictlyMonotonic } from '../backend/src/optimization/timeSeriesSplitter.js';
import { BAR } from './helpers.js';

const BARS_PER_DAY = 288;

test('切分生成 expanding folds 与独立最终测试窗', () => {
  const n = 2000;
  const timestamps = Array.from({ length: n }, (_, i) => i * BAR);
  const schedule = buildSplitSchedule(timestamps, { innerFolds: 3, finalTestRatio: 0.2, requiredResearchBars: 400 });
  assert.equal(schedule.folds.length, 3);
  // 每折研究 cutoff 单调递增（expanding）
  for (let i = 1; i < schedule.folds.length; i += 1) {
    assert.ok(schedule.folds[i]!.researchEnd > schedule.folds[i - 1]!.researchEnd);
  }
  // 验证窗晚于研究 cutoff（配对从下一根 bar 生效）
  for (const fold of schedule.folds) {
    assert.ok(fold.validationStart > fold.researchEnd);
    assert.ok(fold.selectionStart > fold.researchEnd);
    assert.ok(fold.validationEnd > fold.validationStart);
  }
  // 最终测试窗独立于所有验证窗
  const lastValidationEnd = schedule.folds.at(-1)!.validationEnd;
  assert.ok(schedule.finalTest.start > lastValidationEnd);
  assertSchedule(schedule.folds, schedule.finalTest, schedule.timeline);
});

test('短样本拒绝复用同窗冒充样本外', () => {
  const timestamps = Array.from({ length: 200 }, (_, i) => i * BAR);
  assert.throws(() => buildSplitSchedule(timestamps, { innerFolds: 3, finalTestRatio: 0.2, requiredResearchBars: 400 }),
    /数据不足|无法形成|越界/);
});

test('时间轴必须严格单调', () => {
  assert.ok(isStrictlyMonotonic([0, BAR, 2 * BAR]));
  assert.ok(!isStrictlyMonotonic([0, 0, BAR]));
  assert.ok(!isStrictlyMonotonic([0, BAR, BAR]));
});

test('最低数据要求：验证窗不足时抛错', () => {
  const n = 800;
  const timestamps = Array.from({ length: n }, (_, i) => i * BAR);
  assert.throws(() => buildSplitSchedule(timestamps, { innerFolds: 6, finalTestRatio: 0.2, requiredResearchBars: 100 }), /验证窗/);
});

test('默认档位内可生成前推折', () => {
  const days = 17;
  const n = days * BARS_PER_DAY; // ~4896 bars
  const timestamps = Array.from({ length: n }, (_, i) => i * BAR);
  const schedule = buildSplitSchedule(timestamps, { innerFolds: 3, finalTestRatio: 0.2, requiredResearchBars: 600 });
  assert.ok(schedule.folds.length >= 3);
  assert.ok(schedule.finalTest.end > schedule.finalTest.start);
});
