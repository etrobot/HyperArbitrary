import { DEFAULT_MARKET_LIMIT } from '../../../shared/constants.js';
import type { MarketRankingSnapshot } from '../../../shared/types.js';
import type { MarketRepository } from '../repositories/markets.js';
import { buildTopVolumeRankings } from './ranking.js';
import type { HyperliquidClient } from './hyperliquid.js';

export class MarketDataService {
  private refreshPromise: Promise<MarketRankingSnapshot> | null = null;

  constructor(
    private readonly hyperliquid: HyperliquidClient,
    private readonly repository: MarketRepository,
    private readonly snapshotTtlMs: number,
  ) {}

  async rankings(forceRefresh = false): Promise<MarketRankingSnapshot> {
    const latest = this.repository.latestSnapshot();
    const latestAt = latest ? Date.parse(latest.capturedAt) : Number.NaN;
    const stale = !Number.isFinite(latestAt) || Date.now() - latestAt >= this.snapshotTtlMs;
    if (!forceRefresh && latest && !stale) return latest;
    try {
      return await this.refresh();
    } catch (error) {
      // 刷新失败时保留上一份快照，由调用方通过 capturedAt 判断数据新鲜度
      if (latest) return latest;
      throw error;
    }
  }

  private async refresh(): Promise<MarketRankingSnapshot> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.fetchAndStore().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async fetchAndStore(): Promise<MarketRankingSnapshot> {
    const { markets, contexts } = await this.hyperliquid.allMetaAndAssetCtxs();
    const rankings = buildTopVolumeRankings({
      markets,
      contexts,
      limit: DEFAULT_MARKET_LIMIT,
    });
    return this.repository.saveSnapshot({ markets, contexts, rankings });
  }
}
