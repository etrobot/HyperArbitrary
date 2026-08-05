# HyperArbitrary Lead-Lag 配对研究优化计划

## 1. 文档目标

本计划面向 `HyperArbitrary` 的下一阶段优化，目标是在现有 Hyperliquid 永续合约研究能力上完成以下闭环：

```text
近半年行情一次回补并持续增量更新
  -> 固定数据版本，可重复研究
  -> Lead-Lag 配对滚动发现
  -> 趋势状态评分与过滤
  -> 严格样本外组合回测
  -> 回测参数自动寻优
  -> 稳健性分析、结果持久化与可复现复盘
```

本文中的正确术语统一为 **Lead-Lag**。实施时参考 `usArbitrary` 的行情持久化、趋势状态、组合回测、粗网格加坐标下降寻优设计，但不直接复制美股日线参数，也不共享其数据库和运行状态。

## 本轮实施状态（首轮最小可交付）

- [x] 210 天行情回补、按小时网格缺口检查与 dataset version（`services/dataCoverage.ts`、`GET /api/data/coverage`）。
- [x] 验证窗退化修复：验证样本不足即淘汰，禁止回退训练结果。
- [x] 1h 多尺度趋势模块（`features/trend.ts`、`features/trendCache.ts`）及研究评分接入。
- [x] 多折滚动前推研究（`runRollingResearch`）与稳定性特征。
- [x] 多配对组合回测（`backtest/portfolioEngine.ts`）。
- [x] 只搜索交易参数的粗网格 + 坐标下降寻优（`optimization/`），输出样本内外、邻域与敏感度。
- [x] 寻优/研究/回测任务持久化（`optimization_*` 表，`research_runs`/`backtest_runs` 任务语义）。
- [ ] worker_threads 迁移、前端页面、模拟交易对接（后续阶段）。

## 2. 优化目标与非目标

### 2.1 核心目标

1. 本地持久化最近 180 天 1 小时 K 线和逐小时 funding，并额外保留预热区间，避免每次研究重复请求网络。
2. 任何一次研究、回测和寻优都绑定明确的数据截止时间、市场池快照、数据版本、策略版本和随机种子。
3. 将当前一次性 Lead-Lag 扫描升级为滚动发现和严格样本外验证，避免完整样本选对后再回测造成选择偏差。
4. 将趋势状态作为独立、可解释的评分和过滤因子接入配对排行与回测。
5. 将当前单配对回测升级为多配对组合回测，统一处理资金、仓位、净标的敞口、手续费、funding 和退出规则。
6. 自动搜索交易参数，同时输出样本内、样本外、滚动前推、邻域稳健性和参数敏感度。
7. 长任务支持进度、取消、失败恢复和结果缓存，API 线程不被寻优计算阻塞。

### 2.2 暂不包含

- Hyperliquid 实盘下单。
- 用当前盘口数据伪造历史 impact 滑点。
- 对项目开始采集之前的历史 open interest、impact spread 做虚假回填。
- 在首版同时优化全部研究参数和全部交易参数。
- 把一次留出集表现当作可直接实盘的证据。
- 引入 Python；继续使用 TypeScript、`nodejs-polars`、`node:sqlite` 和 `worker_threads`。

## 3. 当前代码基线与主要缺口

### 3.1 已有能力

- `backend/src/services/klineIngest.ts`
  - 已支持 Candle API 和 funding history 的回补。
  - 已剔除未收盘 bar，并使用主键 upsert 保证重复执行不重复落库。
  - 已有并发、请求间隔和指数退避。
- `backend/src/db/schema.ts`
  - 已有 `candles`、`funding_rates`、市场快照、研究结果、回测结果和模拟交易表。
- `backend/src/research/engine.ts`
  - 已有收益对齐、BTC 残差化、Lag 搜索、训练/验证切分、BH-FDR 和循环位移检验。
- `backend/src/backtest/engine.ts`
  - 已有双腿、下一根 bar 成交、手续费、逐小时 funding、止盈止损和超时退出。
- `backend/src/backtest/signals/leadLag.ts`
  - 回测和模拟交易已经共享冲击信号、名义拆分和退出规则。
- `usArbitrary/server/trend.ts`
  - 可参考七类趋势状态、软隶属度、置信度、方向一致性和过滤强度设计。
- `usArbitrary/server/optimizer.ts`
  - 可参考粗网格、坐标下降、样本内外切分、邻域稳健性、逐轴敏感度和结果解释。

### 3.2 必须先解决的缺口

1. **半年数据口径尚未形成。**
   - 当前默认研究窗口是 720 根 1h bar，约 30 天。
   - 回补脚本默认 45 天，回测接口默认 90 天。
   - 缺少统一的 180 天研究窗口、额外预热区间和覆盖率验收。
2. **增量判断只看最早和最晚时间。**
   - 中间缺 bar 时，现有逻辑可能误判为窗口已经覆盖。
   - 需要按预期小时网格检查缺口，不能只依赖 `MIN/MAX(timestamp)`。
3. **研究结果没有完整任务语义。**
   - 当前 `research_runs` 和 `backtest_runs` 只有配置及结果 JSON，缺少状态、进度、数据版本、算法版本、失败信息和缓存键。
   - 当前前端使用的 `POST /api/research` 直接返回内存结果，并不写入 `research_runs`；该表目前主要供 Paper Trading 的 24 小时研究缓存使用。
   - `backtest_runs` 虽然已经建表，但当前回测接口没有写入或按配置键读取，重复回测不会命中持久化结果。
4. **研究切分存在退化风险。**
   - 验证样本不足时不能回退为训练结果；必须直接标记候选无效。
   - 配对发现、Lag 选择、阈值选择和交易评估必须按时间隔离。
5. **当前回测是单配对回测。**
   - `maxPositions` 实际限制单个配对累计开仓次数，不是一个共享资金账户中的并发组合持仓上限。
   - 尚未实现跨配对排序、现金竞争、单标的净敞口和组合层权益。
6. **趋势评分未实现。**
   - `HyperArbitrary` 文档中已有趋势环境概念，但代码和共享类型中尚无趋势特征、状态、分数、过滤配置。
7. **参数寻优未实现。**
   - 尚无 optimization 表、任务、worker、搜索空间、目标函数和前端结果展示。
8. **当前评分信息不足。**
   - 配对总分主要由 Lag Edge、方向命中和形态构成，尚未完整纳入滚动稳定性、交易成本、趋势状态和样本收缩。

## 4. 目标架构

```text
Hyperliquid API
  -> 原始响应校验
  -> candles / funding_rates / market snapshots
  -> 数据覆盖检查、缺口修复、dataset_version
  -> 特征层（收益、残差收益、波动、趋势、流动性）
  -> 按时间点滚动的 Lead-Lag discovery
  -> 可交易候选快照
  -> 多配对组合回测
  -> worker_threads 参数寻优
  -> research / backtest / optimization 结果持久化
  -> API 与前端复盘
```

架构上必须分开四层：

1. **行情事实层**：只保存 API 取得或明确派生的数据，不写入策略结论。
2. **特征与研究层**：从指定数据版本计算收益、趋势、配对关系和候选评分。
3. **执行仿真层**：只消费当时已经可见的候选和特征，模拟组合交易。
4. **寻优层**：调用同一回测内核，不直接读取未来数据，不改写行情表。

### 4.1 计算上下文与缓存

参数寻优会重复运行数百次组合回测，不能让每个 trial 重建相同时间轴和特征。参考 `usArbitrary/server/backtest.ts` 的 `BacktestContext` 设计，建议新增 `backend/src/backtest/context.ts`，集中缓存：

- 统一 bar 日历和每个 symbol 的 `timestamp -> bar` 索引。
- 收益、BTC 残差收益和配对价差序列。
- `(lookbackBars, signalZ, dataCutoff) -> signals`。
- `(symbol, timestamp, trendConfigVersion) -> trend profile`。
- `(pairId, foldId) -> sigmaSpread / beta / execution metadata`。

上下文必须绑定 dataset version 和外层折，不能跨数据截止时间复用。研究扫描量进一步增加后，可借鉴 `usArbitrary` 的相关前缀和，将重复窗口的均值、方差和相关计算降为常数时间；首版应先用基准测试确认瓶颈，再替换当前正确实现。

`nodejs-polars` 和 Zod 当前虽已列入依赖，但源码未实际使用。实施时：

- 不为“与参考项目一致”而强行改写已经正确的 SQLite ingest。
- Zod 应优先用于研究、回测和寻优 API 的配置校验，替换未经约束的类型断言。
- 只有基准测试证明共同时间轴或批量特征计算是瓶颈时，才将对应纯计算迁移到 Polars。

## 5. 阶段一：近半年行情持久化

### 5.1 时间范围

建议定义三个不同概念，避免“半年”在各模块里含义不一致：

- `researchWindowDays = 180`：研究和滚动回测的正式观察区间。
- `warmupDays = 30`：计算收益、波动、趋势基线和第一折训练前的预热区间。
- `requiredHistoryDays = 210`：首次回补至少覆盖 210 天。

数据库不因研究窗变短而删除旧行情。后续如需控制体积，单独实现归档策略，不在回补过程中隐式清理数据。

### 5.2 回补入口

扩展 `scripts/backfill.ts`：

```bash
pnpm backfill -- --days 210
pnpm backfill -- --days 210 --symbols BTC ETH SOL
pnpm backfill -- --repair-gaps
pnpm backfill -- --verify-only
```

要求：

- 默认对最新成交额 Top 50 回补。
- 支持明确指定截止时间，便于重建历史数据版本。
- 每个 symbol 分别记录 candles 和 funding 的请求范围、实际写入数、最早时间、最晚时间、缺口数和失败原因。
- 单合约失败不终止整个批次，但批次最终状态必须是 `partial_failed`，不能显示为成功。
- 日志至少包含 `runId`、`symbol`、`dataType`、`requestedRange`、`savedRows`、`gapCount`、`attempt`、`durationMs`。

### 5.3 数据完整性

新增数据质量检查：

- 生成 UTC 整点预期网格。
- 检查重复、乱序、缺失、未收盘、非正价格、OHLC 关系错误。
- 允许合约未上市前没有数据，但必须根据首根 bar 区分“尚未上市”和“异常缺口”。
- funding 缺失与 candle 缺失分开统计。
- 不用前值填充价格或 funding。
- 对小于 3 小时的尾部延迟标记为 `freshness_lag`，不与历史缺口混为一类。

建议新增：

- `ingest_runs`：一次回补任务的状态、范围和汇总。
- `ingest_run_items`：每个 symbol、每种数据的详细结果。
- `data_coverage`：symbol 级起止时间、行数、缺口数、最后校验时间。
- `dataset_versions`：数据截止时间、市场池快照、覆盖摘要、内容指纹。

`dataset_version` 不应对整库文件做哈希。建议由以下稳定字段生成：

```text
universeSnapshotId
dataCutoffAt
interval
symbols(sorted)
每个 symbol 的 candle/funding 最大时间与行数
schemaVersion
```

### 5.4 本阶段验收

- Top 50 中所有已上市满 210 天的合约均有至少 210 天 1h 数据。
- 重复执行回补时，已完整区间不发起无效历史请求。
- 人工删除中间 3 根 bar 后，`--verify-only` 能发现，`--repair-gaps` 能补回。
- 研究和回测默认只读本地库；只有明确缺口或数据过期时才访问网络。
- API 不可用时，已有完整数据版本仍可离线重复研究和回测。

## 6. 阶段二：研究运行与数据版本化

### 6.1 任务模型

将 `research_runs` 升级为真正的任务表，至少保存：

- `id`
- `status`: `queued | running | completed | failed | cancelled`
- `stage`
- `progress`
- `message`
- `config_json`
- `config_key`
- `dataset_version_id`
- `universe_snapshot_id`
- `data_cutoff_at`
- `strategy_version`
- `random_seed`
- `result_json`
- `error_json`
- `created_at / started_at / completed_at`

配对明细建议从大 JSON 中拆出到 `research_pairs`，便于按分数、symbol、趋势状态、样本外表现查询。完整结果 JSON仍可作为快照保留。

### 6.2 缓存规则

同一组以下字段完全一致时才允许命中缓存：

```text
research config
dataset version
universe snapshot
strategy version
random seed
```

仅配置相同但数据截止时间不同，不能命中旧结果。

### 6.3 历史市场池

首版半年回测仍可能只能用当前 Top 50 固定回溯，必须在结果中显著标记幸存者偏差。

从本阶段开始持续保存市场快照后，后续升级为：

- 每个回测时点只使用当时最近一次已知的 Top 50。
- 已下架或尚未上市合约不进入当时的候选池。
- 历史成交额不足时可用 K 线估算名义成交额，但必须标记为估算口径，不能与 `dayNtlVlm` 混称。

## 7. 阶段三：Lead-Lag 研究升级

### 7.1 严格时间切分

近半年样本建议使用滚动前推，而不是只切一次 60% / 40%：

- 训练窗：90 天。
- 验证窗：30 天。
- 锁定测试窗：14 天。
- 滚动步长：14 天。
- 180 天正式样本可形成多折测试，30 天预热区不参与最终绩效。

每折执行顺序：

1. 只在训练窗搜索 leader、follower 和 lag。
2. 只用验证窗做候选保留、阈值选择和候选排序校准。
3. 测试窗开始后冻结本折配对及参数。
4. 测试窗内只生成交易信号，不重新看测试窗结果挑选配对。
5. 向前滚动 14 天后重新训练。

验证窗样本不足时直接淘汰候选，禁止用训练指标代替验证指标。

### 7.2 多重检验

保留 BH-FDR，但加强以下约束：

- FDR 分母必须包含该折全部 `leader × follower × lag` 假设。
- p 值只由训练窗计算。
- 置换检验只对 FDR 后候选执行。
- 使用有种子的移动块置换或相位随机化；块长不得小于 `maxLagBars`。
- 记录每折 `hypothesisCount`、`fdrPassedCount`、`permutationPassedCount` 和随机种子。
- 同一随机种子、数据版本和配置必须得到相同结果。

当前循环位移的固定步长实现可保留为测试基线，但生产研究应避免少量重复位移导致置换分布不充分。

### 7.3 稳定性特征

每个配对增加：

- 各折入选次数和入选率。
- 最佳 Lag 的中位数、四分位距和变更次数。
- 关系符号一致率。
- 训练、验证和测试 Lag Edge。
- 方向命中率的均值和下分位数。
- beta 的中位数、离散度和符号稳定性。
- 最近一次有效时间和半衰期。
- 置换 p 值、FDR q 值。
- 交易成本覆盖倍数。

配对不能因为某一小段出现极高相关就占据榜首。分数需要对有效样本数、折数和交易次数进行收缩。

### 7.4 配对评分

建议总分继续限制在 0 到 100，并拆为可解释分项：

- 统计质量 25 分：Lag Edge、错位相关、形态相似度。
- 样本外稳定性 25 分：验证/测试保持度、方向一致率、Lag 稳定性。
- 可重复性 15 分：滚动折入选率、复现次数、最近有效性。
- 可执行性 15 分：成交额、可用 impact spread、funding、预期收益/成本比。
- 当前信号质量 10 分：冲击 z-score、响应缺口、信号新鲜度。
- 趋势环境 10 分：两腿趋势环境与交易方向一致性。

保留所有原始指标，前端不能只展示总分。`raw` 与 `residual` 两种收益口径先在组内标准化，再合并排行。

## 8. 阶段四：趋势状态与趋势打分

### 8.1 迁移原则

可以复用 `usArbitrary/server/trend.ts` 的设计思想和纯函数结构：

- 连续特征，不使用脆弱的多层硬阈值。
- 七类状态采用软隶属度。
- 置信度同时考虑最高隶属度和次高隶属度差距。
- 区分“环境是否适合传导”和“交易方向是否顺势”。
- 样本不足返回未知，不凭空扣分。

不能直接复制以下美股日线常量：

- 交易日窗口。
- 3 日暴跌幅度。
- 4% 回调段阈值。
- 日线成交额和波动比例阈值。

Hyperliquid 是 24/7 的 1h 市场，必须按 bar 和自然时间重新定义并用历史分布校准。

### 8.2 推荐特征

为降低 1h 噪声，趋势特征使用多尺度：

- 短周期：24h、72h 收益和波动。
- 中周期：7d、14d 斜率与 R²。
- 长周期：30d 斜率、距高点回撤、区间位置。
- 量能：最近 72h 估算名义成交额相对过去 30d 同小时基线。
- 波动：最近 72h 实现波动相对过去 30d 基线。
- 结构：中轴穿越次数、独立回调段数、距窗口高点时间。
- 风险：最近 24h/72h 最深跌幅、funding 极值和 impact spread。

先保留与 `usArbitrary` 一致的七类语义：

- 主线主升
- 首次回调
- 高位滞涨
- 箱体震荡
- 缩量无序
- 阴跌不止
- 恐慌暴跌

阈值应通过最近半年 Top 50 横截面分位数确定初始值，并写入配置版本，不能把阈值散落在业务代码中。

### 8.3 配对趋势分

延续可解释权重：

```text
趋势调整 =
  0.7 ×（follower 环境分 + follower 方向一致项）
  + 0.3 × leader 环境分
```

原因：

- follower 是主要响应腿，趋势与交易方向直接影响实际收益。
- leader 的趋势主要判断冲击是否是有序信息，而不是决定 follower 的开仓方向。

首版趋势只用于：

1. 配对排行加减分。
2. 回测建仓前过滤。
3. 趋势状态绩效归因。

趋势状态不能改变统计检验是否通过，避免“趋势看起来好”掩盖无统计意义的配对。

### 8.4 趋势过滤档位

- `off`：不过滤，只记录趋势。
- `avoid_chaos`：排除高置信度恐慌暴跌和缩量无序。
- `trend_aligned`：进一步排除高置信度逆势交易。
- `strict`：只允许方向明确且顺势的状态。

回测逐 bar 计算趋势时只能读取当时及之前的数据，并按 `(symbol, timestamp, trendConfigVersion)` 缓存，避免寻优过程中重复计算。

### 8.5 实现位置

建议新增：

- `backend/src/features/trend.ts`
- `backend/src/features/trendCache.ts`
- `backend/src/backtest/context.ts`
- `test/trend.test.ts`

共享类型加入 `TrendFeatures`、`TrendProfile`、`TrendRegime`、`TrendFilterMode` 和 `TrendAdjustment`。

## 9. 阶段五：多配对组合回测

### 9.1 回测输入

组合回测输入不能是“用完整半年扫描得到的一组固定配对”。应输入：

- dataset version
- 每折的研究候选快照
- 交易参数
- 趋势配置
- 成本配置
- 资金和风险配置

### 9.2 每个 bar 的处理顺序

1. 结算上一小时 funding。
2. 用当前可见价格标记持仓和账户权益。
3. 检查强制风控、止损、止盈、响应完成、关系失效和超时。
4. 先执行平仓。
5. 使用截至当前 bar 的数据生成冲击信号。
6. 对信号按“研究分 + 趋势调整 + 可执行性”排序。
7. 检查配对重复、标的净敞口、最大持仓、可用资金和成本地板。
8. 下一根 bar 开盘成交。
9. 写入权益、持仓、跳过原因和归因。

### 9.3 组合约束

- 最大并发配对数，而不是最大累计开仓次数。
- 单配对名义价值占权益比例。
- 单标的净名义敞口上限。
- 总名义敞口和总保证金上限。
- 同一配对持仓期间不重复开仓。
- 同一标的可以属于多个配对，但必须在风控层净额化。
- 仓位满时不为了新高分信号提前换出已有仓位，除非未来单独实现并验证换仓规则。
- 任一腿价格缺失、数量取整后失衡或成本地板不满足时，整组跳过。

### 9.4 成本和成交

- 默认下一根 1h bar 的 open 成交。
- 手续费按两腿开平共四笔成交计算。
- funding 按实际持仓覆盖的每个小时逐笔累加。
- 历史没有 impact 盘口时不伪造历史盘口滑点。
- 可做三组成本压力测试：
  - 基准：手续费 + funding。
  - 保守：基准 + 固定额外滑点压力。
  - 极端：费率、滑点和 funding 同时上调。
- 压力测试参数与正式回测参数分开，不能通过寻优选择最乐观成本。

### 9.5 止盈止损

将固定百分比升级为波动率标定：

```text
sigmaSpread = 配对残差价差每 bar 波动
takeProfit = kTp × sigmaSpread × sqrt(maxHoldBars)
stopLoss   = kSl × sigmaSpread × sqrt(maxHoldBars)
maxHoldBars = clamp(2 × lagBars, 4, 24)
```

保留合理上下限，所有阈值以两腿合计净收益/配对总名义价值为统一口径。

### 9.6 组合输出

- 总收益、年化收益、年化波动、Sharpe、Sortino、Calmar。
- 最大回撤、回撤持续时间、恢复时间。
- 交易数、胜率、盈亏比、Profit Factor、持仓时长。
- 总手续费、总 funding、总压力滑点及其占毛利润比例。
- 每折样本外表现。
- 每个配对、symbol、趋势状态、Lag、退出原因的贡献。
- 容量占用、标的净敞口和跳过原因分布。

建议新增 `backend/src/backtest/portfolioEngine.ts`，保留现有 `engine.ts` 作为单配对单元测试和共享计算基线，避免直接删除正常实现。

## 10. 阶段六：回测参数自动寻优

### 10.1 分两层寻优

第一版只优化交易和风控参数，研究结构参数先固定：

- `signalZ`
- `trendFilter`
- `trendRankWeight`
- `kTp`
- `kSl`
- `maxHoldMultiplier`
- `maxPositions`
- `positionPct`
- `maxSymbolExposurePct`
- `costFloorMultiple`

第二版在第一版稳定后，才允许有限搜索研究参数：

- `lookbackDays`
- `maxLagBars`
- `minLagEdge`
- `fdrQ`
- 趋势窗口

研究参数会改变假设空间和候选集合，必须放在嵌套滚动前推的内层，不能与最终测试折共用结果。

### 10.2 搜索策略

参考 `usArbitrary/server/optimizer.ts`，采用确定性、可复现的两阶段搜索：

1. **粗搜索**
   - 对高影响主轴做完整或均匀抽样网格。
   - 预算不足时按覆盖均匀性抽样，不能截断笛卡尔积前缀。
2. **坐标下降**
   - 从多个粗搜索优良点出发，而不只从唯一最高点出发。
   - 逐轴寻找邻近取值，最多三轮，无改进即停止。
3. **邻域复核**
   - 计算与候选只差一个步长的邻居表现。
   - 优先选择平台区内的次优点，不机械选择孤立最高点。

首版不必引入新的机器学习优化依赖。待评估次数明显增加后，再单独比较随机搜索、贝叶斯优化或进化算法；不能在没有基准测试时先增加复杂度。

### 10.3 样本隔离

采用嵌套逻辑：

- 外层训练窗：配对发现和参数搜索。
- 外层验证窗：参数选择、早停和平台区判断。
- 外层测试窗：只运行一次，绝不参与排序。
- 多个外层折汇总后选择最终配置。

最终推荐参数应来自各折稳定区域，例如各折优良参数的中位数或共同平台，而不是把所有测试折重新合并后再找最高点。

### 10.4 目标函数

不建议只最大化年化收益或单折 Sharpe。推荐目标函数包含：

```text
robustScore =
  中位数样本外 Sharpe
  + Calmar 奖励
  + 盈利折占比奖励
  - 最大回撤惩罚
  - 样本内外衰减惩罚
  - 参数邻域脆弱惩罚
  - 成本占比惩罚
  - 低交易数惩罚
```

具体权重进入 `optimizerConfigVersion`，并通过测试锁定。低交易数只收缩正向目标值，负向结果不收缩，避免“少交易少亏”被误认为更优。

候选至少满足：

- 每折最少交易数。
- 至少一半以上测试折为正。
- 最大回撤不超过硬限制。
- 样本外目标不低于样本内的一定比例。
- 邻域均值不低于最优点的一定比例。

### 10.5 worker 与任务管理

新增：

- `backend/src/optimization/optimizer.ts`
- `backend/src/optimization/searchSpace.ts`
- `backend/src/optimization/objective.ts`
- `backend/src/workers/optimizationWorker.ts`
- `backend/src/services/optimizationManager.ts`
- `backend/src/repositories/optimizations.ts`

执行约束：

- 通过 `worker_threads` 执行 CPU 密集型寻优。
- 每个 worker 自建 SQLite 只读连接，不传递 `DatabaseSync` 句柄。
- 行情和特征只读，结果由主线程统一落库。
- 支持取消标记，worker 在每次 trial 后检查。
- 限制并发 worker 数，避免 API、回补和模拟交易同时争抢 CPU。
- 同一配置在单 worker 内缓存回测上下文和趋势特征。

### 10.6 寻优持久化

新增：

- `optimization_runs`：任务配置、状态、数据版本、策略版本、目标函数和最终结论。
- `optimization_trials`：每次参数、折级指标、目标值、时长和失败信息。
- `optimization_sensitivity`：逐轴剖面和邻域结果。

每个 trial 都应可单独重放。失败 trial 不能静默丢弃，必须记录参数和错误。

### 10.7 寻优输出

- 当前参数与推荐参数差异。
- 样本内、验证、测试和全区间对照。
- 各折表现及最差折。
- Top 参数组合。
- 邻域平均、邻居数量和平台区判断。
- 每个参数的敏感度、推荐区间和是否值得精调。
- 趋势过滤是否带来独立增量。
- 样本外衰减、交易数不足、成本过高、孤立尖峰等警告。
- 一键用推荐参数重新运行完整组合回测，但不能自动覆盖模拟交易配置。

## 11. API 与前端计划

### 11.1 数据接口

- `POST /api/data/backfill`：创建半年回补/修复任务。
- `GET /api/data/backfill/:id`：查看进度和 symbol 级错误。
- `GET /api/data/coverage`：查看覆盖、缺口、截止时间和数据版本。

### 11.2 研究接口

- `POST /api/research/runs`
- `GET /api/research/runs/:id`
- `POST /api/research/runs/:id/cancel`
- `GET /api/research/runs/:id/pairs`

保留现有同步接口一段兼容期，但前端长任务应切到任务接口。

### 11.3 回测与寻优接口

- `POST /api/backtest/runs`
- `GET /api/backtest/runs/:id`
- `POST /api/backtest/runs/:id/cancel`
- `POST /api/optimization/runs`
- `GET /api/optimization/runs/:id`
- `POST /api/optimization/runs/:id/cancel`
- `GET /api/optimization/runs/:id/trials`

### 11.4 页面

1. **数据状态**
   - 半年覆盖进度、最新 bar、缺口、失败合约、数据版本。
2. **Lead-Lag 研究**
   - 滚动折稳定性、趋势状态、分项分数、统计检验和收益口径。
3. **组合回测**
   - 净值、回撤、成本、趋势状态、配对贡献、折级样本外结果。
4. **参数寻优**
   - 任务进度、Top trials、样本内外对照、敏感度、平台区和警告。

页面必须同时展示：

- 数据截止时间。
- 市场池快照时间。
- 当前是否存在幸存者偏差。
- 策略版本和配置键。
- 结果是否来自缓存。

## 12. 日志与可观测性

所有长任务使用结构化日志，最低字段：

```text
timestamp
level
module
runId
stage
progress
datasetVersion
configKey
durationMs
message
error
```

关键日志：

- 回补开始、symbol 开始、重试、缺口发现、写入完成、批次汇总。
- 研究每折开始、假设数、FDR 通过数、置换通过数、候选数。
- 回测每折汇总、跳过原因汇总、成本汇总。
- 寻优每个 trial 的编号、参数键、目标值、交易数、耗时、缓存命中。
- worker 创建、退出、取消和异常。

不要逐 bar 打普通 info 日志；逐 bar 细节只在指定 run 的 debug 模式开启，避免半年回测和参数寻优产生不可用的日志量。

## 13. 测试计划

### 13.1 行情

- 210 天回补范围正确。
- 未收盘 bar 被剔除。
- 重复回补幂等。
- 中间缺口能发现并修复。
- API 部分失败产生 `partial_failed`。
- dataset version 在数据变化后变化，重复数据不变化。

### 13.2 Lead-Lag

- 合成序列可恢复指定 leader、follower、Lag 和关系符号。
- 纯同步相关但没有 Lag Edge 的序列不入选。
- 纯随机多序列在默认 FDR 下候选接近 0。
- 验证窗不足时不回退训练结果。
- BTC 配对与非 BTC 配对的收益口径符合约定。
- 同一 seed 重复研究结果一致。
- 修改测试窗数据不影响训练和验证阶段产生的候选。

### 13.3 趋势

- 七种状态均有对应合成 fixture。
- 样本不足返回未知。
- 相同截止时间重复计算一致。
- 修改观察日之后的数据不影响观察日趋势。
- 趋势加分可正可负。
- 过滤强度增加时，允许交易集合单调不增加。
- 1h 到多尺度特征的边界和 UTC 对齐正确。

### 13.4 组合回测

- 信号只能在下一根 bar 成交。
- 多配对共享现金和权益。
- 单标的净敞口正确净额化。
- 平仓先于开仓。
- 手续费按四笔成交计入。
- funding 每小时只结算一次。
- 仓位上限是并发持仓，不是累计开仓次数。
- 回测结束强制平仓。
- 缺 bar、缺 funding、价格异常和数量取整均有明确处理。
- 固定 fixture 的结果快照回归。

### 13.5 寻优

- 训练、验证、测试窗口不重叠。
- 测试指标不参与候选排序。
- 预算不足时粗网格仍均匀覆盖各轴。
- 缓存不会重复执行相同 trial。
- 固定 seed 得到相同推荐参数。
- 低交易数正目标被收缩，负目标不被美化。
- 邻域、敏感度和平台区判断正确。
- worker 取消后不再启动新 trial，已完成结果仍可查看。
- worker 不写行情表。

### 13.6 统一质量门槛

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm build:api
```

## 14. 分阶段实施顺序

### Phase 0：基线修正

- 修复验证窗不足回退训练结果的问题。
- 为当前研究和回测补充数据截止时间、配置键和策略版本。
- 使用 Zod 校验研究、回测和寻优配置及跨字段约束，禁止非法窗口组合进入计算层。
- 补充关键回归测试。

验收：现有行为可重复，时间切分不退化。

### Phase 1：半年行情与数据质量

- 统一 180 天研究窗、30 天预热、210 天回补。
- 增加 coverage、gap repair、ingest run 和 dataset version。
- 增加数据状态接口和日志。

验收：可离线重复运行相同半年研究。

### Phase 2：趋势模块

- 迁移趋势纯函数结构。
- 针对 1h、24/7 数据重新定义多尺度特征和阈值配置。
- 接入研究评分，但暂不改变交易。

验收：趋势状态可解释、无未来数据、评分可正可负。

### Phase 3：滚动 Lead-Lag 研究

- 实现多折训练/验证/测试。
- 增加稳定性指标、分项评分和配对明细持久化。
- 固化随机种子和多重检验元数据。

验收：每个测试折的配对只来自此前数据。

### Phase 4：多配对组合回测

- 新建组合引擎，复用现有信号和成本函数。
- 接入趋势过滤、净敞口和折级结果。
- 增加任务接口和结果缓存。

验收：共享账户、无未来数据、成本和 funding 口径正确。

### Phase 5：自动寻优内核

- 实现搜索空间、目标函数、粗搜索、坐标下降和多起点。
- 实现样本隔离、trial 缓存、邻域和敏感度。

验收：测试折不参与选择，同 seed 可复现。

### Phase 6：worker 与持久化

- 增加 optimization tables、worker、进度、取消和失败恢复。
- 限制并发，主线程统一写结果。

验收：寻优期间 API 健康检查和普通查询保持响应。

### Phase 7：前端与完整复盘

- 增加数据覆盖、折级研究、组合回测和寻优页面。
- 展示版本、缓存、偏差和警告。

验收：用户可从数据准备一路完成到推荐参数复跑，不需要手动拼请求。

### Phase 8：模拟交易对接

- 只在参数通过滚动样本外门槛后，允许手动复制到 paper account。
- 保存复制来源的 optimization run id 和配置版本。
- 对比 paper 与回测的成交、滑点、funding 和信号差异。

验收：不会因寻优完成而自动修改模拟账户，更不会自动触发实盘。

## 15. 预计改动文件

优先修改：

- `shared/constants.ts`
- `shared/types.ts`
- `backend/src/db/schema.ts`
- `backend/src/services/klineIngest.ts`
- `backend/src/research/engine.ts`
- `backend/src/backtest/engine.ts`
- `backend/src/api/research.ts`
- `backend/src/api/backtest.ts`
- `scripts/backfill.ts`

建议新增：

- `backend/src/features/trend.ts`
- `backend/src/features/trendCache.ts`
- `backend/src/backtest/context.ts`
- `backend/src/backtest/portfolioEngine.ts`
- `backend/src/optimization/optimizer.ts`
- `backend/src/optimization/searchSpace.ts`
- `backend/src/optimization/objective.ts`
- `backend/src/workers/optimizationWorker.ts`
- `backend/src/services/optimizationManager.ts`
- `backend/src/repositories/optimizations.ts`
- `backend/src/repositories/runs.ts`
- `test/dataCoverage.test.ts`
- `test/trend.test.ts`
- `test/portfolioBacktest.test.ts`
- `test/optimizer.test.ts`

保留现有正常的单配对回测、模拟交易和行情仓储代码，通过抽取共享函数逐步接入，避免一次性重写造成回归。

## 16. 主要风险与控制

### 16.1 幸存者偏差

风险：用今天的 Top 50 回看半年，会遗漏历史上活跃但现在掉出排行的合约。

控制：当前结果明确标记；持续积累快照；后续按历史时点重建市场池。

### 16.2 数据挖掘偏差

风险：配对、Lag、趋势阈值和交易参数同时搜索会消耗大量自由度。

控制：FDR、置换检验、嵌套滚动前推、锁定测试折、限制首版寻优轴。

### 16.3 市场非平稳

风险：半年内的关系可能只在少数行情状态成立。

控制：滚动折、趋势归因、最近有效性、关系半衰期和最差折指标。

### 16.4 成本低估

风险：历史没有完整 impact 盘口，回测可能偏乐观。

控制：不伪造盘口；单独做成本压力测试；持续比较 paper 实际模拟滑点。

### 16.5 计算量

风险：Top 50、多个 Lag、多折置换和大量参数 trial 会显著增加计算量。

控制：FDR 后再置换、共享特征缓存、trial 缓存、worker 限流、分阶段搜索。

### 16.6 SQLite 并发

风险：API、回补、模拟交易和优化 worker 同时访问数据库。

控制：WAL、`busy_timeout`、短写事务、worker 只读、主线程落结果；必要时将优化结果写入独立临时库后再合并，但首版不提前增加复杂度。

## 17. 完成定义

满足以下条件后，才认为本轮优化完成：

1. 本地数据库可稳定保存并验证 Top 50 最近 210 天行情和 funding。
2. 同一数据版本、配置、策略版本和 seed 可复现相同研究结果。
3. Lead-Lag 配对按多折滚动前推发现，测试窗完全隔离。
4. 趋势状态已接入评分、过滤和绩效归因，且无未来数据。
5. 回测为共享资金的多配对组合回测，不再只是单配对结果集合。
6. 自动寻优在 worker 中运行，支持进度、取消、缓存和失败记录。
7. 推荐参数附带样本外、最差折、邻域、敏感度、成本和交易数证据。
8. 所有新增测试、类型检查和构建通过。
9. 模拟交易参数只能由用户显式采用，不由寻优任务自动覆盖。

## 18. 推荐的首轮最小可交付范围

为避免一次改动过大，第一轮建议只交付：

1. 210 天行情回补、缺口检查和 dataset version。
2. 验证窗退化修复。
3. 1h 多尺度趋势模块及研究评分接入。
4. 严格滚动研究候选。
5. 多配对组合回测。
6. 只优化 8 到 10 个交易参数，不优化 FDR 和 Lead-Lag 结构参数。
7. 粗网格、坐标下降、样本外折、邻域和敏感度。

完成这一轮后，再根据真实运行耗时、折级稳定性和 paper trading 偏差决定是否扩展研究参数寻优。这样可以先建立可信、可重复的研究底座，再增加搜索复杂度。
