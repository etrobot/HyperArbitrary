import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shortlistSignedLagCandidates, signedLagCorrelations } from '../backend/src/research/fftCrossCorrelation.js';
import { evaluateTypedRange } from '../backend/src/research/kernels.js';

test('FFT 有符号互相关与逐 lag 精确核一致', () => {
  const x = Float64Array.from({ length: 512 }, (_, index) => Math.sin(index * 0.37) * 0.01 + Math.cos(index * 0.071) * 0.004);
  const y = Float64Array.from({ length: 512 }, (_, index) => (index < 5 ? 0 : x[index - 5]!) * 0.87 + Math.sin(index * 1.13) * 0.0001);
  const correlations = signedLagCorrelations(x, y, 12).filter((point) => point.signedLag !== 0);
  assert.equal(correlations.length, 24);
  for (const point of correlations) {
    const lag = Math.abs(point.signedLag);
    const exact = point.signedLag > 0
      ? evaluateTypedRange(x, y, 0, x.length, lag)
      : evaluateTypedRange(y, x, 0, x.length, lag);
    assert.ok(Math.abs(point.lagged - exact.lagged) < 1e-10, `lagged @ ${point.signedLag}`);
    assert.ok(Math.abs(point.synchronous - exact.synchronous) < 1e-10, `sync @ ${point.signedLag}`);
    assert.ok(Math.abs(point.edge - exact.edge) < 1e-10, `edge @ ${point.signedLag}`);
    assert.ok(Math.abs(point.pValue - exact.pValue) < 1e-10, `p @ ${point.signedLag}`);
  }
  const shortlist = shortlistSignedLagCandidates(signedLagCorrelations(x, y, 12));
  const peak = shortlist.reduce((best, point) => point.edge > best.edge ? point : best);
  assert.equal(peak.signedLag, 5);
  assert.ok(Math.abs(peak.interpolatedSignedLag - 5) < 0.5);
});

test('FFT 在长序列和 maxLagBars=24 时恢复 leader、方向与亚 bar 峰值', () => {
  const leader = Float64Array.from({ length: 4096 }, (_, index) =>
    Math.sin(index * 0.173) * 0.01 + Math.cos(index * 0.041) * 0.004 + Math.sin(index * 1.31) * 0.0003);
  const lag = 17;
  const follower = Float64Array.from({ length: leader.length }, (_, index) =>
    (index < lag ? 0 : leader[index - lag]!) * 0.91 + Math.cos(index * 0.83) * 0.00008);
  const shortlist = shortlistSignedLagCandidates(signedLagCorrelations(leader, follower, 24));
  const peak = shortlist.reduce((best, point) => point.edge > best.edge ? point : best);
  assert.equal(peak.signedLag, lag);
  assert.ok(peak.interpolatedSignedLag > 0, '正 lag 表示第一个序列领先第二个序列');
  assert.ok(Math.abs(peak.interpolatedSignedLag - lag) < 0.5);
});
