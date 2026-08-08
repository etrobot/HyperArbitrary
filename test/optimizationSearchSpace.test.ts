import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_RESEARCH_AXES,
  RESEARCH_AXIS_KEYS,
  applyResearchParams,
  clampResearchValue,
  generateResearchCandidates,
  researchAxisValues,
  researchSignature,
  validateResearchAxes,
} from '../backend/src/optimization/searchSpace.js';
import { DEFAULT_RESEARCH_CONFIG } from '../backend/src/research/engine.js';
import { BARS_PER_DAY, BARS_PER_HOUR } from '../shared/constants.js';

test('研究轴白名单与离散值', () => {
  assert.ok(RESEARCH_AXIS_KEYS.includes('lookbackBars'));
  assert.ok(RESEARCH_AXIS_KEYS.includes('fdrQ'));
  // 每个轴都有可枚举的值
  for (const axis of DEFAULT_RESEARCH_AXES) {
    const values = researchAxisValues(axis);
    assert.ok(values.length >= 2, `${axis.key} 应有至少两个候选值`);
  }
});

test('clampResearchValue 落在轴允许值内', () => {
  const fdr = DEFAULT_RESEARCH_AXES.find((a) => a.key === 'fdrQ')!;
  assert.ok([0.05, 0.1, 0.15, 0.2].includes(clampResearchValue(fdr, 0.13)));
  const lookback = DEFAULT_RESEARCH_AXES.find((a) => a.key === 'lookbackBars')!;
  assert.ok(Number.isInteger(clampResearchValue(lookback, 9.3 * BARS_PER_DAY)));
});

test('applyResearchParams 只覆盖请求轴', () => {
  const base = { ...DEFAULT_RESEARCH_CONFIG, lookbackBars: 7 * BARS_PER_DAY };
  const axes = [{ key: 'fdrQ' as const, min: 0.05, max: 0.2, step: 0.05 }];
  const out = applyResearchParams(base, { fdrQ: 0.2 }, axes);
  assert.equal(out.fdrQ, 0.2);
  assert.equal(out.lookbackBars, base.lookbackBars);
});

test('研究参数依赖校验', () => {
  const axes = [{ key: 'lookbackBars' as const, min: 100, max: 200, step: 50, integer: true }];
  const base = { ...DEFAULT_RESEARCH_CONFIG, lookbackBars: 100, maxLagBars: 200 * BARS_PER_HOUR, minOverlapBars: 100 * BARS_PER_DAY };
  const errors = validateResearchAxes(axes, base);
  assert.ok(errors.some((e) => /minOverlapBars \+ maxLagBars/.test(e)));
});

test('固定 seed 候选生成可复现且含当前配置', () => {
  const base = { ...DEFAULT_RESEARCH_CONFIG, fdrQ: 0.1 };
  const a = generateResearchCandidates(base, DEFAULT_RESEARCH_AXES, 8, 7);
  const b = generateResearchCandidates(base, DEFAULT_RESEARCH_AXES, 8, 7);
  assert.deepEqual(a.map(researchSignature), b.map(researchSignature));
  assert.ok(a.some((c) => c.fdrQ === 0.1));
  assert.ok(a.length <= 8);
});

test('非法研究轴被拒绝', () => {
  const axes = [{ key: 'trainRatio' as never, min: 0, max: 1, step: 0.1 }];
  const errors = validateResearchAxes(axes as never, DEFAULT_RESEARCH_CONFIG);
  assert.ok(errors.some((e) => /非法研究轴/.test(e)));
});
