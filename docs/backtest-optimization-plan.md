# 历史每日配对排行回测优化计划

## 1. 问题结论

当前页面提示用户：

```text
先从研究结果选择配对
回到 Lead-Lag Lab，在配对排行中点击 BACKTEST
```

这不是目标策略应有的回测入口。当前链路实际表达的是：

```text
用今天的数据完成一次研究
  -> 选中今天排行中的一个或一组配对
  -> 把这组静态配对放回整段历史行情中回测
```

正确目标应是：

```text
对历史每个交易日，仅使用当时已经收盘的数据
  -> 重建当日可研究市场池
  -> 运行截至当日的滚动研究
  -> 取得当日排行靠前且通过统计检验的配对
  -> 从下一根 1h K 线开始作为可交易候选
  -> 次日重新研究、重新排行并更新候选池
  -> 在整个区间内用共享资金账户执行回测
```

因此，本计划不是继续优化“选中单配对后回测”，而是新增一个真正的 **历史每日动态选股式配对回测（daily walk-forward pair selection backtest）**。

## 2. 当前实现为什么不符合目标

### 2.1 当前研究结果是单一截止时点

`backend/src/services/pipelineManager.ts` 在一次 pipeline 中固定一个 `endTime`，只运行一次滚动研究，随后把 `research.pairs` 交给：

- 每个候选的单配对回测；
- 全部候选的组合回测。

这能回答“今天发现的配对过去表现怎样”，不能回答“过去每一天，当时系统会选出什么配对并如何交易”。

### 2.2 当前组合回测的候选池在整个历史区间内不变

`backend/src/backtest/portfolioEngine.ts` 接收固定的 `pairs: PairResearchResult[]`。引擎启动时一次性建立 `PairRuntime`，之后每根 bar 都从同一组配对中寻找信号。

虽然引擎已经做到：

- 当前 bar 产生信号；
- 下一根 bar 开盘成交；
- 先平仓、后开仓；
- 共享现金和敞口约束；
- 逐小时 funding；

但它没有“某日使用某日配对排行”的时间维度。

### 2.3 当前配对参数可能引用回测后段数据

静态 `PairResearchResult` 中的以下字段都来自单次研究截止时点：

- `lagBars`；
- `relationSign`；
- `score`；
- `validationLagEdge`；
- `trendAdjustment`；
- 稳定性字段。

把它们直接用于截止时点之前的整段回测，相当于让早期交易提前知道后期研究结论。即使交易信号本身只使用上一根 bar，也仍然存在配对选择和模型参数层面的未来数据泄漏。

### 2.4 当前市场池也是当前快照固定回溯

现有 pipeline 锁定一次当前 `Top 50` 市场快照，并在整个研究和回测中使用。`docs/STRATEGY.md` 已明确将其标注为首版幸存者偏差口径。

历史每日配对排行要成立，原则上还必须重建历史每日市场池。否则只是：

```text
历史每日研究 + 今天仍在 Top 50 的市场
```

仍会遗漏历史上活跃、后来退出 Top 50 或下架的市场。

### 2.5 已有快照不能自动等价为完整的历史每日快照

数据库已有：

- `market_snapshots`；
- `market_rankings`；
- `asset_context_snapshots`。

但这些记录由应用实际刷新时产生，不能假定每个历史日都有完整快照。当前 `MarketRepository` 也只有读取最新快照和按 id 读取快照的能力，没有“按时点取最近且满足新鲜度要求的快照”的历史回测接口。

历史缺失日不能静默使用今天的 `dayNtlVlm`，也不能用未来某天的快照倒填。

### 2.6 当前 BACKTEST 页面与所选配对没有结果绑定

当前前端还有一个容易误判的断层：

- `PairRankingTable` 的 `BACKTEST` 只调用 `openBacktest()`，保存所选配对并切换页面；
- `BacktestPage` 本身不创建新的回测任务；
- 页面接收的 `result` 来自 `pipeline.result.portfolioBacktest`，是全部成功候选的组合结果；
- pipeline 已经保存的 `pairBacktests[].result` 没有绑定到该页面展示；
- `BacktestControls` 修改参数也不会触发重新回测。

因此当前页面虽然显示 `SELECTED PAIR`，图表结果却不一定属于该配对。这是独立于“历史每日动态排行”的现有展示错误。后续改造时应直接把主页面切换为动态策略回测；若保留单配对诊断，则必须显式读取对应 `pairBacktests` 结果或创建单配对任务，不能继续展示组合结果。

### 2.7 研究结果虽已按 run 持久化，但不能按历史日查询

当前 `research_runs`、`backtest_runs` 和 `pipeline_runs` 能按已知 run id 读取结果，研究结果中也包含 `data_cutoff`。但目前没有：

- 独立的每日配对排行明细表；
- 按 `decisionTime` / `dataCutoff` 列出研究结果的仓储接口；
- 历史市场快照列表接口；
- 前端历史日期或历史 run 选择器。

所以不能把已有 run 级 JSON 当成已经具备“历史每天排行”。正式实现仍需按日期生成、索引并持久化 selection schedule。

## 3. 目标与非目标

### 3.1 本次目标

1. 回测区间内按 UTC 日频重新研究和排行配对。
2. 每次研究严格限制为 `decisionTime` 前已收盘的数据。
3. 当日选择结果最早从下一根 1h K 线开始生效。
4. 组合回测每个时点只允许从当时有效的候选池开新仓。
5. 被新排行移出的配对停止开新仓，已有仓位按原入场参数继续管理至正常退出。
6. 保存每日市场池、研究输入、配对排行和生效时间，结果可审计、可复现。
7. 前端 BACKTEST 的主要语义改为历史每日动态排行回测。
8. 保留单配对静态回测作为诊断工具，但不能再冒充主策略回测。

### 3.2 明确非目标

- 不降低 FDR、置换检验、验证窗或跨 fold 稳定性门槛来保证每天都有配对。
- 不根据回测收益反向选择每天的配对。
- 不使用独立 test 窗指标参与当日配对排序。
- 不用当前 `impactPxs` 伪造历史盘口滑点。
- 不在历史市场数据不完整时静默退化到当前 Top 50。
- 不强制每天必须换仓；日频更新的是“允许开仓的候选池”，不是无条件日内清仓。
- 不删除现有单配对回测、组合资金、费用、funding 和风险约束逻辑。

## 4. 严格的时点定义

### 4.1 日频决策时点

首版固定使用 UTC 日界线，避免浏览器时区和夏令时影响：

```text
decisionTime(D) = D 日 00:00:00 UTC
effectiveFrom(D) = decisionTime(D) 后第一根可成交 1h bar 的开盘
effectiveUntil(D) = 下一份有效排行的 effectiveFrom
```

若 `decisionTime` 对应的上一根 K 线尚未确认收盘，则该 K 线不能进入研究。

所有研究数据必须满足：

```text
bar.timestamp < decisionTime
bar.closeTimestamp <= decisionTime
```

不得把 `decisionTime` 当天之后的 bar 用于：

- 市场池构建；
- 特征计算；
- 配对发现；
- lag/sign/beta/sigma 估计；
- 趋势状态；
- 评分；
- 成本可交易性筛选。

### 4.2 信号与成交时序

每日排行在 `decisionTime` 生成后：

1. 排行仅决定后续允许参与信号竞争的配对；
2. 第一个交易信号仍由已收盘 1h bar 产生；
3. 订单仍在下一根 bar 开盘成交；
4. 不允许在生成排行的同一个收盘价成交。

### 4.3 排行失效与持仓处理

当配对在次日跌出 Top K：

- 不再允许新开仓；
- 已排队但尚未成交的订单在新候选池生效时取消；
- 已持仓不因掉榜立即强平；
- 已持仓继续使用入场时锁定的 `lag/sign/beta/sigma/TP/SL/maxHold`；
- 正常通过止盈、止损、超时或数据结束退出。

这样不会把每日换榜错误实现成高换手的强制调仓策略。

## 5. 历史每日市场池

### 5.1 正确性要求

每个 `decisionTime` 必须得到一个独立的历史市场池，且数据只能来自该时点之前。

建议支持三种明确标注的来源：

1. `official_asset_ctx_archive`
   - 对超过 Hyperliquid 最近 5000 根 1h bar 覆盖范围的历史日期，从公开镜像的汇总 7z 归档读取 1h Feather 行情；默认地址为 `https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z`；
   - 归档按需下载并在本地缓存，批量提取 `data/hyperliquid/futures/*-1h-futures.feather`；该路径不再请求 Hyperliquid requester-pays S3，也不发送 S3 付款请求头；
   - 对每个 `decisionTime` 只使用不晚于该时点的完整 24 根已收盘 1h K 线；
   - 按 `volume * ((high + low + close) / 3)` 汇总估算成交额并取 Top 50；该结果是 `candle_notional_24h` 口径，不能称为历史 `dayNtlVlm`；
   - 镜像是单个大文件，可能整体不可用或内部市场缺失，因此使用前必须先执行本节定义的覆盖验证。
   - 最近 5000 根 bar 以内直接使用 Hyperliquid API 回补并从本地 candle 计算，不触发归档下载；服务启动也不预下载归档。
2. `recorded_snapshot`
   - 使用不晚于 `decisionTime` 的最近市场快照；
   - 快照与决策时点距离必须小于配置的新鲜度上限；
   - 适合未来持续稳定采集后的正式回测。
3. `candle_notional_24h`
   - 对每个当时已上市市场，汇总 `decisionTime` 前 24 根已收盘 1h K 线的 `estimatedNotionalVolume`；
   - 降序取 Top 50；
   - 这是重建口径，必须在结果中标注为估算成交额，不能称为历史 `dayNtlVlm`。

禁止以下行为：

- 缺少历史快照时使用未来快照；
- 用当前 Top 50 覆盖整个历史区间而不报警；
- 将 candle 估算成交额与 API 的 `dayNtlVlm` 混成同一字段；
- 将上市前缺失历史视为 0 bar 后继续纳入研究。

### 5.2 数据前置条件

当前系统主要按当前 Top 50 回补行情，不一定拥有历史全市场数据。正式动态市场池回测前需要：

1. 获取回测区间内所有已知、曾上市的市场清单；
2. 为候选市场回补足够的 1h candles 和 funding；
3. 记录上市和下架可见区间；
4. 每个决策日检查市场池覆盖率；
5. 无法可靠重建的日期标记为 `unavailable`，不能伪造排行。

首版允许配置：

```text
marketUniverseMode:
  official_asset_ctx_archive
  recorded_snapshot
  candle_notional_24h
```

不建议提供无提示的 `current_top50` fallback。若为了对照实验保留该模式，结果必须带 `survivorBias = true` 和醒目警告。

### 5.3 历史快照仓储能力

`MarketRepository` 后续需要新增按时点查询能力。具体方法名在实现时按仓库约定确定，语义至少包括：

- 查找 `captured_at <= decisionTime` 的最近快照；
- 返回快照年龄；
- 按时间范围列出快照覆盖；
- 判断某日是否存在新鲜、完整的 Top 50；
- 不能只按最新快照或 snapshot id 查询。

### 5.4 历史 asset_ctx 归档验证方案

历史归档不能因为下载地址存在就直接接入正式回测。实现前先开发一个只读验证命令，输出机器可读 JSON 和结构化日志，不写入正式市场池表。

归档源配置：

```text
HYPERLIQUID_MARKET_ARCHIVE_URL=https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z
HYPERLIQUID_MARKET_ARCHIVE_PATH=data/hyperliquid_download-data.7z
HYPERLIQUID_MARKET_ARCHIVE_EXTRACT_PATH=data/hyperliquid-market-archive
```

程序只从该 URL 下载归档并在本地缓存；不得回退到 Hyperliquid S3，也不得为该归档添加 requester-pays 请求头。

#### 步骤 A：下载代表性样本

从计划回测区间选取至少以下日期：

- 区间开始、四分之一、中点、四分之三和结束日期；
- 已知高波动日期；
- 新市场集中上市或下架附近日期；
- 本地 `market_snapshots` 有记录、可以交叉对比的日期。

下载方式使用公开镜像的单体 7z 归档：

```text
https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z
```

验证工具应从本地缓存的 7z 目录中读取对应市场的 1h Feather 条目，按 `YYYYMMDD` 聚合完整 24 小时窗口，而不是为每个日期单独发起远程请求。

验证工具必须记录：

```text
requestedDate
archiveUrl
archiveEntry
downloadStatus
compressedBytes
decompressedBytes
contentHash
firstTimestamp
lastTimestamp
rowCount
symbolCount
parseErrorCount
```

下载失败必须区分 `not_found`、权限、网络、解压失败和格式错误，不能统一记为“无数据”。

#### 步骤 B：确认文件字段和时间粒度

先从真实样本确认以下内容，未确认前不在代码中猜字段名：

- 时间戳字段、单位和时区；
- symbol / coin 字段；
- `open` / `high` / `low` / `close` / `volume` 字段；
- 同一 symbol 每日有多少条记录；
- 排序是否稳定；
- native perp 与 HIP-3 symbol 的命名方式；
- 已下架市场是否仍出现在后续记录；
- 空值、重复行和异常数值的实际形式。

验证规则：

- 时间戳必须可转换为 UTC 且单 symbol 单调不减；
- OHLCV 数值必须有限，价格为正，`volume` 为非负数；
- 相同 symbol + timestamp 的重复记录必须统计，不能静默覆盖；
- 每个决策日必须能找到 `timestamp <= decisionTime` 的记录；
- 选中的记录不得超过最终确定的 `maxArchiveAgeMs`。

`maxArchiveAgeMs` 不先凭空固定。先统计相邻记录间隔的 p50、p95、p99 和最大值，再冻结阈值；正式运行时超过阈值的日期标记为归档不可用。

#### 步骤 C：与本地快照交叉验证

对本地已有 `market_snapshots` 的重叠时点：

1. 从历史归档取不晚于本地 `captured_at` 的最后完整 24h 窗口；
2. 分别按估算成交额排序；
3. 比较 Top 10、Top 20 和 Top 50 的成员重合率；
4. 比较共同 symbol 的排名差、估算成交额相对误差和时间差；
5. 输出差异最大的 symbol 和原始值。

若重合率异常，必须先排查：

- 归档时间选取错误；
- UTC 边界错误；
- native / HIP-3 市场集合不同；
- symbol 映射错误；
- 本地快照与归档记录相隔过久；
- Feather 的 OHLCV 字段或成交量口径发生变化。

不设“差不多就通过”的人工判断。验证工具需把统计值写入报告，项目确认阈值后再固化为自动测试。

#### 步骤 D：全区间覆盖审计

样本解析通过后，只扫描归档对象和元数据，生成整个回测区间的覆盖报告：

```text
requestedDays
archiveEntryDays
parseableDays
freshAtDecisionDays
missingDays
staleDays
invalidDays
coverageRatio
longestMissingStreak
```

同时输出逐日状态和原因。只有 `freshAtDecisionDays` 可以使用 `official_asset_ctx_archive`；文件存在但时点过旧不能算覆盖。

#### 步骤 E：小窗口影子回放

选择 7 至 14 个连续决策日，同时生成：

- 历史归档 Top 50；
- 本地快照 Top 50（若存在）；
- candle 估算 Top 50。

只比较市场池，不运行配对研究和交易。确认：

- 每日结果可重复；
- 修改未来文件不会改变过去日期；
- 同一输入的 universe hash 稳定；
- 来源切换有明确事件；
- 缺失日不会读取未来记录。

以上全部通过后，历史归档来源才能进入正式 walk-forward 回测。

### 5.5 Candle 估算验证方案

当前项目写入 candle 时的估算公式已经明确为：

```text
estimatedNotionalVolume = volume * ((high + low + close) / 3)
```

每日估算排名必须直接汇总已落库的 `estimatedNotionalVolume`，不要在市场池模块重新发明另一套公式。

对历史归档和 candle 同时可用的日期执行回归验证：

- 计算 Top 10、Top 20、Top 50 成员重合率；
- 计算共同 symbol 的排名差；
- 记录估算排名偏高和偏低最严重的市场；
- 按成交额分位观察误差，重点检查 Top 50 边界附近；
- 检查不足 24 根、重复 bar 和中间缺口；
- 检查晚上市市场是否因不完整窗口被错误抬高。

一个日期只有在以下条件均满足时才能使用 candle 估算：

- 候选市场清单是当时可见的，不是今天市场列表直接倒灌；
- 每个参与排序的市场有完整或达到明确门槛的前 24h 已收盘 bar；
- 24h 窗口没有使用 `decisionTime` 之后的数据；
- 覆盖率达到项目冻结的阈值；
- 结果明确标记 `estimated = true`。

验证后需要冻结 Top 50 重合率和覆盖率的最低标准。未达到标准的日期不能继续降级为“当前 Top 50”，只能标记 `unavailable`。

### 5.6 正式兜底策略

提供两种显式策略，调用方必须选择，不能隐式混用：

```text
fallbackPolicy:
  strict
  best_available
```

`strict`：

- 整个运行只使用请求指定的 `marketUniverseMode`；
- 该来源在某日缺失、过旧或验证失败时，该日状态为 `unavailable`；
- 适合正式统计结论和不同参数实验，避免中途切换数据口径。

`best_available`：

```text
official_asset_ctx_archive
  -> recorded_snapshot
  -> candle_notional_24h
  -> unavailable
```

规则：

- 每一级都必须先通过自身的新鲜度、完整性和字段验证；
- 只能读取 `decisionTime` 及之前的数据；
- 每日记录 `requestedSource`、`actualSource`、`fallbackReason` 和质量指标；
- 不允许使用未来快照；
- 不允许使用当前 `metaAndAssetCtxs` 回填历史；
- 不允许使用当前 Top 50 成员固定回溯；
- 不允许把 candle 估算值写成真实 `dayNtlVlm`；
- `best_available` 结果必须统计各来源占用天数，并添加“市场池口径混合”的 warning。

某日最终状态：

```text
ready       来源通过验证，成功生成 Top 50
degraded    使用了已验证的较低优先级来源
unavailable 所有来源均不可用，当日不产生新候选
invalid     数据存在但字段、时点或完整性验证失败
```

`invalid` 不能自动继续向下兜底，必须先暴露数据错误；只有明确的 `missing` 或 `stale` 才能按 `best_available` 进入下一来源，避免格式变化被误判成普通缺失。

### 5.7 市场池审计结果

每个决策日持久化：

```ts
interface HistoricalMarketUniverseAudit {
  decisionTime: number;
  requestedSource: 'official_asset_ctx_archive' | 'recorded_snapshot' | 'candle_notional_24h';
  actualSource: 'official_asset_ctx_archive' | 'recorded_snapshot' | 'candle_notional_24h' | null;
  status: 'ready' | 'degraded' | 'unavailable' | 'invalid';
  sourceTimestamp: number | null;
  sourceAgeMs: number | null;
  fallbackReason: string | null;
  candidateSymbolCount: number;
  rankedSymbolCount: number;
  coverageRatio: number;
  top50Hash: string | null;
  warnings: string[];
}
```

这是待实现类型。最终结果必须能按日期展示该审计记录，不能只返回一个总的 `survivorBias` 布尔值。

## 6. 每日 as-of 研究与排行

### 6.1 每日研究输入

对于每个 `decisionTime`：

1. 构建当日历史市场池；
2. 计算该研究配置需要的 `requiredResearchBars`；
3. 仅读取 `[researchStart, decisionTime)` 的已收盘 bar；
4. 执行 readiness 和 coverage；
5. 排除当日历史不足、已下架或数据断裂严重的市场；
6. 至少两个市场 ready 才运行研究；
7. 运行现有滚动研究逻辑；
8. 仅从通过训练、FDR、置换、验证和跨 fold 稳定性过滤的候选中排序；
9. 取前 `topPairsPerDay` 个作为次日有效候选。

### 6.2 排名规则

首版沿用研究分，不新增黑箱综合分：

1. `score` 降序；
2. `selectionRate` 降序；
3. `validationLagEdge` 降序；
4. `pairKey` 升序，保证确定性。

以下内容不得参与每日选择：

- 当日之后的收益；
- 当前回测累计收益；
- 独立 test 窗结果；
- 同一回测运行后续日期的配对表现；
- 为了使交易数变多而临时放宽阈值。

某日没有稳定候选是合法结果，该日候选池为空，不是任务失败。

### 6.3 每日配对快照

当前 `pairId = leader->follower:lag` 不足以标识每日变化。相同方向和 lag 在不同日期可能拥有不同分数、sign 稳定性和估计参数。

建议区分：

```ts
interface HistoricalPairSelection {
  selectionId: string;       // 唯一标识某日某次研究结果
  pairKey: string;           // leader->follower，跨日身份
  pairId: string;            // leader->follower:lag，兼容现有结果
  decisionTime: number;
  effectiveFrom: number;
  effectiveUntil: number;
  rank: number;
  pair: PairResearchResult;
  researchRunId: string;
  marketUniverseId: string;
}
```

这是待实现类型，不是当前已有接口。

### 6.4 研究缓存

每日研究计算量很大，缓存键必须至少包含：

```text
decisionTime
market universe id / hash
ready symbols
research config
rolling options
dataset version
research strategy version
feature engine version
trend config version
seed
```

数据不完整、`datasetVersion = null` 或市场池来源不可靠时不得命中正式缓存。

缓存只减少重复计算，不能跨 `decisionTime` 复用未来研究结果。

## 7. 动态候选池组合回测引擎

### 7.1 新输入模型

现有 `runPortfolioBacktest({ pairs, series, ... })` 使用静态 `pairs`。新引擎应接收按生效时间排序的候选池：

```ts
interface DailyPairSelectionSnapshot {
  decisionTime: number;
  effectiveFrom: number;
  effectiveUntil: number;
  marketUniverseId: string;
  researchRunId: string | null;
  status: 'ready' | 'empty' | 'unavailable' | 'failed';
  pairs: HistoricalPairSelection[];
  warnings: string[];
}
```

建议新增独立入口，例如“动态候选池组合回测”，复用现有资金与执行模块；不要让静态 `pairs` 参数同时表达两种不同语义。

### 7.2 每根 bar 的执行顺序

动态引擎每根 1h bar 按以下顺序执行：

1. 兑现上一根 bar 已排队且仍有效的订单；
2. 结算现有持仓 funding；
3. 检查并执行平仓；
4. 若有新的每日候选池在此时生效，切换 active selection；
5. 取消已掉榜配对的未成交排队订单；
6. 仅对 active selection 中未持仓的配对计算信号；
7. 按当日研究排名和当时趋势调整排序；
8. 应用成本地板、最大持仓、总名义和单标的敞口约束；
9. 将通过的订单排到下一根 bar 开盘；
10. 记录权益和审计事件。

### 7.3 特征不能跨时点

当前 `BacktestContext` 可以缓存全时间轴，但以下特征必须带 as-of 边界：

- beta；
- sigmaSpread；
- 信号波动率；
- 趋势特征；
- 成本预期；
- 配对研究参数。

新引擎不得在回测开始时用全区间计算一份 `PairRuntime` 后复用到底。建议：

- 按 `selectionId` 构建不可变 runtime；
- runtime 的所有统计特征只使用 `decisionTime` 之前的数据；
- runtime 缓存键包含 `selectionId + decisionTime + datasetVersion + feature config version`；
- 持仓在开仓时保存所用 runtime 参数；
- 后续每日同一 `pairKey` 重新入榜，也生成新的 selection runtime。

### 7.4 共享资金与配对竞争

每天 Top K 不是每天都开 K 个仓位。候选仍需出现 lead-lag shock 信号才参与开仓。

同一根 bar 多个配对触发时：

1. 使用当日锁定的研究 rank；
2. 可叠加当前时点趋势调整，但趋势只使用当前已收盘数据；
3. 同分按 `selectionId` 或稳定 pair key 排序；
4. 然后应用现有组合约束。

### 7.5 空排行和研究失败

必须区分：

- `empty`：研究正常完成，但无稳定候选；当日不允许新开仓；
- `unavailable`：历史市场池或 bar 覆盖不足；当日不交易并产生数据警告；
- `failed`：研究任务执行失败；默认当日不交易，任务最终至少 `partial_failed`。

不建议在新研究失败时自动延用昨日排行，因为这会引入额外策略语义。若未来需要 `carryForward`，必须作为显式配置，限制最大延用天数，并在结果中单独统计。

## 8. 任务编排与持久化

### 8.1 新任务不应复用当前 pipeline 的最终语义

当前 pipeline 适合：

```text
当前快照 -> 一次研究 -> 静态候选回测
```

历史每日动态回测需要：

```text
历史数据准备
  -> 构建每日决策日历
  -> 每日市场池
  -> 每日 readiness
  -> 每日 as-of 研究
  -> 每日 Top K 快照
  -> 动态组合回测
  -> 结果与审计
```

建议新增独立的 walk-forward backtest run，而不是继续把状态堆进 `PipelineRunView`。

### 8.2 建议的状态

```text
status:
  queued | running | completed | partial_failed | failed | cancelled

stage:
  planning
  data_readiness
  universe_build
  daily_research
  selection_schedule
  portfolio_backtest
  reporting
  completed
```

### 8.3 建议的持久化对象

建议新增以下逻辑实体，表名以实现时迁移为准：

1. `walk_forward_backtest_runs`
   - 请求、状态、进度、版本、数据边界、最终结果。
2. `daily_market_universes`
   - 决策时点、来源、Top 50、成交额口径、覆盖率和 hash。
3. `daily_pair_rankings`
   - 每日研究任务、候选排行、统计字段、生效区间。
4. `walk_forward_backtest_events`
   - 候选池切换、订单取消、开平仓和跳过原因。

每日配对排行不应只塞进一个超大的最终 JSON。需要能按日期查询、断点恢复，并避免服务重启后重跑已完成日期。

### 8.4 幂等与恢复

- 每日研究唯一键应覆盖 run、decisionTime 和完整 cache key。
- 已完成日期不重复创建研究任务。
- 服务重启后从首个未完成日期继续。
- 取消时终止正在运行的研究或回测 worker。
- 每完成一个日期就持久化结果，不能等全部日期完成后一次写入。
- 动态组合回测开始前必须冻结完整 selection schedule；运行中不能因新市场快照而变化。

## 9. API 与共享类型规划

以下均为待实现 API，不是当前已有接口：

```text
POST /api/walk-forward-backtest/runs
GET  /api/walk-forward-backtest/runs/:id
POST /api/walk-forward-backtest/runs/:id/cancel
GET  /api/walk-forward-backtest/runs/:id/selections
GET  /api/walk-forward-backtest/runs/:id/selections/:decisionTime
```

建议请求：

```ts
interface WalkForwardBacktestRequest {
  startTime: number;
  endTime: number;
  decisionTimeUtcHour: 0;
  rebalanceEveryDays: 1;
  topPairsPerDay: number;
  marketUniverseMode: 'official_asset_ctx_archive' | 'recorded_snapshot' | 'candle_notional_24h';
  fallbackPolicy: 'strict' | 'best_available';
  maxArchiveAgeMs?: number;
  maxSnapshotAgeMs?: number;
  researchConfig: Partial<ResearchConfig>;
  rollingOptions: {
    folds?: number;
    validationRatio?: number;
    rollStepBars?: number;
    minFoldsRatio?: number;
    trend?: boolean;
    seed?: number;
  };
  backtestConfig: Partial<PortfolioBacktestConfig>;
}
```

建议结果至少包含：

```ts
interface WalkForwardBacktestResult {
  metrics: PortfolioMetrics;
  equity: PortfolioEquityPoint[];
  trades: PortfolioTrade[];
  selections: DailyPairSelectionSnapshot[];
  pairContributions: PairContribution[];
  dailySelectionStats: {
    requestedDays: number;
    readyDays: number;
    emptyDays: number;
    unavailableDays: number;
    failedDays: number;
    uniquePairs: number;
    turnover: number;
  };
  skipReasons: Record<string, number>;
  warnings: string[];
  survivorBias: boolean;
  marketUniverseMode: string;
  datasetVersion: string | null;
  dataCutoff: number;
  researchStrategyVersion: string;
  backtestStrategyVersion: string;
  featureEngineVersion: string;
  trendConfigVersion: string;
}
```

共享类型放入 `shared/types.ts`，前后端不得各自复制一套状态字符串。

## 10. 前端交互调整

### 10.1 BACKTEST 主入口

Lead-Lag Lab 的主要 BACKTEST 行为改为：

```text
打开历史动态回测
  -> 设置回测起止日期、每日 Top K 和组合参数
  -> 启动 daily walk-forward backtest
```

不再要求先选中当前某个配对。

当前配对行上的 `BACKTEST` 应二选一：

1. 改名为 `INSPECT` / `PAIR DIAGNOSTIC`，保留静态单配对诊断；
2. 移除行级主按钮，只保留配对详情。

不能继续用相同的 `BACKTEST` 文案同时表示：

- 静态单配对历史诊断；
- 历史每日动态配对策略回测。

### 10.2 回测页

空状态改为：

```text
配置历史动态回测
系统会在每个 UTC 交易日，仅使用当时可见的数据重新研究并选择 Top K 配对。
```

控制项至少包括：

- 回测开始和结束日期；
- 每日 Top K；
- 市场池来源；
- 研究参数；
- 组合资金与风控参数；
- 数据覆盖检查；
- 启动、取消和恢复。

### 10.3 结果展示

除现有权益、回撤、交易和成本外，新增：

- 每日候选数量时间线；
- 每日 Top K 配对；
- 某配对进入/退出候选池的日期；
- 配对排行换手率；
- 无候选日、数据不可用日和研究失败日；
- 每笔交易对应的 `selectionId`、当日 rank 和 research run；
- 市场池来源和幸存者偏差标记；
- 每日研究漏斗统计；
- 数据覆盖和版本信息。

当前研究页展示的“今天排行 + 静态历史回测指标”应与动态策略结果分开，避免把两种口径混在同一表格。

## 11. 日志与可观测性

新增结构化日志字段：

```text
walkForwardRunId
decisionTime
effectiveFrom
marketUniverseMode
marketUniverseId
marketUniverseHash
requestedSymbolCount
readySymbolCount
excludedSymbolCount
researchRunId
researchCacheHit
hypothesisCount
fdrPassedCount
permutationPassedCount
stableCandidateCount
selectedPairCount
selectionId
pairKey
pairRank
datasetVersion
dataCutoff
durationMs
error
```

关键事件：

```text
walk_forward_created
decision_calendar_built
daily_universe_built
daily_universe_unavailable
daily_readiness_checked
daily_research_started
daily_research_completed
daily_research_empty
daily_research_failed
daily_selection_frozen
selection_activated
pending_order_cancelled_on_selection_change
dynamic_backtest_started
dynamic_backtest_completed
walk_forward_cancelled
walk_forward_failed
```

禁止空 catch。单日失败可以继续后续日期，但必须保存日期、阶段、run id 和错误。

## 12. 实施阶段

### Phase 0：口径冻结与数据审计

任务：

1. 冻结 UTC 决策时点、下一根 bar 生效、掉榜后持仓处理规则。
2. 从公开 7z 归档提取代表性日期，验证真实字段、时间戳、记录频率、symbol 命名和异常形式。
3. 对历史归档执行全回测区间覆盖审计，输出缺失日、陈旧日、最长缺口和可用率。
4. 用本地重叠快照交叉验证历史归档的 Top 10 / 20 / 50 和估算成交额。
5. 统计数据库内历史市场快照覆盖天数和最大间隔。
6. 统计所有已知市场的 candles/funding 覆盖范围。
7. 用历史归档重叠日期验证 `estimatedNotionalVolume` 重建 24h 排名的误差。
8. 冻结每种来源的新鲜度、覆盖率和排名重合率阈值。
9. 明确选择 `strict` 或 `best_available`，并选定默认市场池来源。

完成标准：

- 能明确列出哪些历史日期可可靠回测；
- 历史归档的字段和时间粒度来自真实样本，不是按文档猜测；
- 历史归档、本地快照和 candle 估算都有机器可读验证报告；
- 兜底只对 `missing` / `stale` 生效，`invalid` 会直接暴露；
- 不再默认假设已有完整历史 Top 50 快照。

### Phase 1：历史市场池和每日研究快照

任务：

1. 增加按时点查询历史市场快照的仓储能力。
2. 实现 official archive、recorded snapshot 和 candle notional 三种明确口径。
3. 构建决策日历。
4. 逐日执行严格 as-of readiness 和滚动研究。
5. 实现 strict / best available 兜底状态机。
6. 持久化每日市场池审计、研究漏斗和 Top K。
7. 增加每日研究缓存、幂等和详细日志。

完成标准：

- 任意一个决策日都能证明研究输入中不存在该时点之后的 bar；
- 可查询某日为何选中或没有选中某个配对。

### Phase 2：动态候选池组合引擎

任务：

1. 新增 daily selection schedule 输入。
2. 按生效时间切换 active candidates。
3. 取消掉榜配对的未成交订单。
4. 已持仓继续使用入场时锁定参数。
5. runtime 和特征按 selection as-of 边界构建。
6. 复用现有资金、费用、funding、止盈止损和敞口逻辑。
7. 输出 selection 归因和每日换手统计。

完成标准：

- 任意交易都能追溯到当日 selection；
- 修改未来某日数据不会改变此前日期的 selection 和交易。

### Phase 3：异步任务、API 与恢复

任务：

1. 新增 walk-forward run repository 和 manager。
2. 增加创建、查询、取消和 selections 查询接口。
3. 每日增量持久化，支持服务重启恢复。
4. 冻结完整 selection schedule 后启动动态组合回测。
5. 增加任务级、日期级和 worker 级日志。

完成标准：

- 长区间请求立即返回 task id；
- 服务重启不会丢失已完成的每日研究；
- 取消不会留下继续运行的 worker。

### Phase 4：前端回测语义重构

任务：

1. 回测页默认进入历史动态回测配置。
2. 去除“必须先选当前配对”的空状态。
3. 区分策略回测与单配对诊断。
4. 展示每日进度、每日排行、空排行日和不可用日。
5. 交易详情展示 selectionId、当日 rank 和研究截止时间。
6. 刷新页面后恢复同一任务。

完成标准：

- 用户不选择当前配对也能启动正确的历史每日排行回测；
- UI 不再把静态单配对结果称为整体策略回测。

### Phase 5：性能优化

正确性验证完成后再优化：

1. 复用每日相邻窗口的市场数据矩阵。
2. 按日期和 universe hash 缓存研究输入。
3. 限制每日研究 worker 并发，避免 SQLite 写竞争。
4. 对历史日期并行研究，但按日期顺序冻结结果。
5. 动态回测只加载 selection schedule 涉及的 symbol。
6. 记录每个阶段耗时和缓存命中率。

不能通过跨日期复用最终配对结果来换取性能。

## 13. 测试计划

### 13.1 防未来数据泄漏测试

- `decisionTime` 之后的 candle 不进入市场池和研究。
- 未收盘 candle 不进入研究。
- 把未来价格改成极端值，过去每日排行保持不变。
- 把未来研究结果改掉，过去交易保持不变。
- 当日排行生成后只能从下一根 bar 开始产生可成交订单。
- beta、sigma、趋势和 signal volatility 都只使用 as-of 数据。
- 独立 test 窗字段变化不改变当日 Top K。

### 13.2 每日市场池测试

- official archive 只选择 `timestamp <= decisionTime` 的最后记录。
- official archive 超过 `maxArchiveAgeMs` 时返回 stale，不读取下一条未来记录。
- 归档下载失败、条目缺失、7z 解压失败、CSV 格式错误被分类记录。
- archive 重复 symbol + timestamp 被判为 invalid，不静默覆盖。
- recorded snapshot 只选择 `captured_at <= decisionTime` 的记录。
- 超过最大年龄的快照返回 unavailable，不使用未来或当前快照。
- candle 24h 估算只聚合前 24 根已收盘 bar。
- candle 估算直接汇总数据库既有 `estimatedNotionalVolume`。
- 晚上市市场在上市前不进入排行。
- 下架市场只在当时可见期间参与。
- 同成交额时排序确定。
- 市场池 hash 对相同输入稳定。
- strict 模式在指定来源缺失时不自动切换来源。
- best available 只在 missing / stale 时降级。
- invalid 数据不会被误判为 missing 后继续兜底。
- 所有来源不可用时不使用当前 Top 50。
- 每次兜底都保存 requestedSource、actualSource 和 fallbackReason。

### 13.3 每日研究测试

- 每日使用独立 data cutoff。
- 每日 required bars 与正式研究一致。
- 某日无稳定候选时生成 `empty` selection。
- 某日数据不足时生成 `unavailable`，不伪造空研究。
- 相同输入和 seed 得到相同排行。
- 缓存键变化时不错误命中。

### 13.4 动态组合引擎测试

- 配对生效前不能开仓。
- 配对掉榜后不能新开仓。
- 配对掉榜时未成交订单被取消。
- 配对掉榜时已有持仓不被强平。
- 已有持仓使用入场 selection 的参数。
- 同一 pairKey 跨日参数变化不会污染旧持仓。
- 空候选日没有新开仓。
- 多配对仍遵守最大持仓、总名义和单标的敞口。
- funding、手续费和下一根 bar 成交规则与现有组合引擎一致。

### 13.5 端到端测试

#### 场景 A：三天内每日排行不同

验证 active candidates 按生效时间切换，交易归属正确。

#### 场景 B：中间一天没有稳定候选

该日不新开仓，已有仓位继续管理，任务正常完成。

#### 场景 C：历史快照缺失

若模式为 recorded snapshot，则该日 unavailable；不得使用未来快照。

#### 场景 D：历史归档日期缺失

strict 模式将该日标记 unavailable；best available 模式依次检查本地快照和 candle 估算，并记录实际来源。

#### 场景 E：历史归档格式异常

该日标记 invalid 并暴露解析错误，不自动降级到其他来源掩盖格式变化。

#### 场景 F：Candle 估算覆盖不足

不足 24h 或中间缺口超过阈值时拒绝生成估算 Top 50，不使用当前市场列表补齐。

#### 场景 G：单日研究失败

后续日期继续执行，最终任务为 partial_failed，并可查看失败日错误。

#### 场景 H：未来数据扰动

修改回测后半段行情后，前半段每日排行、订单和交易完全不变。

#### 场景 I：服务重启

已完成每日研究不重跑，从首个未完成日期恢复。

## 14. 验收标准

- [ ] 回测主流程不再要求先选择当前配对。
- [ ] 回测区间内按 UTC 日频生成历史 as-of 配对排行。
- [ ] 每日市场池来源明确，历史缺失不静默回退。
- [ ] 每日研究只读取 decisionTime 前已收盘数据。
- [ ] 当日排行从下一根 1h bar 才生效。
- [ ] 每个时点只能从当时有效的 Top K 候选中开仓。
- [ ] 掉榜配对停止新开仓，但已有仓位正常退出。
- [ ] 每笔交易可追溯到 selectionId、decisionTime、rank 和 researchRunId。
- [ ] 相同 pairKey 跨日的模型参数互不污染。
- [ ] 空排行日、数据不可用日和研究失败日被明确区分。
- [ ] 动态引擎继续使用共享资金、费用、funding 和敞口约束。
- [ ] 未来数据扰动不会改变过去的排行与交易。
- [ ] 任务支持取消、刷新恢复和服务重启恢复。
- [ ] 前端明确区分动态策略回测与静态单配对诊断。
- [ ] 日志能定位每个日期的市场池、研究漏斗、候选切换和失败原因。

## 15. 与现有计划的关系

`docs/optimizeplan.md` 解决的是“一次点击完成当前快照研究并回测当前稳定候选”的工程链路问题，其中数据 readiness、异步回补、任务持久化、组合资金和日志仍可复用。

本计划修正其回测目标：

```text
旧目标：
当前一次研究结果 -> 静态回看历史

新目标：
历史每个决策日独立研究 -> 每日动态候选池 -> walk-forward 组合回测
```

后续开发应以本计划定义的历史时点语义为主。当前 pipeline 可以保留为“当前研究与诊断”，但不能作为无未来数据泄漏的正式策略历史回测。
