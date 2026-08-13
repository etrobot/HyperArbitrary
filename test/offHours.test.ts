import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';

import { BAR_MS, DEFAULT_TAKER_FEE_RATE } from '../shared/constants.js';
import type { CandleBar, OffHoursConfig, StockDailyBar } from '../shared/types.js';
import {
  buildOffHoursWindows,
  etDateString,
  etWallClockToUtc,
  parseEtClock,
  isTradingDayComplete,
  tradeDateTimeUtc,
} from '../backend/src/offhours/calendar.js';
import { analyzeSession, correlation, quantile, standardDeviation } from '../backend/src/offhours/deviation.js';
import { computeOffHoursMetrics, runOffHoursSession } from '../backend/src/offhours/strategy.js';
import { runOffHoursAnalysis } from '../backend/src/offhours/engine.js';
import { parseJsonpPayload, parseStockDailyResponse } from '../backend/src/services/stockQuotes.js';
import {
  consensusTradingDates,
  defaultOffHoursConfig,
  normalizeOffHoursConfig,
  resolveOffHoursSymbols,
  tickerOf,
} from '../backend/src/services/offHoursManager.js';

// ---------------------------------------------------------------------------
// 交易日历与美东时区
// ---------------------------------------------------------------------------

test('美东壁钟换算：夏令时 -4h、冬令时 -5h', () => {
  // 2026-08-07 16:00 EDT = 20:00 UTC
  assert.equal(etWallClockToUtc(2026, 8, 7, 16, 0), Date.UTC(2026, 7, 7, 20, 0));
  // 2026-01-15 16:00 EST = 21:00 UTC
  assert.equal(etWallClockToUtc(2026, 1, 15, 16, 0), Date.UTC(2026, 0, 15, 21, 0));
  // 2026-01-15 09:30 EST = 14:30 UTC
  assert.equal(etWallClockToUtc(2026, 1, 15, 9, 30), Date.UTC(2026, 0, 15, 14, 30));
});

test('美东壁钟换算：DST 切换当周两侧都正确', () => {
  // 2026-03-08 起进入夏令时；切换前的周五仍是 EST，切换后的周一是 EDT。
  assert.equal(etWallClockToUtc(2026, 3, 6, 16, 0), Date.UTC(2026, 2, 6, 21, 0));
  assert.equal(etWallClockToUtc(2026, 3, 9, 9, 30), Date.UTC(2026, 2, 9, 13, 30));
  // 2026-11-01 退出夏令时；10-30 仍是 EDT，11-02 已是 EST。
  assert.equal(etWallClockToUtc(2026, 10, 30, 16, 0), Date.UTC(2026, 9, 30, 20, 0));
  assert.equal(etWallClockToUtc(2026, 11, 2, 9, 30), Date.UTC(2026, 10, 2, 14, 30));
});

test('etDateString 返回美东日期，而不是 UTC 日期', () => {
  // 2026-08-11 01:00 UTC 在美东仍是 08-10 的晚上。
  assert.equal(etDateString(Date.UTC(2026, 7, 11, 1, 0)), '2026-08-10');
  assert.equal(etDateString(Date.UTC(2026, 7, 10, 20, 0)), '2026-08-10');
});

test('isTradingDayComplete 以美东 16:00 收盘为界', () => {
  const closeAt = tradeDateTimeUtc('2026-08-10', { hour: 16, minute: 0 });
  assert.equal(isTradingDayComplete('2026-08-10', closeAt - 1), false);
  assert.equal(isTradingDayComplete('2026-08-10', closeAt), true);
});

test('休市段跨周末合并成一段，不被切开', () => {
  const dates = ['2026-08-06', '2026-08-07', '2026-08-10'];
  const windows = buildOffHoursWindows(dates, 'full');
  assert.equal(windows.length, 2);
  const weekend = windows[1]!;
  assert.equal(weekend.sessionDate, '2026-08-07');
  assert.equal(weekend.nextTradeDate, '2026-08-10');
  assert.equal(weekend.windowStart, Date.UTC(2026, 7, 7, 20, 0));
  assert.equal(weekend.windowEnd, Date.UTC(2026, 7, 10, 13, 30));
  assert.equal(weekend.expectedBars, 786);
  // 隔夜段 17.5 小时 = 210 根 5m bar
  assert.equal(windows[0]!.expectedBars, 210);
});

test('core_night 窗口只覆盖正股完全停牌的时段', () => {
  const windows = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'core_night');
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.windowStart, Date.UTC(2026, 7, 7, 0, 0));
  assert.equal(windows[0]!.windowEnd, Date.UTC(2026, 7, 7, 8, 0));
  assert.equal(windows[0]!.expectedBars, 96);
  // 参照价仍取 sessionDate 的收盘时刻，即使窗口不从收盘开始
  assert.equal(windows[0]!.sessionCloseAt, Date.UTC(2026, 7, 6, 20, 0));
});

test('自定义交易窗口可覆盖盘后与盘前时段', () => {
  const windows = buildOffHoursWindows(
    ['2026-08-06', '2026-08-07'],
    { startEt: '18:30', endEt: '08:15' },
  );
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.windowStart, Date.UTC(2026, 7, 6, 22, 30));
  assert.equal(windows[0]!.windowEnd, Date.UTC(2026, 7, 7, 12, 15));
  assert.equal(windows[0]!.expectedBars, 165);
  assert.equal(windows[0]!.sessionCloseAt, Date.UTC(2026, 7, 6, 20, 0));
});

test('自定义交易窗口跨 DST 周末时两端分别使用正确偏移', () => {
  const windows = buildOffHoursWindows(
    ['2026-03-06', '2026-03-09'],
    { startEt: '18:00', endEt: '08:00' },
  );
  assert.equal(windows.length, 1);
  // 周五仍是 EST，周一已经进入 EDT。
  assert.equal(windows[0]!.windowStart, Date.UTC(2026, 2, 6, 23, 0));
  assert.equal(windows[0]!.windowEnd, Date.UTC(2026, 2, 9, 12, 0));
  assert.equal(windows[0]!.expectedBars, 732);
});

test('美东交易时钟参数接受 HH:mm，拒绝越界值', () => {
  assert.deepEqual(parseEtClock('04:05'), { hour: 4, minute: 5 });
  assert.deepEqual(parseEtClock('9:30'), { hour: 9, minute: 30 });
  assert.equal(parseEtClock('24:00'), null);
  assert.equal(parseEtClock('09:60'), null);
  assert.equal(parseEtClock('0930'), null);
});

test('假日缺失自动体现为一个更长的休市段', () => {
  // 2026-07-03 独立日假期：日 K 里没有这一天。
  const windows = buildOffHoursWindows(['2026-07-02', '2026-07-06'], 'full');
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.windowStart, Date.UTC(2026, 6, 2, 20, 0));
  assert.equal(windows[0]!.windowEnd, Date.UTC(2026, 6, 6, 13, 30));
});

test('consensusTradingDates 忽略只有少数标的才有的脏日期', () => {
  const dates = consensusTradingDates(
    [
      { dates: ['2026-08-06', '2026-08-07'] },
      { dates: ['2026-08-06', '2026-08-07'] },
      { dates: ['2026-08-06', '2026-08-07', '2026-08-08'] },
    ],
    Date.UTC(2026, 7, 1),
    Date.UTC(2026, 7, 11),
  );
  assert.deepEqual(dates, ['2026-08-06', '2026-08-07']);
});

// ---------------------------------------------------------------------------
// 腾讯日 K 解析
// ---------------------------------------------------------------------------

test('解析腾讯 JSONP：qfqday 与 day 两种键、6 与 11 字段两种行长', () => {
  const qfq = parseJsonpPayload('kline_dayqfq={"code":0,"msg":"","data":{"usNVDA.OQ":{"qfqday":[["2026-08-07","221.54","223.96","224.76","220.66","105669440.00"]]}}}');
  assert.deepEqual(parseStockDailyResponse(qfq, 'NVDA', 'usNVDA.OQ'), [
    { ticker: 'NVDA', tradeDate: '2026-08-07', open: 221.54, close: 223.96, high: 224.76, low: 220.66, volume: 105669440 },
  ]);

  const raw = parseJsonpPayload('k={"code":0,"data":{"usPLTR.OQ":{"day":[["2026-08-07","160.07","172.01","172.41","159.96","77579878.00",{},"3.23","13131979588.00","0.00","0.00"]]}}}');
  const rows = parseStockDailyResponse(raw, 'PLTR', 'usPLTR.OQ');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.close, 172.01);
  assert.equal(rows[0]!.volume, 77579878);
});

test('解析腾讯日 K：错误码抛出，坏行丢弃而不是污染序列', () => {
  assert.throws(
    () => parseStockDailyResponse({ code: 11, msg: "Can't load controller", data: {} }, 'X', 'usX.OQ'),
    /腾讯日 K 返回错误/,
  );
  const payload = {
    code: 0,
    data: {
      'usX.OQ': {
        qfqday: [
          ['2026-08-05', '10', '11', '12', '9', '100'],
          ['not-a-date', '10', '11', '12', '9', '100'],
          ['2026-08-06', '10', '11', '9', '12', '100'],  // high < low，丢弃
          ['2026-08-07', '10', '0', '12', '9', '100'],   // 收盘价 0，丢弃
        ],
      },
    },
  };
  const rows = parseStockDailyResponse(payload, 'X', 'usX.OQ');
  assert.deepEqual(rows.map((row) => row.tradeDate), ['2026-08-05']);
});

// ---------------------------------------------------------------------------
// 偏离统计
// ---------------------------------------------------------------------------

const CLOSE_2026_08_06 = Date.UTC(2026, 7, 6, 20, 0);

function bars(symbol: string, startTimestamp: number, closes: number[]): CandleBar[] {
  return closes.map((close, index) => ({
    symbol,
    timestamp: startTimestamp + index * BAR_MS,
    closeTimestamp: startTimestamp + (index + 1) * BAR_MS - 1,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1_000,
    estimatedNotionalVolume: close * 1_000,
  }));
}

function stockMap(rows: Array<Partial<StockDailyBar> & { tradeDate: string; close: number; open: number }>): Map<string, StockDailyBar> {
  return new Map(rows.map((row) => [row.tradeDate, {
    ticker: 'X', high: Math.max(row.open, row.close), low: Math.min(row.open, row.close), volume: 1, ...row,
  } as StockDailyBar]));
}

const TEST_CONFIG: OffHoursConfig = {
  ...defaultOffHoursConfig(),
  entryDeviation: 0.05,
  exitDeviation: 0.01,
  hedgeStep: 0.02,
  minExpectedEdge: 0,
  slippageBps: 0,
  feeRate: 0,
  minBarNotional: 0,
  takeProfit: 1,
  stopLoss: 1,
  maxHoldBars: 10_000,
};

test('偏离统计：极值、残余偏离、开盘 gap 与未兑现部分', () => {
  const window = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'full')[0]!;
  // 参照价 100，路径 100 → 106 → 103，次日开盘 102。
  const closes = [100, 103, 106, 104, 103];
  const analysis = analyzeSession({
    symbol: 'xyz:X',
    ticker: 'X',
    window,
    bars: bars('xyz:X', window.windowStart, closes),
    stockByDate: stockMap([
      { tradeDate: '2026-08-06', open: 99, close: 100 },
      { tradeDate: '2026-08-07', open: 102, close: 105 },
    ]),
    config: TEST_CONFIG,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  const stat = analysis.stat;
  assert.equal(stat.status, 'ok');
  assert.equal(stat.referencePrice, 100);
  assert.equal(stat.maxDeviationPct?.toFixed(4), '6.0000');
  assert.equal(stat.minDeviationPct?.toFixed(4), '0.0000');
  assert.equal(stat.maxAbsDeviationPct?.toFixed(4), '6.0000');
  assert.equal(stat.terminalDeviationPct?.toFixed(4), '3.0000');
  assert.equal(stat.nextOpenGapPct?.toFixed(4), '2.0000');
  assert.equal(stat.unrealizedGapPct?.toFixed(4), '1.0000');
  assert.equal(stat.triggered, true);
  assert.equal(stat.reverted, false);
  // 触发点 6%，之后最高仍是 6%，所以不利延伸就是 6%
  assert.equal(stat.maxAdverseExcursionPct?.toFixed(4), '6.0000');
});

test('参照价护栏：HL 收盘时刻价格偏离正股收盘价过大的段被排除', () => {
  const window = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'full')[0]!;
  // 收盘那一刻的 bar（15:55–16:00）价格 108，正股收盘 100 → 8% 错配
  const closeBar = bars('xyz:X', CLOSE_2026_08_06 - BAR_MS, [108]);
  const analysis = analyzeSession({
    symbol: 'xyz:X',
    ticker: 'X',
    window,
    bars: [...closeBar, ...bars('xyz:X', window.windowStart, [100, 101])],
    stockByDate: stockMap([
      { tradeDate: '2026-08-06', open: 99, close: 100 },
      { tradeDate: '2026-08-07', open: 100, close: 100 },
    ]),
    config: TEST_CONFIG,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.equal(analysis.stat.status, 'reference_mismatch');
  assert.equal(analysis.series, null);
  assert.equal(analysis.stat.referenceMismatchPct?.toFixed(2), '8.00');
});

test('参照价护栏取"收线"的那根，不取横跨收盘钟声的那根', () => {
  const window = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'full')[0]!;
  // 15:55–16:00 收在 100（贴合正股），16:00–16:05 财报后跳到 92。
  const preBell = bars('xyz:X', CLOSE_2026_08_06 - BAR_MS, [100]);
  const postBell = bars('xyz:X', window.windowStart, [92, 92]);
  const analysis = analyzeSession({
    symbol: 'xyz:X',
    ticker: 'X',
    window,
    bars: [...preBell, ...postBell],
    stockByDate: stockMap([
      { tradeDate: '2026-08-06', open: 99, close: 100 },
      { tradeDate: '2026-08-07', open: 92, close: 92 },
    ]),
    config: TEST_CONFIG,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.equal(analysis.stat.hlSessionClosePrice, 100);
  assert.equal(analysis.stat.status, 'ok');
});

test('覆盖率不足的段被排除，不进入统计与回测', () => {
  const window = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'full')[0]!;
  const analysis = analyzeSession({
    symbol: 'xyz:X',
    ticker: 'X',
    window,
    bars: bars('xyz:X', window.windowStart, [100, 101, 102]),
    stockByDate: stockMap([
      { tradeDate: '2026-08-06', open: 99, close: 100 },
      { tradeDate: '2026-08-07', open: 100, close: 100 },
    ]),
    config: TEST_CONFIG,
    minCoverage: 0.8,
    mismatchLimit: 0.02,
  });
  assert.equal(analysis.stat.status, 'insufficient_bars');
  assert.equal(analysis.series, null);
});

test('缺正股日 K 的段标记 no_reference', () => {
  const window = buildOffHoursWindows(['2026-08-06', '2026-08-07'], 'full')[0]!;
  const analysis = analyzeSession({
    symbol: 'xyz:X',
    ticker: 'X',
    window,
    bars: bars('xyz:X', window.windowStart, [100, 101]),
    stockByDate: new Map(),
    config: TEST_CONFIG,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.equal(analysis.stat.status, 'no_reference');
});

test('统计工具函数：分位数插值、样本标准差与相关系数', () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.9), 4.6);
  assert.equal(quantile([7], 0.9), 7);
  assert.equal(standardDeviation([2, 4, 4, 4, 5, 5, 7, 9])?.toFixed(4), '2.1381');
  assert.equal(standardDeviation([1]), null);
  assert.equal(correlation([1, 2, 3, 4], [2, 4, 6, 8])?.toFixed(4), '1.0000');
  assert.equal(correlation([1, 2, 3, 4], [8, 6, 4, 2])?.toFixed(4), '-1.0000');
});

// ---------------------------------------------------------------------------
// 策略状态机
// ---------------------------------------------------------------------------

function session(closes: number[], reference: number, config = TEST_CONFIG, fundingByHour = new Map<number, number>()) {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  const rows = bars('xyz:X', start, closes);
  return runOffHoursSession({
    symbol: 'xyz:X',
    ticker: 'X',
    sessionDate: '2026-08-06',
    series: { bars: rows, deviations: rows.map((bar) => (bar.close - reference) / reference), referencePrice: reference },
    config,
    fundingByHour,
    hedgeEnabled: true,
  });
}

test('偏离未达阈值不开仓', () => {
  assert.equal(session([100, 102, 103, 104, 101], 100).length, 0);
});

test('偏离过高开核心多仓，回归到平仓阈值内全平', () => {
  // 中间涨跌幅压在 hedgeStep 以下，避免对冲干扰核心仓 PnL 口径。
  const trades = session([100, 106, 105.5, 100.5, 100], 100);
  assert.equal(trades.length, 1);
  const trade = trades[0]!;
  assert.equal(trade.side, 'long');
  assert.equal(trade.exitReason, 'reverted');
  assert.equal(trade.entryDeviationPct.toFixed(2), '6.00');
  assert.equal(trade.exitDeviationPct.toFixed(2), '0.50');
  // 名义 10000，106 开多、100.5 平仓 → 毛利 10000/106 * (100.5-106)
  assert.equal(trade.grossPnl.toFixed(4), (10_000 / 106 * -5.5).toFixed(4));
  assert.equal(trade.pnl.toFixed(4), trade.grossPnl.toFixed(4));
});

test('偏离过低开核心空仓，方向对称', () => {
  const trades = session([100, 94, 94.5, 99.5, 100], 100);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.side, 'short');
  assert.equal(trades[0]!.exitReason, 'reverted');
  assert.equal(trades[0]!.grossPnl.toFixed(4), (10_000 / 94 * -5.5).toFixed(4));
});

test('未回归时在配置窗口最后一根强制平仓', () => {
  const trades = session([100, 106, 107, 108], 100);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.exitReason, 'session_end');
  assert.equal(trades[0]!.exitDeviationPct.toFixed(2), '8.00');
  assert.ok(trades[0]!.pnl > 0, '多头在偏离继续扩大的段应当盈利');
});

test('核心仓达到止盈阈值时立即退出', () => {
  const trades = session([100, 106, 108.2, 108.5], 100, { ...TEST_CONFIG, takeProfit: 0.02 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.exitReason, 'take_profit');
  assert.equal(trades[0]!.holdBars, 1);
});

test('核心仓达到止损阈值时立即退出', () => {
  const trades = session([100, 106, 104, 104.5], 100, { ...TEST_CONFIG, stopLoss: 0.015 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.exitReason, 'stop_loss');
  assert.equal(trades[0]!.holdBars, 1);
});

test('持仓达到最长周期时退出，不等到窗口结束', () => {
  const trades = session([100, 106, 106.2, 106.4, 106.6], 100, { ...TEST_CONFIG, maxHoldBars: 2 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.exitReason, 'max_hold');
  assert.equal(trades[0]!.holdBars, 2);
});

test('最长持有按真实 5m 时钟计算，缺 bar 不会压缩周期', () => {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  const rows = bars('xyz:X', start, [100, 106, 106.2, 106.4]);
  rows[2] = { ...rows[2]!, timestamp: start + 4 * BAR_MS, closeTimestamp: start + 5 * BAR_MS - 1 };
  rows[3] = { ...rows[3]!, timestamp: start + 5 * BAR_MS, closeTimestamp: start + 6 * BAR_MS - 1 };
  const trades = runOffHoursSession({
    symbol: 'xyz:X',
    ticker: 'X',
    sessionDate: '2026-08-06',
    series: { bars: rows, deviations: rows.map((bar) => (bar.close - 100) / 100), referencePrice: 100 },
    config: { ...TEST_CONFIG, maxHoldBars: 3 },
    fundingByHour: new Map(),
    hedgeEnabled: true,
  });
  assert.equal(trades[0]!.exitReason, 'max_hold');
  assert.equal(trades[0]!.holdBars, 3);
});

test('对冲阶梯：核心多头遇价跌逐级加空头对冲，并在上限处截断', () => {
  // 放宽总敞口上限，让 maxHedgeRatio 成为唯一的约束；exit 压到接近 0，
  // 避免不利延伸途中误触回归平仓，单独验证对冲阶梯本身。
  const config = { ...TEST_CONFIG, maxNotional: 40_000, exitDeviation: 0 };
  // 开多于 106，此后每根约 -2%，恰好逐级触发；核心 10000/106 股，
  // 单次对冲 20% → 4 次加满 80% 上限，之后再跌也不再加。
  const closes = [100, 106, 103.8, 101.6, 99.5, 97.4, 95.3, 93.2];
  const trades = session(closes, 100, config);
  assert.equal(trades.length, 1);
  const trade = trades[0]!;
  assert.equal(trade.side, 'long');
  assert.equal(trade.hedgeCount, 4);
  // 对冲仓峰值正好落在核心仓 × maxHedgeRatio 上，且不超过
  assert.equal(trade.maxHedgeSize.toFixed(6), (trade.coreSize * config.maxHedgeRatio).toFixed(6));
  const adds = trade.fills.filter((fill) => fill.action === 'add_hedge');
  assert.equal(adds.length, 4);
  // 每笔加仓都是卖出（核心多头的对冲方向）
  assert.ok(adds.every((fill) => fill.direction === -1));
  // 平仓时对冲仓和核心仓都必须归零
  assert.equal(trade.fills.filter((fill) => fill.action === 'close_hedge').length, 1);
  assert.equal(trade.fills.filter((fill) => fill.action === 'close_core').length, 1);
});

test('对冲阶梯：价格回升时减仓（伪代码原文在容量打满后无法减仓）', () => {
  const config = { ...TEST_CONFIG, maxNotional: 40_000, exitDeviation: 0 };
  // 先两级加仓（106 → 103.5 → 101.2），再一路回升触发两级减仓；避开恰好 100
  // 以免 |dev|=0 触发回归平仓。
  const closes = [100, 106, 103.5, 101.2, 103.5, 106, 108.5];
  const trade = session(closes, 100, config)[0]!;
  const adds = trade.fills.filter((fill) => fill.action === 'add_hedge');
  const reduces = trade.fills.filter((fill) => fill.action === 'reduce_hedge');
  assert.equal(adds.length, 2);
  assert.equal(reduces.length, 2);
  assert.ok(reduces.every((fill) => fill.direction === 1));
  // 两次减仓正好抵消两次加仓，收盘前对冲仓已归零
  assert.equal(trade.fills.filter((fill) => fill.action === 'close_hedge').length, 0);
});

test('对冲不会突破总名义敞口上限', () => {
  // 核心做空后持续上涨触发对冲；用更高价收紧名义头寸，才能打到 maxNotional 天花板。
  const config = { ...TEST_CONFIG, maxCoreNotional: 10_000, maxNotional: 11_000, maxHedgeRatio: 1, exitDeviation: 0 };
  const closes = [100, 94, 96, 98.1, 100.2, 102.4, 104.6, 106.8, 109.1, 111.4];
  const trades = session(closes, 100, config);
  const trade = trades[0]!;
  assert.equal(trade.side, 'short');
  const peakNotional = (trade.coreSize + trade.maxHedgeSize) * trade.corePrice;
  assert.ok(peakNotional <= config.maxNotional + 1e-6, `峰值敞口 ${peakNotional} 超过 ${config.maxNotional}`);
});

test('关闭对冲的影子模式只有开平两笔成交', () => {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  const closes = [100, 106, 103, 100, 97, 94];
  const rows = bars('xyz:X', start, closes);
  const trades = runOffHoursSession({
    symbol: 'xyz:X',
    ticker: 'X',
    sessionDate: '2026-08-06',
    series: { bars: rows, deviations: rows.map((bar) => (bar.close - 100) / 100), referencePrice: 100 },
    config: TEST_CONFIG,
    fundingByHour: new Map(),
    hedgeEnabled: false,
  });
  assert.equal(trades[0]!.hedgeCount, 0);
  assert.equal(trades[0]!.fills.length, 2);
});

test('手续费与滑点按每笔成交计入，并从净盈亏扣除', () => {
  const config = { ...TEST_CONFIG, feeRate: DEFAULT_TAKER_FEE_RATE, slippageBps: 5 };
  const trades = session([100, 106, 103, 100.5], 100, config);
  const trade = trades[0]!;
  const expectedFees = trade.fills.reduce((sum, fill) => sum + fill.notional * DEFAULT_TAKER_FEE_RATE, 0);
  assert.equal(trade.fees.toFixed(6), expectedFees.toFixed(6));
  assert.equal(trade.slippage.toFixed(6), (trade.fees / DEFAULT_TAKER_FEE_RATE * 0.0005).toFixed(6));
  assert.equal(trade.pnl.toFixed(6), (trade.grossPnl - trade.fees - trade.slippage - trade.funding).toFixed(6));
});

test('funding 只在 UTC 整点按净仓位计提，开仓当根不计', () => {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  // 开仓落在 20:00 整点那根；下一个整点是 21:00，即第 12 根。
  const closes = Array.from({ length: 14 }, (_, index) => (index === 0 ? 100 : 106));
  const fundingByHour = new Map([[start, 0.01], [start + 3_600_000, 0.0005]]);
  const trades = session(closes, 100, { ...TEST_CONFIG, maxFunding: 1 }, fundingByHour);
  const trade = trades[0]!;
  // 净仓位是多头（正），正 funding 率意味着多头付钱 → funding 成本为正
  assert.ok(trade.funding > 0, `多头在正 funding 下应支付资金费，实际 ${trade.funding}`);
  const size = 10_000 / 106;
  assert.equal(trade.funding.toFixed(6), (size * 106 * 0.0005).toFixed(6));
});

test('funding 过高的标的不开仓', () => {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  const fundingByHour = new Map([[start, 0.01]]);
  const trades = session([100, 106, 103, 100.5], 100, { ...TEST_CONFIG, maxFunding: 0.001 }, fundingByHour);
  assert.equal(trades.length, 0);
});

test('预期边际不足以覆盖往返成本时不开仓', () => {
  // 偏离 6%，平仓阈值 1% → 边际 5%；往返成本 2×(0.1% + 0.1%) = 0.4%，
  // 安全边际设成 5% 时不满足。
  const config = { ...TEST_CONFIG, feeRate: 0.001, slippageBps: 10, minExpectedEdge: 0.05 };
  assert.equal(session([100, 106, 103, 100.5], 100, config).length, 0);
  assert.equal(session([100, 106, 103, 100.5], 100, { ...config, minExpectedEdge: 0.04 }).length, 1);
});

test('单根 bar 名义成交额低于下限时不开仓', () => {
  const start = Date.UTC(2026, 7, 6, 20, 0);
  const rows = bars('xyz:X', start, [100, 106, 103, 100.5]).map((bar) => ({ ...bar, estimatedNotionalVolume: 10 }));
  const trades = runOffHoursSession({
    symbol: 'xyz:X',
    ticker: 'X',
    sessionDate: '2026-08-06',
    series: { bars: rows, deviations: rows.map((bar) => (bar.close - 100) / 100), referencePrice: 100 },
    config: { ...TEST_CONFIG, minBarNotional: 5_000 },
    fundingByHour: new Map(),
    hedgeEnabled: true,
  });
  assert.equal(trades.length, 0);
});

test('单标的状态机诊断模式允许同段再次开仓', () => {
  const trades = session([100, 106, 100.5, 106.5, 100.2, 100], 100);
  assert.equal(trades.length, 2);
  assert.ok(trades.every((trade) => trade.exitReason === 'reverted'));
});

test('绩效指标：回撤按逐段权益，Sharpe 在样本不足时为 null', () => {
  const trades = session([100, 106, 103, 100.5], 100);
  const metrics = computeOffHoursMetrics(trades, [500, -300, 200], 100_000);
  assert.equal(metrics.tradeCount, 1);
  // 权益 100000 → 100500 → 100200 → 100400，峰值 100500 时回撤 300/100500
  assert.equal(metrics.maxDrawdownPct.toFixed(4), (300 / 100_500 * 100).toFixed(4));
  assert.equal(computeOffHoursMetrics([], [], 100_000).sharpe, null);
});

// ---------------------------------------------------------------------------
// 参数归一化与标的解析
// ---------------------------------------------------------------------------

test('平仓阈值不得大于等于开仓阈值，否则状态机原地空转', () => {
  const config = normalizeOffHoursConfig({ entryDeviation: 0.04, exitDeviation: 0.06 });
  assert.equal(config.exitDeviation, 0.02);
});

test('非法参数回退到默认值，比例上限被夹住', () => {
  const config = normalizeOffHoursConfig({
    entryDeviation: -1,
    hedgeFraction: 5,
    maxHedgeRatio: 3,
    maxNotional: 100,
    maxCoreNotional: 20_000,
    windowMode: 'nonsense' as never,
  });
  assert.equal(config.entryDeviation, defaultOffHoursConfig().entryDeviation);
  assert.equal(config.hedgeFraction, 1);
  assert.equal(config.maxHedgeRatio, 1);
  assert.equal(config.windowMode, 'full');
  assert.equal(config.maxNotional, 20_000);
  assert.equal(config.maxPositions, defaultOffHoursConfig().maxPositions);
});

test('组合参数归一化：持仓数、毛敞口与退出参数均有合法边界', () => {
  const config = normalizeOffHoursConfig({
    maxPositions: 99,
    grossNotionalPct: 10,
    takeProfit: -1,
    stopLoss: 0,
    maxHoldBars: 99_999,
  });
  assert.equal(config.maxPositions, 31);
  assert.equal(config.grossNotionalPct, 5);
  assert.equal(config.takeProfit, defaultOffHoursConfig().takeProfit);
  assert.equal(config.stopLoss, defaultOffHoursConfig().stopLoss);
  assert.equal(config.maxHoldBars, 7 * 24 * 12);
});

test('休市交易时段参数按 5 分钟归一化，并识别快捷预设与自定义窗口', () => {
  const custom = normalizeOffHoursConfig({
    windowMode: 'full',
    windowStartEt: '18:30',
    windowEndEt: '8:15',
  });
  assert.equal(custom.windowStartEt, '18:30');
  assert.equal(custom.windowEndEt, '08:15');
  assert.equal(custom.windowMode, 'custom');

  const core = normalizeOffHoursConfig({ windowStartEt: '20:00', windowEndEt: '04:00' });
  assert.equal(core.windowMode, 'core_night');

  const invalid = normalizeOffHoursConfig({ windowStartEt: '12:00', windowEndEt: '10:00' });
  assert.equal(invalid.windowStartEt, '16:00');
  assert.equal(invalid.windowEndEt, '09:30');
  assert.equal(invalid.windowMode, 'full');
});

test('旧配置只有 windowMode 时仍恢复对应交易时段', () => {
  const config = normalizeOffHoursConfig({ windowMode: 'core_night' });
  assert.equal(config.windowStartEt, '20:00');
  assert.equal(config.windowEndEt, '04:00');
  assert.equal(config.windowMode, 'core_night');
});

test('标的解析：接受裸 ticker，拒绝表外标的', () => {
  assert.equal(tickerOf('xyz:NVDA'), 'NVDA');
  const resolved = resolveOffHoursSymbols(['NVDA', 'xyz:TSLA', 'xyz:GOLD', 'nvda']);
  assert.deepEqual(resolved.symbols, ['xyz:NVDA', 'xyz:TSLA']);
  assert.deepEqual(resolved.rejected, ['xyz:GOLD']);
  assert.ok(resolveOffHoursSymbols(undefined).symbols.length > 0);
});

// ---------------------------------------------------------------------------
// 端到端引擎
// ---------------------------------------------------------------------------

test('引擎串联：逐段统计、对冲与无对冲双结果、权益曲线对齐日历', () => {
  const dates = ['2026-08-05', '2026-08-06', '2026-08-07'];
  const windows = buildOffHoursWindows(dates, 'full');
  const stockByDate = stockMap([
    { tradeDate: '2026-08-05', open: 99, close: 100 },
    { tradeDate: '2026-08-06', open: 100, close: 100 },
    { tradeDate: '2026-08-07', open: 101, close: 102 },
  ]);
  const allBars = windows.flatMap((window) => bars('xyz:X', window.windowStart, [100, 106, 108, 103, 100.5]));
  const result = runOffHoursAnalysis({
    symbols: [{ symbol: 'xyz:X', ticker: 'X', bars: allBars, stockByDate, fundingByHour: new Map() }],
    windows,
    tradingDates: dates,
    config: TEST_CONFIG,
    windowStart: windows[0]!.windowStart,
    windowEnd: windows.at(-1)!.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
    completedAt: '2026-08-11T00:00:00.000Z',
  });

  assert.equal(result.sessions.length, 2);
  assert.equal(result.equity.length, 2);
  assert.deepEqual(result.equity.map((point) => point.sessionDate), ['2026-08-05', '2026-08-06']);
  assert.equal(result.symbols.length, 1);
  assert.equal(result.symbols[0]!.usableSessionCount, 2);
  assert.equal(result.trades.length, 2);
  assert.ok(result.datasetVersion?.startsWith('sha256-v1:'));
  // 样本过小的警告必须出现，避免把 2 段结果当成统计结论
  assert.ok(result.warnings.some((warning) => warning.includes('样本过小')));
  // 权益曲线终点等于初始资金 + 累计盈亏
  assert.equal(
    result.equity.at(-1)!.equity.toFixed(6),
    (TEST_CONFIG.initialCapital + result.portfolio.totalPnl).toFixed(6),
  );
});

test('组合回测按同一 5m 截面评分，只选择 Top-N 信号', () => {
  const dates = ['2026-08-06', '2026-08-07'];
  const window = buildOffHoursWindows(dates, 'full')[0]!;
  const stockByDate = stockMap([
    { tradeDate: '2026-08-06', open: 99, close: 100 },
    { tradeDate: '2026-08-07', open: 100, close: 100 },
  ]);
  const inputs = [
    { symbol: 'xyz:A', ticker: 'A', closes: [100, 108, 108.5, 109] },
    { symbol: 'xyz:B', ticker: 'B', closes: [100, 107, 107.5, 108] },
    { symbol: 'xyz:C', ticker: 'C', closes: [100, 106, 106.5, 107] },
  ].map((item) => ({
    symbol: item.symbol,
    ticker: item.ticker,
    bars: bars(item.symbol, window.windowStart, item.closes),
    stockByDate,
    fundingByHour: new Map<number, number>(),
  }));
  const result = runOffHoursAnalysis({
    symbols: inputs,
    windows: [window],
    tradingDates: dates,
    config: { ...TEST_CONFIG, maxPositions: 2, grossNotionalPct: 1 },
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });

  assert.deepEqual(result.trades.map((trade) => trade.ticker).sort(), ['A', 'B']);
  assert.deepEqual(result.trades.map((trade) => trade.entryRank).sort(), [1, 2]);
  assert.ok(result.trades.every((trade) => trade.entryScorePct > 0));
  assert.equal(result.portfolioDiagnostics.maxConcurrentPositions, 2);
  assert.equal(result.portfolioDiagnostics.maxReservedGrossNotional, 30_000);
  assert.ok(!result.warnings.some((warning) => warning.includes('31 个标的同时满仓')));
});

test('组合毛敞口限制会收紧 Top-N 容量', () => {
  const dates = ['2026-08-06', '2026-08-07'];
  const window = buildOffHoursWindows(dates, 'full')[0]!;
  const stockByDate = stockMap([
    { tradeDate: '2026-08-06', open: 99, close: 100 },
    { tradeDate: '2026-08-07', open: 100, close: 100 },
  ]);
  const symbols = ['A', 'B', 'C'].map((ticker, index) => ({
    symbol: `xyz:${ticker}`,
    ticker,
    bars: bars(`xyz:${ticker}`, window.windowStart, [100, 108 - index, 108 - index, 108 - index]),
    stockByDate,
    fundingByHour: new Map<number, number>(),
  }));
  const result = runOffHoursAnalysis({
    symbols,
    windows: [window],
    tradingDates: dates,
    config: { ...TEST_CONFIG, maxPositions: 5, grossNotionalPct: 0.3 },
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.equal(result.trades.length, 2);
  assert.equal(result.portfolioDiagnostics.maxConcurrentPositions, 2);
  assert.ok(result.portfolioDiagnostics.maxReservedGrossNotional <= result.portfolioDiagnostics.grossNotionalLimit);
});

test('已有持仓退出后，截面会把空出的名额给下一候选', () => {
  const dates = ['2026-08-06', '2026-08-07'];
  const window = buildOffHoursWindows(dates, 'full')[0]!;
  const stockByDate = stockMap([
    { tradeDate: '2026-08-06', open: 99, close: 100 },
    { tradeDate: '2026-08-07', open: 100, close: 100 },
  ]);
  const result = runOffHoursAnalysis({
    symbols: [
      { symbol: 'xyz:A', ticker: 'A', bars: bars('xyz:A', window.windowStart, [100, 108, 110, 110]), stockByDate, fundingByHour: new Map() },
      { symbol: 'xyz:B', ticker: 'B', bars: bars('xyz:B', window.windowStart, [100, 107, 107, 107]), stockByDate, fundingByHour: new Map() },
    ],
    windows: [window],
    tradingDates: dates,
    config: { ...TEST_CONFIG, maxPositions: 1, takeProfit: 0.015 },
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.deepEqual(result.trades.map((trade) => trade.ticker), ['A', 'B']);
  assert.equal(result.trades[0]!.exitReason, 'take_profit');
  assert.equal(result.portfolioDiagnostics.maxConcurrentPositions, 1);
});

test('错位 bar 时间轴下 Top-N 仍不允许实际持仓重叠', () => {
  const dates = ['2026-08-06', '2026-08-07'];
  const window = buildOffHoursWindows(dates, 'full')[0]!;
  const stockByDate = stockMap([
    { tradeDate: '2026-08-06', open: 99, close: 100 },
    { tradeDate: '2026-08-07', open: 100, close: 100 },
  ]);
  const result = runOffHoursAnalysis({
    symbols: [
      { symbol: 'xyz:A', ticker: 'A', bars: bars('xyz:A', window.windowStart, [108, 108, 108, 108]), stockByDate, fundingByHour: new Map() },
      { symbol: 'xyz:B', ticker: 'B', bars: bars('xyz:B', window.windowStart + BAR_MS, [107, 107, 107]), stockByDate, fundingByHour: new Map() },
    ],
    windows: [window],
    tradingDates: dates,
    config: { ...TEST_CONFIG, maxPositions: 1 },
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.deepEqual(result.trades.map((trade) => trade.ticker), ['A']);
  assert.equal(result.portfolioDiagnostics.maxConcurrentPositions, 1);
});

test('引擎：同一份数据得到相同 datasetVersion，数据变化则版本变化', () => {
  const dates = ['2026-08-06', '2026-08-07'];
  const windows = buildOffHoursWindows(dates, 'full');
  const stockByDate = stockMap([
    { tradeDate: '2026-08-06', open: 99, close: 100 },
    { tradeDate: '2026-08-07', open: 101, close: 102 },
  ]);
  const build = (closes: number[]) => runOffHoursAnalysis({
    symbols: [{ symbol: 'xyz:X', ticker: 'X', bars: bars('xyz:X', windows[0]!.windowStart, closes), stockByDate, fundingByHour: new Map() }],
    windows,
    tradingDates: dates,
    config: TEST_CONFIG,
    windowStart: windows[0]!.windowStart,
    windowEnd: windows[0]!.windowEnd,
    minCoverage: 0,
    mismatchLimit: 0.02,
  });
  assert.equal(build([100, 101]).datasetVersion, build([100, 101]).datasetVersion);
  assert.notEqual(build([100, 101]).datasetVersion, build([100, 101, 102]).datasetVersion);
});

// ---------------------------------------------------------------------------
// 路由挂载
// ---------------------------------------------------------------------------

test('休市偏离路由已挂载，目录与默认参数可读', async () => {
  const dbPath = join(tmpdir(), `hyperarbitrary-offhours-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  process.env.DATABASE_PATH = dbPath;
  process.env.PAPER_TRADING_ENABLED = 'false';
  const { createApp, createServices } = await import('../backend/src/app.js');
  const services = createServices();
  const server = createApp(services).listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const catalog = await fetch(`${base}/api/offhours/symbols`);
    assert.equal(catalog.status, 200);
    const rows = await catalog.json() as Array<{ symbol: string; quoteCode: string }>;
    assert.ok(rows.some((row) => row.symbol === 'xyz:NVDA' && row.quoteCode === 'usNVDA.OQ'));

    const defaults = await fetch(`${base}/api/offhours/config/default`);
    assert.equal(defaults.status, 200);
    const defaultConfig = await defaults.json() as OffHoursConfig;
    assert.equal(defaultConfig.windowMode, 'full');
    assert.equal(defaultConfig.windowStartEt, '16:00');
    assert.equal(defaultConfig.windowEndEt, '09:30');
    assert.equal(defaultConfig.maxPositions, 5);
    assert.equal(defaultConfig.grossNotionalPct, 1);
    assert.equal(defaultConfig.takeProfit, 0.02);
    assert.equal(defaultConfig.stopLoss, 0.015);
    assert.equal(defaultConfig.maxHoldBars, 48);

    assert.equal((await fetch(`${base}/api/offhours/runs/latest`)).status, 200);
    assert.equal((await fetch(`${base}/api/offhours/runs/does-not-exist`)).status, 404);
    assert.equal((await fetch(`${base}/api/offhours/optimization/runs/latest`)).status, 200);
    assert.equal((await fetch(`${base}/api/offhours/optimization/runs/does-not-exist`)).status, 404);
  } finally {
    server.close();
    services.database.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { unlinkSync(dbPath + suffix); } catch { /* already gone */ }
    }
  }
});
