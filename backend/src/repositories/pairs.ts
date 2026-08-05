import { randomUUID } from 'node:crypto';

import type { ResearchConfig, ResearchResult } from '../../../shared/types.js';
import type { DatabaseClient } from '../db/client.js';

interface RunRow {
  id: string;
  created_at: number;
  config_json: string;
  result_json: string;
}

/**
 * 研究运行的持久化。
 *
 * 模拟交易每小时都要一份可交易配对集合，但一次 Top 50 扫描包含
 * `N * (N-1) * maxLagBars` 个假设和置换检验，按小时重跑既慢又没有意义
 * （1h 级关系不会每小时变化）。这里把最近一次结果落到 `research_runs`，
 * 由调用方用 TTL 决定何时重扫。
 *
 * 首版只保存 run 级别的结果 JSON；`pair_rankings` 明细表留给后续阶段。
 */
export class ResearchRunRepository {
  constructor(private readonly database: DatabaseClient) {}

  save(config: ResearchConfig, result: ResearchResult): string {
    const id = randomUUID();
    this.database.db.prepare(`
      INSERT INTO research_runs (id, created_at, config_json, result_json)
      VALUES (?, ?, ?, ?)
    `).run(id, Date.now(), JSON.stringify(config), JSON.stringify(result));
    return id;
  }

  /** 返回不超过 `maxAgeMs` 的最近一次结果；过期或没有记录时返回 null。 */
  latest(maxAgeMs?: number): { id: string; createdAt: number; result: ResearchResult } | null {
    const row = this.database.db
      .prepare('SELECT * FROM research_runs ORDER BY created_at DESC LIMIT 1')
      .get() as RunRow | undefined;
    if (!row) return null;
    if (maxAgeMs !== undefined && Date.now() - row.created_at > maxAgeMs) return null;
    try {
      return {
        id: row.id,
        createdAt: row.created_at,
        result: JSON.parse(row.result_json) as ResearchResult,
      };
    } catch {
      // 结果 JSON 损坏时当作没有缓存，让调用方重新扫描。
      return null;
    }
  }

  /** 只保留最近 `keep` 次运行，避免结果 JSON 无限增长。 */
  prune(keep = 20): number {
    const result = this.database.db.prepare(`
      DELETE FROM research_runs WHERE id NOT IN (
        SELECT id FROM research_runs ORDER BY created_at DESC LIMIT ?
      )
    `).run(keep);
    return Number(result.changes ?? 0);
  }
}
