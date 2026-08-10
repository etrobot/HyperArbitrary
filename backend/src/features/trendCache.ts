/**
 * 趋势 Profile 的内存缓存。
 *
 * 寻优过程中同一 (symbol, timestamp) 会被反复评估，但趋势只依赖截至该时刻
 * 的 bar 快照，因此可安全按版本缓存，避免重复计算（§8.4）。
 */
import { TREND_CONFIG_VERSION } from '../../../shared/constants.js';
import type { CandleBar, FundingBar, TrendProfile } from '../../../shared/types.js';
import { buildTrendProfile } from './trend.js';

interface CacheKey {
  symbol: string;
  timestamp: number;
  version: string;
}

export class TrendCache {
  private readonly entries = new Map<string, TrendProfile>();
  private readonly lru: string[] = [];

  constructor(private readonly maxEntries = 40_000) {}

  private keyOf(key: CacheKey): string {
    return `${key.symbol}\u0000${key.timestamp}\u0000${key.version}`;
  }

  touch(key: string): void {
    const index = this.lru.indexOf(key);
    if (index >= 0) this.lru.splice(index, 1);
    this.lru.push(key);
    if (this.lru.length > this.maxEntries) {
      const dropped = this.lru.shift();
      if (dropped !== undefined) this.entries.delete(dropped);
    }
  }

  /** 读取或计算一个时点的趋势 Profile。`bars` 必须已按该时点截断。 */
  profile(symbol: string, timestamp: number, bars: CandleBar[], funding?: FundingBar[], dailyBars?: CandleBar[]): TrendProfile {
    const key = this.keyOf({ symbol, timestamp, version: TREND_CONFIG_VERSION });
    const cached = this.entries.get(key);
    if (cached) {
      this.touch(key);
      return cached;
    }
    const profile = buildTrendProfile({ symbol, timestamp, bars, funding, dailyBars });
    this.entries.set(key, profile);
    this.touch(key);
    return profile;
  }

  clear(): void {
    this.entries.clear();
    this.lru.length = 0;
  }
}
