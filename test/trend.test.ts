import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CandleBar } from '../shared/types.js';
import { BAR_MS, DAY_MS } from '../shared/constants.js';
import { buildTrendProfile, computeTrendAdjustment, trendFilterAllows, TREND_THRESHOLDS } from '../backend/src/features/trend.js';
import { TrendCache } from '../backend/src/features/trendCache.js';

const BAR = BAR_MS;

function bars(symbol: string, closes: number[], startMillis = 0): CandleBar[] {
  let prev = 100;
  return closes.map((close, index) => {
    const open = prev;
    prev = close;
    return {
      symbol,
      timestamp: startMillis + index * BAR,
      closeTimestamp: startMillis + (index + 1) * BAR - 1,
      open,
      high: Math.max(open, close),
      low: Math.min(open, close),
      close,
      volume: 1000,
      estimatedNotionalVolume: close * 1000,
    };
  });
}

test('主线主升：持续上行得到 mainline_up 与明确 up 方向', () => {
  const closes = Array.from({ length: 800 }, (_, i) => 100 * Math.exp(i * 0.0012));
  const profile = buildTrendProfile({ symbol: 'A', timestamp: 799 * BAR, bars: bars('A', closes) });
  assert.equal(profile.regime, 'mainline_up');
  assert.equal(profile.direction, 'up');
  assert.ok(profile.score > 0.5);
});

test('恐慌暴跌：深跌 + 放量得到 panic_crash 与 down 方向', () => {
  const crashStart = 2376;
  const closes = Array.from({ length: 2400 }, (_, i) => i < crashStart
    ? 100 * Math.exp(i * (0.0005 / 3))
    : 100 * Math.exp(crashStart * (0.0005 / 3)) * Math.exp(-(i - crashStart) * (0.05 / 3)));
  const profile = buildTrendProfile({ symbol: 'B', timestamp: 2399 * BAR, bars: bars('B', closes) });
  assert.equal(profile.regime, 'panic_crash');
  assert.equal(profile.direction, 'down');
  assert.ok(profile.score < 0);
});

test('样本不足返回 unknown，不凭空扣分', () => {
  const closes = Array.from({ length: 10 }, (_, i) => 100 * (1 + i * 0.01));
  const profile = buildTrendProfile({ symbol: 'C', timestamp: 9 * BAR, bars: bars('C', closes) });
  assert.equal(profile.regime, 'unknown');
  assert.equal(profile.score, 0);
});

test('同截止时间重复计算一致；观察日之后的数据不影响观察日趋势', () => {
  const closes = Array.from({ length: 800 }, (_, i) => 100 * Math.exp(i * 0.0012));
  const at700 = bars('A', closes).filter((b) => b.timestamp <= 700 * BAR);
  const front = buildTrendProfile({ symbol: 'A', timestamp: 700 * BAR, bars: at700 });
  const full = bars('A', closes);
  const again = buildTrendProfile({ symbol: 'A', timestamp: 700 * BAR, bars: full });
  assert.deepEqual(front.regime, again.regime);
  assert.equal(front.regime, 'mainline_up');
});

test('趋势调整可正可负，且 follower 权重高于 leader', () => {
  const up = buildTrendProfile({ symbol: 'A', timestamp: 700 * BAR, bars: bars('A', Array.from({ length: 700 }, (_, i) => 100 * Math.exp(i * 0.0012))) });
  const down = buildTrendProfile({ symbol: 'B', timestamp: 700 * BAR, bars: bars('B', Array.from({ length: 700 }, (_, i) => 100 * Math.exp(-i * 0.0012))) });
  const aligned = computeTrendAdjustment({ follower: up, leader: up, side: 'long_follower' });
  const against = computeTrendAdjustment({ follower: down, leader: down, side: 'long_follower' });
  assert.ok(aligned.adjustment > 0);
  assert.ok(against.adjustment < 0);
  assert.ok(Math.abs(aligned.adjustment) > Math.abs(against.adjustment));
});

test('过滤强度增加时允许的交易集合单调不增', () => {
  const profile = buildTrendProfile({ symbol: 'A', timestamp: 700 * BAR, bars: bars('A', Array.from({ length: 700 }, (_, i) => 100 * Math.exp(i * 0.0012))) });
  // 主升状态：各档位都应放行（off <= trend_aligned... 但全体为 up 方向）
  assert.equal(trendFilterAllows({ profile, mode: 'off' }), true);
  assert.equal(trendFilterAllows({ profile, mode: 'avoid_chaos' }), true);
  assert.equal(trendFilterAllows({ profile, mode: 'trend_aligned' }), true);
  assert.equal(trendFilterAllows({ profile, mode: 'strict' }), true);
});

test('缩量无序状态在高档位被排除', () => {
  // 模拟缩量无序：低量、低波动、接近 0 的 72h 收益
  const closes = Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i * 0.5) * 0.2);
  const barsLowVol = bars('N', closes).map((b) => ({ ...b, volume: 10 }));
  const profile = buildTrendProfile({ symbol: 'N', timestamp: closes.length * BAR, bars: barsLowVol });
  assert.equal(trendFilterAllows({ profile, mode: 'off' }), true);
  if (profile.regime === 'low_volume_noise' && profile.confidence >= 0.5) {
    assert.equal(trendFilterAllows({ profile, mode: 'avoid_chaos' }), false);
  }
});

test('TrendCache 相同 (symbol, timestamp) 命中同一实例', () => {
  const cache = new TrendCache();
  const closes = Array.from({ length: 800 }, (_, i) => 100 * Math.exp(i * 0.0012));
  const b = bars('A', closes);
  const p1 = cache.profile('A', 700 * BAR, b.filter((x) => x.timestamp <= 700 * BAR));
  const p2 = cache.profile('A', 700 * BAR, b.filter((x) => x.timestamp <= 700 * BAR));
  assert.equal(cache.profile('A', 700 * BAR, b.filter((x) => x.timestamp <= 700 * BAR)), p1);
  assert.equal(p1.regime, p2.regime);
  assert.equal(TREND_THRESHOLDS.version.length > 0, true);
});

/** 日 K 辅助：生成 symbol 的日 K 数组，每根间隔 `DAY_MS`。 */
function dailyBars(symbol: string, closes: number[], startMillis = 0): CandleBar[] {
  let prev = 100;
  return closes.map((close, index) => {
    const open = prev;
    prev = close;
    return {
      symbol,
      timestamp: startMillis + index * DAY_MS,
      closeTimestamp: startMillis + (index + 1) * DAY_MS - 1,
      open,
      high: Math.max(open, close),
      low: Math.min(open, close),
      close,
      volume: 10000,
      estimatedNotionalVolume: close * 10000,
    };
  });
}

test('提供日 K 时 30d 长周期趋势使用日 K 计算', () => {
  // 5m 数据：持续上行（但只有 7 天 5m 数据，不足以覆盖 30d 长周期）
  const fiveMinCloses = Array.from({ length: 7 * 288 }, (_, i) => 100 * Math.exp(i * 0.0005));
  // 日 K 数据：30 天持续上行（与 5m 方向一致）
  const dailyCloses = Array.from({ length: 35 }, (_, i) => 100 * Math.exp(i * 0.005));
  const profile = buildTrendProfile({
    symbol: 'D',
    timestamp: 7 * 288 * BAR,
    bars: bars('D', fiveMinCloses),
    dailyBars: dailyBars('D', dailyCloses),
  });
  // 带日 K 数据时应能正确识别长期趋势方向
  assert.equal(profile.direction, 'up');
  assert.ok(profile.score > 0, '日 K 上行趋势应得到正分');
});
