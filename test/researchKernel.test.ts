import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { evaluateTypedRange } from '../backend/src/research/kernels.js';

interface KernelGolden {
  x: number[];
  y: number[];
  lag: number;
  expected: Record<string, number>;
}

const golden = JSON.parse(readFileSync(new URL('./fixtures/leadLagKernel.golden.json', import.meta.url), 'utf8')) as KernelGolden;

function correlation(left: number[], right: number[]): number {
  const lm = left.reduce((sum, value) => sum + value, 0) / left.length;
  const rm = right.reduce((sum, value) => sum + value, 0) / right.length;
  let xx = 0; let yy = 0; let xy = 0;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i]! - lm; const y = right[i]! - rm;
    xx += x * x; yy += y * y; xy += x * y;
  }
  return xy / Math.sqrt(xx * yy);
}

function referenceEvaluate(x: number[], y: number[], lag: number) {
  const lagX = x.slice(0, -lag);
  const lagY = y.slice(lag);
  const syncX = x.slice(lag);
  const syncY = y.slice(lag);
  const lagged = correlation(lagX, lagY);
  const synchronous = correlation(syncX, syncY);
  const xMean = lagX.reduce((sum, value) => sum + value, 0) / lagX.length;
  const yMean = lagY.reduce((sum, value) => sum + value, 0) / lagY.length;
  let numerator = 0; let denominator = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    numerator += (lagX[i]! - xMean) * (lagY[i]! - yMean);
    denominator += (lagX[i]! - xMean) ** 2;
  }
  const sign: 1 | -1 = (denominator > 1e-14 && numerator / denominator >= 0) || (denominator <= 1e-14 && 0 >= 0) ? 1 : -1;
  let correct = 0; let sx = 0; let sy = 0; let error = 0; let scale = 0;
  for (let i = 0; i < lagX.length; i += 1) {
    if (Math.sign(lagX[i]!) * sign === Math.sign(lagY[i]!)) correct += 1;
    sx += lagX[i]!; sy += sign * lagY[i]!; error += (sx - sy) ** 2; scale += sx ** 2 + sy ** 2;
  }
  const shape = scale <= 1e-14 ? 0 : Math.max(0, 1 - Math.sqrt(error / scale));
  return { lagged, synchronous, edge: Math.abs(lagged) - Math.abs(synchronous), sign, accuracy: correct / lagX.length, shape };
}

test('TypedArray Lead-Lag kernel matches the independent golden reference', () => {
  const actual = evaluateTypedRange(golden.x, golden.y, 0, golden.x.length, golden.lag);
  const reference = referenceEvaluate(golden.x, golden.y, golden.lag);
  for (const key of ['lagged', 'synchronous', 'edge', 'accuracy', 'shape'] as const) {
    assert.ok(Math.abs(actual[key] - golden.expected[key]!) < 1e-12, `${key}: ${actual[key]}`);
    assert.ok(Math.abs(actual[key] - reference[key]) < 1e-12, `${key}: kernel/reference mismatch`);
  }
  assert.equal(actual.sign, golden.expected.sign);
  assert.ok(Math.abs(actual.pValue - golden.expected.pValue!) < 1e-12);
});
