import { DEFAULT_MARKET_LIMIT } from '../../../shared/constants.js';
import type { MarketRankingSnapshot } from '../../../shared/types.js';
import type { MarketRepository } from '../repositories/markets.js';
import { buildTopVolumeRankings, type RankingFilters } from './ranking.js';
import type { HyperliquidClient } from './hyperliquid.js';

export class MarketDataService {
  private refreshPromise: Promise<MarketRankingSnapshot> | null = null;

  constructor(
    private readonly hyperliquid: HyperliquidClient,
    private readonly repository: MarketRepository,
    private readonly snapshotTtlMs: number,
    private readonly filters: Partial<RankingFilters> = {},
  ) {}

  async rankings(forceRefresh = false): Promise<MarketRankingSnapshot> {
    const latest = this.repository.latestSnapshot();
    const latestAt = latest ? Date.parse(latest.capturedAt) : Number.NaN;
    const stale = !Number.isFinite(latestAt) || Date.now() - latestAt >= this.snapshotTtlMs;
    // 旧版本快照可能只保存了过滤后的 8~25 个市场；在 Top 50 规则切换后，
    // 即使 TTL 尚未到期也必须重新抓取，避免研究继续使用旧的窄样本。
    const expectedCount = latest ? Math.min(DEFAULT_MARKET_LIMIT, latest.universeCount) : DEFAULT_MARKET_LIMIT;
    const hasTopVolumeShape = Boolean(latest && latest.rankings.length >= expectedCount);
    if (!forceRefresh && latest && !stale && hasTopVolumeShape) return latest;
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
      // 研究与前端排行固定使用成交额 Top 50；门槛参数只保留给旧的
      // buildVolumeRankings 执行池函数，不得缩小研究样本。
      limit: DEFAULT_MARKET_LIMIT,
    });
    return this.repository.saveSnapshot({ markets, contexts, rankings });
  }
}
