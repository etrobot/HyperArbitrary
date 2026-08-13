/**
 * 美股交易日历与休市窗口。
 *
 * 不硬编码假日表：腾讯日 K 里出现过的日期就是交易日，周末与假日自然缺失。
 * 相邻两个交易日之间的间隔即一个休市段，跨周末/假日的长休市自动合并成一段。
 *
 * 时区换算只依赖 `Intl`，不引入时区库：先用 naive UTC 猜一次偏移，再用猜测
 * 结果所在时刻的偏移校正一次，DST 切换日也能收敛（切换发生在美东 02:00，
 * 而本模块只解析 04:00 / 09:30 / 16:00 / 20:00 这几个时刻）。
 */
import {
  BAR_MS,
  OFFHOURS_WINDOW_PRESETS,
  US_REGULAR_CLOSE_ET,
} from '../../../shared/constants.js';
import type { OffHoursWindowMode } from '../../../shared/types.js';

const ET_TIME_ZONE = 'America/New_York';

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: ET_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export interface EtParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface EtClock {
  hour: number;
  minute: number;
}

export function etParts(timestamp: number): EtParts {
  const parts = ET_FORMATTER.formatToParts(new Date(timestamp));
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(`无法解析美东时间字段 ${type}`);
    return parsed;
  };
  // Intl 在 hour12:false 下会把午夜格式化成 24，归一到 0 以免日期回退。
  const hour = read('hour') % 24;
  return { year: read('year'), month: read('month'), day: read('day'), hour, minute: read('minute'), second: read('second') };
}

/** 该时刻美东相对 UTC 的偏移（毫秒，夏令时 -4h、冬令时 -5h）。 */
function etOffsetMs(timestamp: number): number {
  const parts = etParts(timestamp);
  const asIfUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asIfUtc - timestamp;
}

/** 美东壁钟时间 → UTC 毫秒时间戳。 */
export function etWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const firstGuess = naive - etOffsetMs(naive);
  return naive - etOffsetMs(firstGuess);
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseTradeDate(tradeDate: string): { year: number; month: number; day: number } | null {
  const matched = DATE_PATTERN.exec(tradeDate);
  if (!matched) return null;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/** 某个交易日的美东壁钟时刻对应的 UTC 时间戳。 */
export function tradeDateTimeUtc(tradeDate: string, clock: { hour: number; minute: number }): number {
  const parsed = parseTradeDate(tradeDate);
  if (!parsed) throw new Error(`无效交易日：${tradeDate}`);
  return etWallClockToUtc(parsed.year, parsed.month, parsed.day, clock.hour, clock.minute);
}

const ET_CLOCK_PATTERN = /^(\d{1,2}):(\d{2})$/;

/** 解析美东壁钟参数；返回值同时完成 `H:mm` → `HH:mm` 所需的数值校验。 */
export function parseEtClock(value: string): EtClock | null {
  const matched = ET_CLOCK_PATTERN.exec(value.trim());
  if (!matched) return null;
  const hour = Number(matched[1]);
  const minute = Number(matched[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

export function formatEtClock(clock: EtClock): string {
  return `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
}

/** 给定时刻所处的美东日期（YYYY-MM-DD）。 */
export function etDateString(timestamp: number): string {
  const parts = etParts(timestamp);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** 常规时段是否已经收盘；用来剔除仍在变动的当日 K 线。 */
export function isTradingDayComplete(tradeDate: string, now: number): boolean {
  return tradeDateTimeUtc(tradeDate, US_REGULAR_CLOSE_ET) <= now;
}

export interface OffHoursWindow {
  /** 参照价所属交易日 */
  sessionDate: string;
  /** 休市结束后开盘的交易日 */
  nextTradeDate: string;
  windowStart: number;
  windowEnd: number;
  /** 正股收盘时刻（用于参照价一致性护栏），始终是 sessionDate 的 16:00 ET */
  sessionCloseAt: number;
  expectedBars: number;
}

export interface OffHoursWindowTimes {
  startEt: string;
  endEt: string;
}

function windowClocks(window: OffHoursWindowTimes | Exclude<OffHoursWindowMode, 'custom'>): { start: EtClock; end: EtClock } {
  const times = typeof window === 'string' ? OFFHOURS_WINDOW_PRESETS[window] : window;
  const start = parseEtClock(times.startEt);
  const end = parseEtClock(times.endEt);
  if (!start || !end) throw new Error(`无效休市交易时段：${times.startEt} → ${times.endEt} ET`);
  return { start, end };
}

/**
 * 由已排序的交易日列表构造休市段。
 * 交易日之间相隔多远都只产生一段（周末与假日合并），因为整段时间正股都不交易。
 */
export function buildOffHoursWindows(
  tradingDates: string[],
  window: OffHoursWindowTimes | Exclude<OffHoursWindowMode, 'custom'>,
): OffHoursWindow[] {
  const clocks = windowClocks(window);
  const ordered = [...new Set(tradingDates)].filter((date) => parseTradeDate(date) !== null).sort();
  const windows: OffHoursWindow[] = [];
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    const sessionDate = ordered[index]!;
    const nextTradeDate = ordered[index + 1]!;
    const windowStart = tradeDateTimeUtc(sessionDate, clocks.start);
    const windowEnd = tradeDateTimeUtc(nextTradeDate, clocks.end);
    if (windowEnd <= windowStart) continue;
    windows.push({
      sessionDate,
      nextTradeDate,
      windowStart,
      windowEnd,
      sessionCloseAt: tradeDateTimeUtc(sessionDate, US_REGULAR_CLOSE_ET),
      expectedBars: Math.round((windowEnd - windowStart) / BAR_MS),
    });
  }
  return windows;
}
