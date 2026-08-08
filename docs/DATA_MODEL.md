# HyperArbitrary 数据模型

## 1. 数据流

```text
metaAndAssetCtxs
  -> markets / market_snapshots / asset_context_snapshots / market_rankings

candleSnapshot(interval=5m)  -> candles
candleSnapshot(interval=1d)  -> daily_candles
fundingHistory               -> funding_rates

candles + funding_rates
  -> MarketFrame / BacktestContext
  -> Lead-Lag research
  -> static portfolio backtest
  -> dynamic walk-forward backtest
  -> Paper Trading
```

`metaAndAssetCtxs` 必须作为一次请求解析，因为 `universe` 与 `assetCtxs` 只按数组下标对齐。拆成两次请求会在上架或下架期间产生静默错配。

## 2. Schema 版本

当前 `SCHEMA_VERSION = 16`。启动时优先要求完全匹配；从 v15 到 v16 仅允许轻量原地迁移（`CREATE TABLE IF NOT EXISTS` 新增联合优化明细表，不改既有表结构），更旧版本仍拒绝启动并要求显式重建。

5m candle 已是独立的当前表结构：

```text
PRIMARY KEY (symbol, timestamp)
INDEX candles_symbol_time_idx (symbol, timestamp)
```

不存在其他周期的兼容行或 `interval` 兼容列；1d candle 始终写入独立 `daily_candles`。

## 3. 市场快照

### `markets`

保存合约元数据：`symbol`、市场类型、数量精度、最大杠杆、保证金表、下架和 only-isolated 状态。

### `market_snapshots`

保存一次市场快照的时间、来源、universe hash、全量市场数和实际排行数量。

### `asset_context_snapshots`

按 `(snapshot_id, symbol)` 保存 `markPx`、`midPx`、oracle、当前 funding、open interest、`dayNtlVlm` 和 `impactPxs` 等实时上下文。历史 impact 深度只能从项目开始持续采集，不能由 candle 重建。

### `market_rankings`

按快照保存 `dayNtlVlm` Top 50 的 symbol、rank、mark price 和 impact spread。rank 只表示排序，不代表已经通过执行成本检查。

## 4. 5m Candles

### `candles`

| 字段 | 说明 |
| --- | --- |
| `symbol` | Hyperliquid 合约名 |
| `timestamp` | bar 开始时间，UTC 毫秒 |
| `close_timestamp` | bar 结束时间，用于排除未收盘 bar |
| `open/high/low/close` | OHLC |
| `volume` | 基础资产成交量 |
| `estimated_notional_volume` | `volume * (high + low + close) / 3` 的估算名义成交额 |
| `source` | 默认 `hyperliquid-candle` |

写入使用 `(symbol, timestamp)` 幂等 upsert。查询区间统一为 `[startTime, endTime)`，并按 `close_timestamp <= dataCutoff` 排除形成中的 bar。

研究、信号与交易的 Hyperliquid candle 请求固定使用 `5m`。官方只保留最近 5000 根，回补器一次请求该窗口并复用 upsert；请求更早时间不会得到额外历史。

## 5. Daily Candles 与 as-of 成交额

### `daily_candles`

`daily_candles` 按 `(symbol, timestamp)` 保存 Hyperliquid `interval = '1d'` 的 UTC 自然日 OHLCV。日 K 与 `candles` 分表，避免市场池排名数据进入 5m 覆盖率、研究和交易时间轴。

每个 UTC 00:00 决策点只读取前一个完整 UTC 日的行，并使用：

```text
estimated_notional_volume = volume * (high + low + close) / 3
```

按估算成交额降序、symbol 升序确定 Top 50。形成中的当日日 K 不可进入排名；该结果是日 K 派生估算值，不等同于实时 API 的滚动 `dayNtlVlm`。动态回补先为全量已知市场下载日 K，再只为各日 Top 50 的并集下载 5m。

## 6. Funding

### `funding_rates`

按 `(symbol, timestamp)` 保存逐小时 `funding_rate`。Hyperliquid 返回时间可能有毫秒抖动，写入时归一到 UTC 小时桶并合并同小时观测。

5m candle 不改变资金费率结算频率：回测和 Paper Trading 只在 UTC 整点处理一次。双腿任一小时样本缺失时不回填当前值，也不推进该持仓的 `funding_settled_through`。

## 7. 研究与回测运行

### `research_runs` / `backtest_runs`

两张表保存异步任务的 `status`、`progress`、`stage`、`error`、配置 JSON、结果 JSON、`data_cutoff`、`dataset_version`、`strategy_version` 和 cache key。`latest` API 只返回最近一次 completed 且结果非空的任务，运行中或失败任务不会遮蔽上一次成功结果。

研究结果 JSON 包含：

- Top 50 中的无序组合数 `C(N,2)`；
- pair axis 建成/排除数量与共同样本诊断；
- 每 fold 的 `C(N,2) * 2 * maxLagBars` 假设和统计漏斗；
- 连续评分排行、`validated/provisional/observed` 状态、方向和插值 lag；
- 数据、策略、特征引擎、趋势版本和随机种子。

### `optimization_runs` 相关表

`optimization_runs`、`optimization_trials` 和 `optimization_sensitivity` 保存交易-only 与联合寻优任务、试验结果、缓存命中和逐轴敏感度。

联合模式额外使用：

- `optimization_research_candidates`：研究候选配置、廉价分/稳健分、配对摘要与淘汰原因；
- `optimization_fold_results`：候选 × trial × fold 的验证指标；
- `optimization_cost_scenarios`：0/2/5 bps 成本压力结果。

worker 不共享 `DatabaseSync` 句柄，结果由主线程落库。服务重启时遗留 `running` 任务会被明确标记失败，不自动半截恢复。

## 8. 动态 Walk-Forward

`walk_forward_backtest_runs`、`daily_market_universes` 和 `daily_pair_rankings` 保存：

- 每个决策时点的 as-of 市场池、来源和覆盖率；
- 当日研究 run 与 Top-N selection 的生效区间；
- 交易所对应的 selection id、rank、research run 和 universe id；
- `walk_forward_backtest_runs.result_json` 中的完整动态组合结果，包括权益、交易、信号评估/触发/跳过/开平仓计数和 selection 归因。

selection 只能在 `effectiveFrom` 之后开仓，不能把后来发现的配对回填到更早 bar。

## 9. Paper Trading

- `paper_accounts`：现金、权益累计项、状态和配置。
- `paper_positions`：一行保存一个配对的两腿、保证金、funding 水位和 sigma TP/SL。
- `paper_orders`：`(account_id, bar_timestamp, pair_key)` 唯一，保证同一 5m bar 幂等。
- `paper_trades`：开平仓、两腿价格、手续费、滑点、funding、PnL 和退出原因。
- `paper_equity_snapshots`：每个已评估 5m bar 的账户权益。

服务重启后账户和开放持仓从 SQLite 恢复；没有账户时调度器不会创建订单状态。

## 10. 覆盖率与可复现性

`GET /api/data/coverage` 按 5m 自然网格检查每个 symbol 的缺口、首尾时间和已收盘 bar。数据完整时根据明确排序后的行生成 `datasetVersion`；数据、截止时间或算法版本变化都会隔离缓存。

每次正式研究和回测至少记录：

- `dataCutoff`
- `datasetVersion`
- `strategyVersion`
- `featureEngineVersion`
- `trendConfigVersion`
- 完整配置和随机种子

所有数据库时间使用 UTC 毫秒，展示层再转换为本地时区。

## 11. 并发约束

SQLite 连接使用 WAL、`synchronous = NORMAL`、外键和 busy timeout。写事务使用 `BEGIN IMMEDIATE`，避免多写者从读事务升级时直接触发 `SQLITE_BUSY`。worker thread 必须创建自己的数据库连接或只接收可序列化数据，不能跨线程传递 `node:sqlite` 句柄。
