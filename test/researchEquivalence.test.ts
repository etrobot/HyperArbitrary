import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runResearch } from '../backend/src/research/engine.js';
import { runLegacyResearch } from '../backend/src/research/legacyAdapter.js';
import { makeBars, lagPair } from './helpers.js';

test('MarketFrame/TypedArray research matches the independent legacy reference', () => {
  const leader = Array.from({ length: 260 }, (_, i) => Math.sin(i * .61) * .01 + Math.sin(i * .17) * .003);
  const follower = lagPair(leader, 2, .00001, .9);
  const third = leader.map((value, i) => value * -.4 + Math.sin(i * .23) * .002);
  const series = [
    { symbol: 'A', bars: makeBars('A', leader) },
    { symbol: 'B', bars: makeBars('B', follower) },
    { symbol: 'C', bars: makeBars('C', third) },
  ];
  const config = { lookbackBars: 220, maxLagBars: 4, minOverlapBars: 60, trainRatio: .6, fdrQ: 1, permutations: 0, maxPairs: 20, minLagEdge: 0 };
  const actual = runResearch({ series, config, generatedAt: '2026-08-05T00:00:00.000Z', dataCutoff: 220 * 3_600_000 });
  const legacy = runLegacyResearch({ series, config, dataCutoff: 220 * 3_600_000 });
  const actualById = new Map(actual.pairs.map((pair) => [pair.pairId, pair]));
  assert.equal(actualById.size, legacy.length);
  for (const expected of legacy) {
    const received = actualById.get(expected.pairId);
    assert.ok(received, `missing ${expected.pairId}`);
    assert.equal(received.lagBars, expected.lag);
    assert.equal(received.relationSign, expected.sign);
    for (const [name, left, right] of [
      ['lagged', received.laggedCorrelation, expected.lagged],
      ['synchronous', received.synchronousCorrelation, expected.synchronous],
      ['edge', received.lagEdge, expected.edge],
      ['accuracy', received.directionalAccuracy, expected.accuracy],
      ['shape', received.shapeSimilarity, expected.shape],
      ['pValue', received.pValue, expected.pValue],
      ['qValue', received.fdrQValue, expected.qValue],
    ] as const) assert.ok(Math.abs(left - right) < 1e-10, `${expected.pairId} ${name}: ${left} != ${right}`);
  }
});
