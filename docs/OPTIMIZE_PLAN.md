# Lead-Lag 研究与回测优化计划

## 1. 文档目标

本文给出 HyperArbitrary Lead-Lag 研究、组合回测和参数寻优的下一阶段优化方案。目标不是单纯“改成 Polars”，而是在不破坏统计口径、无未来数据约束和交易状态机语义的前提下：

1. 把适合列式计算的数据准备与特征计算迁移到 `nodejs-polars`。
2. 把大规模 Pair × Lag 统计扫描迁移到连续内存的 TypedArray 内核。
3. 保留 TypeScript 事件驱动回测状态机，但移除热循环中的重复排序、过滤、切片和线性查找。
4. 让研究、回测、寻优和 Paper Trading 共享同一份特征定义及版本化上下文。
5. 建立结果等价、性能、内存、缓存、日志和回滚门槛。

本文统一使用正确术语 **Lead-Lag**。

## 2. 范围与非目标

### 2.1 本轮范围

- Lead-Lag 单次研究和滚动研究。
- 单配对回测、组合回测及寻优重复回测。
- SQLite 行情到列式特征矩阵的共享数据层。
- 研究、回测任务缓存和 Worker 执行边界。
- 与上述改造直接相关的测试、基准、日志、版本和前端调用路径。

### 2.2 非目标

- 不改变 Hyperliquid 原始数据采集协议。
- 不引入 Python、GPU 或新的统计计算依赖。
- 不用当前盘口伪造历史 impact spread 或历史滑点。
- 不为增加候选数量而降低 FDR、Lag Edge 或置换检验门槛。
- 不把持仓、现金、保证金、开平仓优先级强行重写成 DataFrame 表达式。
- 正式入口按新架构运行；不兼容旧同步研究、回测入口。旧统计实现只作为内部等价性测试 adapter 保留，数据需要时可重新采集。
- 数据 gap repair、动态历史 Top 50 和研究参数第二层寻优可独立实施，不作为本轮性能内核切换的前置条件。

## 3. 当前实现与证据

### 3.1 生产链路

研究入口位于 `backend/src/api/research.ts`：

- 正式入口为 `POST /api/research/runs`，创建任务后由 `worker_threads` 执行 rolling research；旧的 `POST /api/research` 同步入口不再提供。
- 正式回测入口为 `POST /api/backtest/runs`，单配对也进入组合状态机并由 worker 执行；旧的 `POST /api/backtest` 同步入口不再提供。
- API 读取 flat rows 后先按 symbol 分组，再把可序列化的时间戳摘要写入任务记录；worker 接收内存中的纯数据，不传 `DatabaseSync`。

研究生产链路位于 `backend/src/research/engine.ts`、`matrix.ts` 和 `kernels.ts`：

- `MarketFrame` 使用 `nodejs-polars` 完成确定性排序、pivot、log return、rolling 和 null mask。
- `TypedResearchMatrix` 按 symbol-major 连续内存布局提供时间轴和有效位。
- `Lead-Lag kernel` 批量扫描 pair × lag；FDR、置换检验和 rolling 聚合仍由 TypeScript 控制层执行。
- `legacyAdapter.ts` 只用于内部等价性测试，不参与生产 HTTP 路径。

回测核心位于：

- `backend/src/backtest/portfolioEngine.ts`：正式单配对/组合回测、寻优使用的共享账户状态机。
- `backend/src/backtest/context.ts`：共享 Polars frame、价格索引、sigma 和趋势特征。
- `backend/src/backtest/engine.ts`：旧单配对实现，仅保留为内部等价性 adapter。
- `backend/src/backtest/signals/leadLag.ts`：回测和 Paper Trading 共享的冲击信号、两腿配比和退出规则。
- `backend/src/backtest/metrics.ts`：组合指标。

`nodejs-polars@0.25.2` 已接入 `backend/src/frames/` 的生产适配层；具体 overload 由 `test/marketFrame.test.ts` 契约测试固定。

### 3.2 当前正确性基线

- 当前测试基线为 100 项测试通过且 typecheck 通过。
- 合成数据可恢复指定 leader、follower 和 lag。
- 滚动研究固定 seed 可复现。
- 验证窗不足时已禁止回退训练结果。
- 组合回测已覆盖下一 bar 成交、共享账户、并发持仓、单标的净敞口和待成交成本预留。
- Paper Trading 已覆盖 sigma TP/SL、趋势过滤、四腿费用、逐小时 funding、强平和幂等执行。

### 3.3 性能基线

当前基线日期：2026-08-06。环境为当前本机、当前 SQLite 数据库、Node.js 项目现有依赖；旧数字保留在下表作为改造前对照。

#### 研究

| 场景 | 改造前耗时 | 假设数 |
| --- | ---: | ---: |
| 52 symbols，720 bars，maxLag=6 | 约 2.9s | 15,912 |
| 52 symbols，2000 bars，maxLag=12 | 约 8.5s | 31,824 |
| 52 symbols，2000 bars，maxLag=6，3 folds | 约 7.5s | 38,376 |

#### 组合回测

| 场景 | 改造前耗时 | trades |
| --- | ---: | ---: |
| 5 pairs × 1000 bars | 约 0.58s | 201 |
| 10 pairs × 1000 bars | 约 1.54s | 316 |
| 10 pairs × 3000 bars | 约 12.3s | 934 |
| 20 pairs × 5000 bars | 约 69.6s | 2,014 |

### 3.4 统计现实基线

真实 20-symbol、2000-bar、lag 1–6 诊断结果：

- `abs(lagged correlation)` 中位数约 0.018。
- `abs(synchronous correlation)` 中位数约 0.322。
- Lag Edge 中位数约 -0.302。
- `edge >= 0.03` 仅 8/2280，约 0.35%。

因此，默认门槛下返回 0 配对可能是正确结果，不是性能故障。后续必须把以下两类指标分开：

1. 计算性能和统计实现是否正确。
2. 当前市场是否存在满足既定门槛的可交易关系。

禁止为了让页面“有结果”而在性能改造中暗改研究规则。

## 4. 改造前热点和已修复语义问题

### 4.1 研究热点

以下热点是本轮改造前的基线，不代表当前生产实现仍按此路径运行。

1. 每个 symbol 重复排序并构建 Map。
2. 每个 pair 重复遍历时间轴并分配 rows 对象。
3. 每个 pair × lag 重复创建 `slice` 和 `map` 临时数组。
4. rolling folds 对相同数据重复计算。
5. FDR 后置换候选每轮再次执行完整 `evaluate`。
6. API 层按每个 symbol 对 flat rows 重复 `filter`。
7. 研究在 HTTP 主线程同步执行。

### 4.2 回测热点

1. `markPrice` 在精确 timestamp 缺失时扫描整张 Map 查最近旧价。
2. `trendsAt` 每次复制并过滤某 symbol 的全部 bars。
3. `evaluateShockSignal` 每次创建 lookback slice。
4. 每个 trial 重建 bars Map、时间轴、收益、beta、spread 和趋势上下文。
5. 每 bar 对所有 pair 做字符串 Map 查询和对象分配。
6. funding 按 symbol 多次 SQL 查询。

### 4.3 改造前历史问题与当前处理

以下问题是改造前审计发现项，已在新架构中处理；保留在此作为验收追踪，而不是当前实现状态：

- rolling 研究现在保存每折真实的 `pValue`、`fdrQValue`、`hypothesisCount`、有效样本数和独立 `test` 指标。
- 正式回测入口使用组合状态机，`maxPositions` 按并发持仓限制；Paper Trading 与组合回测统一 sigma TP/SL、趋势过滤、费用和 funding 口径。
- runs API 在创建任务前按完整 cache key 查询已完成结果；key 包含 `dataCutoff/endTime`、dataset、策略和特征版本。
- 研究、回测和寻优在采集前后检查每个标的已收盘 bar 数量与最新 bar 新鲜度；`backfill:false` 严格跳过采集，回补后仍不足时返回逐标的 readiness 明细而不启动 Worker。
- 研究、回测和 Paper 对缺 bar、缺价格、缺 funding、无效 return 均保持显式无效，不填 0、不 forward-fill，也不跨缺口构造收益。
- 当前置换检验仍明确采用整序列循环位移；若改为移动块置换，必须升级策略版本并重新生成结果。

## 5. 目标架构

```mermaid
flowchart LR
 SQLite[(SQLiteCandlesFunding)] --> Loader[MarketFrameLoader]
 Loader --> LongFrame[PolarsLongFrame]
 LongFrame --> LazyPlan[LazyFeaturePlan]
 LazyPlan --> WideFrame[WidePriceReturnFrame]
 WideFrame --> ResearchMatrix[TypedResearchMatrix]
 WideFrame --> BacktestContext[BacktestContext]
 ResearchMatrix --> ResearchKernel[LeadLagBatchKernel]
 ResearchKernel --> StatisticalLayer[FDRPermutationRolling]
 BacktestContext --> PortfolioStateMachine[PortfolioStateMachine]
 StatisticalLayer --> ResearchResult[ResearchResult]
 PortfolioStateMachine --> BacktestResult[BacktestResult]
```

### 5.1 职责划分

| 层 | 技术 | 负责 | 不负责 |
| --- | --- | --- | --- |
| 事实存储 | SQLite | candles、funding、版本和任务结果 | 大规模列式计算 |
| 数据/特征层 | nodejs-polars | filter、sort、pivot、shift、rolling、join、批量表达式 | 持仓状态机 |
| 统计内核 | Float64Array/TypedArray | pair × lag 批量统计、连续内存扫描 | FDR 决策和交易规则 |
| 统计控制层 | TypeScript | FDR、置换、rolling folds、聚合、seed | 数据清洗 |
| 回测执行层 | TypeScript 状态机 | 现金、保证金、开平仓、成本、风控 | 重复特征计算 |

### 5.2 为什么不是“全 Polars”

充分利用 Polars 不等于把所有逻辑改写成 DataFrame：

- long→wide、returns、rolling、join 是 Polars 擅长的批量列式工作。
- 数万个 pair × lag 小表达式会产生明显调度开销，原型已表明不应逐假设调用 `.dot()`。
- 组合回测下一步状态依赖上一时点持仓、现金和候选排序，属于事件状态机。
- 正确方案是让 Polars 一次性产生状态机需要的只读特征矩阵，再让热循环进行 O(1) 数组读取。

## 6. 数据和特征语义

新实现必须冻结以下行为：

1. 所有时间使用 UTC 毫秒。
2. 数据查询保持 `[startTime, endTime)` 半开区间。
3. 未收盘 bar 不进入研究和回测。
4. 不 forward-fill 价格或 funding。
5. pivot 后上市前和缺失 bar 保留 null 及有效位 mask。
6. 研究全局时间轴保持当前“收益 timestamp 并集”；pair 统计只使用两腿有效交集。
7. 回测共同时间轴保持两腿都有 bar 的交集；mark 和成交价都必须精确命中有效价格，缺失时显式跳过，不使用旧价回退。
8. log return 只对有限、正价格计算。
9. funding 缺失继续按当前规则处理，同时在结果中记录缺失率；不能静默伪造。
10. symbols、timestamps 和 pair 枚举顺序必须确定，保证 seed 和结果可复现。
11. FDR 分母保持该折全部 `leader × follower × lag` 假设。

## 7. nodejs-polars 使用策略

### 7.1 版本边界

当前版本为 `nodejs-polars@0.25.2`。已确认项目可用 DataFrame、LazyFrame 和基础表达式能力，但具体 overload 必须以已安装版本类型和契约测试为准。

不在计划中假设不存在的 SQLite Lazy scan；SQLite 查询仍由 `node:sqlite` 执行，再用列数组构造 DataFrame。

首期优先使用稳定的 lazy plan + `collectSync()`。当前约 25 万行规模不足以证明必须使用 streaming；0.25.2 的 streaming 不作为首期承诺。

### 7.2 应由 Polars 完成

- 时间窗过滤、字段投影和确定性排序。
- long candle/funding frame 构造。
- 价格和收益 pivot。
- 批量 log return。
- rolling mean、rolling std 和 z-score 输入。
- funding 与价格时间轴对齐。
- 可安全共享口径的趋势基础特征。
- equity returns、部分结果聚合等无状态指标候选实现。

### 7.3 不应由大量 Polars 小表达式完成

- 每个 pair × lag 单独构造 `.dot()`。
- seed 置换循环。
- BH-FDR 排序控制。
- 组合持仓、现金、保证金和开平仓状态迁移。

### 7.4 API 契约测试

新增 `test/marketFrame.test.ts`，针对安装版本验证：

- pivot 的输入、输出列名和 null 行为。
- shift/log/rolling 表达式的首行和窗口边界。
- long funding 与价格时间轴 join。
- lazy plan 的确定性排序。
- collect 后数值列导出和 null mask。
- 空 frame、单 symbol 和重复 timestamp 的错误行为。

任何 API 试验先进入适配层测试，不把未经验证的调用散落到研究和回测代码。

## 8. 分阶段实施

## Phase 0：冻结语义、统计与性能基线

### 目标

在引入新计算路径前，先建立可自动比较的旧实现基线。

### 文件

- 修改 `bench.ts`、`bench2.ts`、`bench3.ts`。
- 新增 `test/leadLagStats.test.ts`。
- 新增 `test/researchIsolation.test.ts`。
- 扩展 `test/backtest.test.ts`、`test/portfolioBacktest.test.ts`。

### 任务

1. benchmark 固定 datasetVersion、dataCutoff、warmup、重复次数和随机 seed。
2. 输出每阶段 duration、p50/p95、RSS、heapUsed、pair/trade 数和结果摘要哈希。
3. 增加随机多序列默认 FDR 假阳性测试。
4. 增加纯同步相关但无 Lag Edge 的拒绝测试。
5. 增加 BTC raw/residual 分支测试。
6. 修改测试窗数据，验证训练和验证候选不变化。
7. 增加下一 bar open、四笔手续费和逐小时 funding 边界测试。
8. 保存旧实现研究结果和逐笔交易结果为 golden fixture。

### 验收

- 现有 100 项测试不减少。
- 新增统计和时序测试全部通过。
- benchmark 连续运行结果稳定，可区分冷启动与稳定态。
- 所有语义修复单独标注，不与性能等价改造混在同一结果版本中。

## Phase 1：共享 Polars MarketFrame

### 目标

建立研究、回测和寻优共用的列式行情与特征入口。

### 建议新增文件

- `backend/src/frames/types.ts`
- `backend/src/frames/marketFrame.ts`
- `backend/src/frames/polarsAdapter.ts`
- `test/marketFrame.test.ts`

### 输入

- `CandleBar[]`
- `FundingBar[]`
- symbols、startTime、endTime、interval
- datasetVersion、dataCutoff

### 输出

- 排序后的 `timestamps` 和 `symbols`。
- open/close/return/funding 列及有效位 mask。
- `symbol -> columnIndex`。
- 可导出为 `Float64Array` 的列式数据。
- feature engine/version 元数据。

### 任务

1. API/Repository 读取后一次遍历构造列数组，移除按 symbol 重复 `filter`。
2. long frame 只包含计算需要的字段，避免复制无关对象。
3. lazy plan 统一 filter、sort、pivot、returns、rolling 和 funding join。
4. 明确重复 `(symbol,timestamp)` 为数据错误，不用任意聚合掩盖。
5. 保留 null mask；禁止把缺失价格填 0。
6. collect 后尽快释放原始 rows 引用，降低双份内存驻留时间。
7. 输出阶段日志：rows、symbols、range、nullCount、durationMs、rssMb。

### 验收

- 对同一 fixture，新旧 timestamps、有效交集和 log returns 在容差内一致。
- 晚上市、缺口和首行 return 均保持 null/invalid。
- 25 万行构建不产生持续内存增长。
- 研究和回测不再自行重复排序并构建同类行情索引。

## Phase 2：Lead-Lag TypedArray 统计内核

### 目标

消除研究中 pair × lag 的临时数组和重复统计遍历。

### 建议新增文件

- `backend/src/research/matrix.ts`
- `backend/src/research/kernels.ts`
- `backend/src/research/legacyAdapter.ts`
- `test/researchKernel.test.ts`

### 内存布局

优先使用 symbol-major 连续布局：

```text
returns[symbolIndex * timestampCount + timestampIndex]
valid[symbolIndex * timestampCount + timestampIndex]
```

需要通过 benchmark 比较 symbol-major 与 timestamp-major；最终布局以研究扫描和回测读取综合结果决定，不能凭猜测固定。

### 任务

1. 从 MarketFrame 建立确定性 symbols 和 timestamps。
2. 用有效 mask 对每个 pair 构造交集索引或连续区间视图，不构造 row 对象。
3. `evaluate` 改为接收 buffer、mask 和区间，不接收 `slice` 后数组。
4. 一次扫描累计 n、sumX、sumY、sumXX、sumYY、sumXY、方向命中和形态所需统计。
5. 对不同 lag 复用可安全复用的前缀统计。
6. BTC 残差 beta 必须在当前 pair 有效交集上估计；禁止使用固定 beta。
7. 保持 FDR 分母完整，FDR 后再置换。
8. 置换路径复用 buffer，避免每轮 `rotate()` 分配新数组。
9. 为旧新引擎保留内部双跑比较能力；验收完成后生产默认直接使用新 kernel，legacy adapter 不作为回退路径。

### 等价门槛

- leader、follower、lag、relationSign 完全一致。
- overlap 和 hypothesisCount 完全一致。
- correlation、beta 容差建议 `1e-10`。
- score 容差建议 `1e-8`。
- 候选筛选和稳定排序一致。
- 同 seed 结果可复现。
- 常数、全 null、部分 null、短窗口不产生 NaN/Infinity。

### 性能目标

- 52 symbols、2000 bars、12 lag：中位数不高于 3.0s。
- 52 symbols、2000 bars、6 lag、3 folds：中位数不高于 3.0s。
- 结果等价优先于目标耗时；未达到时先 profile，不通过并发掩盖单核问题。

## Phase 3：研究统计与结果语义加固

### 目标

在计算内核稳定后修复当前研究结果元数据问题。

### 修改文件

- `backend/src/research/engine.ts`
- `shared/types.ts`
- `shared/constants.ts`
- `test/rollingResearch.test.ts`

### 任务

1. rolling 聚合保存真实 fold p-value、q-value 和 hypothesisCount，不再输出占位值。
2. 明确并测试循环位移检验的算法定义。
3. 若升级为移动块置换，增加 `strategyVersion`，旧新结果不得共用缓存。
4. 保存每折 train/validation/test 的有效样本数。
5. 保存 featureEngineVersion、seed、datasetVersion 和 dataCutoff。
6. 门槛敏感性报告只展示 `minLagEdge × fdrQ × permutations` 下候选数量和稳定性，不使用回测绩效反向选择门槛。

### 验收

- 统计字段均能追溯到具体 fold。
- 相同数据、配置、版本和 seed 结果一致。
- 空候选运行仍为 completed，并包含完整统计摘要。

## Phase 4：共享 BacktestContext

### 目标

把回测和寻优反复构建的行情索引及特征移出状态机。

### 建议新增文件

- `backend/src/backtest/context.ts`
- `backend/src/backtest/contextCache.ts`
- `test/backtestContext.test.ts`

### Context 内容

- 全局 timestamps 和 timestamp index。
- symbol column index。
- open、close、funding 和有效 mask。
- leader returns、rolling volatility 和 rolling z-score。
- pair beta、spread、sigmaSpread、TP/SL 阈值。
- trend profile 或趋势基础特征矩阵。
- datasetVersion、dataCutoff、featureEngineVersion。

### 任务

1. 使用整数 column/index O(1) 读取价格。
2. `markPrice` 和成交价均按精确 timestamp 读取；缺失价格显式无效，不扫描 Map、不使用最近旧价回退。
3. rolling volatility 与 `evaluateShockSignal` 当前“窗口不含冲击本身”的定义完全一致。
4. beta、spread、sigma 在 context 构建时计算一次。
5. 趋势特征按 symbol/timestamp 预计算或增量构建，移除每次 `filter(timestamp <= t)`。
6. Context cache key 包含 datasetVersion、dataCutoff、symbols、window 和 feature config version。
7. Context 为只读对象；trial 不得修改共享 buffer。

### 验收

- Context 与旧函数对相同 timestamp 返回相同 open、close、funding 和信号。
- 观察 timestamp 之后的数据不影响该时点特征。
- 不同 datasetVersion、dataCutoff 或配置不能命中同一缓存。

## Phase 5：组合回测热循环优化

### 目标

保持交易规则不变，把热循环变为连续数组 O(1) 读取。

### 修改文件

- `backend/src/backtest/portfolioEngine.ts`
- `backend/src/backtest/metrics.ts`
- `backend/src/backtest/signals/leadLag.ts`
- `test/portfolioBacktest.test.ts`

### 任务

1. `runPortfolioBacktest` 可接收预构建 Context；保留原输入适配器。
2. PairRuntime 预存 leader/follower column index、signal、beta、sigma、方向和有效 mask。
3. 移除热循环内 Map 扫描、bars 过滤和 rolling slice。
4. 每 bar 仅扫描未持仓、未 pending 且数据有效的 active pair。
5. 保持严格顺序：
   - 兑现上一 bar 的 pending entry；
   - 逐小时 funding；
   - 先平仓；
   - 生成并排序候选；
   - 风控与资金检查；
   - 排队下一 bar open；
   - 标记权益。
6. 保持 maxPositions、grossNotionalPct 和 symbol net exposure 结果。
7. 交易明细仍由状态机生成；无状态指标可评估 Polars 批量实现，但旧 metrics 路径继续用于对照。
8. 寻优 trial 共享 Context，只重跑状态机。

### 等价门槛

- trades 数量和顺序一致。
- 每笔 entry/exit timestamp、side、reason 一致。
- fees、funding、slippage、PnL 在 `1e-8` 或明确货币容差内一致。
- 每个 equity point 的 openPositions 和风险约束结果一致。
- skipReasons、exitReasons 和 pair attribution 一致。

### 性能目标

- 5 pairs × 1000 bars：中位数不高于 250ms。
- 20 pairs × 5000 bars：中位数不高于 8s。
- 峰值 RSS 不超过旧实现 1.5 倍。
- 同进程连续运行 20 次后 RSS 不持续单调增长。

## Phase 6：统一回测语义与调用路径

### 目标

避免前端、组合回测、寻优和 Paper Trading 展示不同策略。

### 修改文件

- `backend/src/backtest/engine.ts`
- `backend/src/api/research.ts`
- `frontend/src/lib/api.ts`
- `frontend/src/App.tsx`
- `frontend/src/components/backtest/BacktestControls.tsx`
- `shared/types.ts`

### 任务

1. 单配对回测继续作为组合状态机的单配对测试场景；不提供旧同步 HTTP 入口。
2. 明确单配对 `maxPositions` 字段：移除 UI 暴露或修正其语义，不再表示累计开仓次数。
3. 前端正式回测迁移到组合引擎任务接口，即使只选一个 pair。
4. TP/SL、成本地板、趋势过滤和敞口配置与组合/Paper 路径对齐。
5. UI 展示 strategyVersion、featureEngineVersion、datasetVersion、dataCutoff 和缓存状态。
6. 正式研究和回测只暴露异步 runs API；legacy adapter 不作为 HTTP 接口，仅用于内部等价性测试。

### 验收

- 同一 pair、数据和配置经前端、组合 API 和寻优基线得到相同交易结果。
- 前端不再把简化单配对结果误标为正式组合策略结果。

## Phase 7：任务、缓存、Worker 与可观测性

### 目标

避免 CPU 密集研究和寻优阻塞 HTTP，并让重复运行真正命中缓存。

### 修改或新增文件

- `backend/src/api/research.ts`
- `backend/src/repositories/runs.ts`
- `backend/src/services/optimizationManager.ts`
- `backend/src/workers/researchWorker.ts`
- `backend/src/workers/backtestWorker.ts`
- `backend/src/workers/optimizationWorker.ts`

数据回补也只保留 `POST /api/data/backfill/runs` 异步任务接口；旧的 `POST /api/data/backfill` 已移除，前端不保留同步调用。

具体 Worker 是否合并为通用计算 Worker，应以任务消息和资源复用复杂度决定。

### 缓存键

稳定缓存键至少包含：

```text
operation
sortedSymbols
researchOrBacktestConfig
rollingOptions
datasetVersion
dataCutoff
strategyVersion
featureEngineVersion
seed
```

不能只包含 `days` 而遗漏实际 endTime。

### Worker 约束

1. `DatabaseSync` 句柄不可跨 worker 传递。
2. 比较三种方式后选择：
   - worker 自建只读 SQLite 连接；
   - 主线程传可转移 ArrayBuffer；
   - 多 worker 共享只读 SharedArrayBuffer。
3. 先测 structured clone、加载和内存成本，不能默认并行一定更快。
4. 独立 fold/trial 可并行，但 seed 分配必须确定。
5. 主线程统一写任务结果；worker 不并发写研究结果表。
6. 支持取消标记，worker 在 fold、candidate batch 或 trial 边界检查。

### 结构化日志

最低字段：

```text
timestamp
level
module
runId
operation
stage
progress
datasetVersion
dataCutoff
strategyVersion
featureEngineVersion
symbolCount
barCount
pairCount
foldIndex
hypothesisCount
fdrPassedCount
permutationPassedCount
durationMs
rssMb
cacheHit
message
error
```

关键日志：

- frame load/build/collect 阶段耗时和 null 统计。
- 每折假设、FDR、置换和候选统计。
- Context 构建与缓存命中。
- 回测交易、成本、skip/exit 汇总。
- 每个 trial 的配置签名、目标值、交易数和耗时。
- worker 创建、退出、取消和异常。

不在 info 级逐 bar 打日志；指定 run 的 debug 模式才允许逐 bar 记录。

### 验收

- cache 命中时不重复执行研究或回测。
- 不同数据截止时间绝不命中同一缓存。
- 长任务运行时 `/api/health` 保持响应。
- 取消后不启动新 fold/trial，已完成结果仍可查询。
- 失败任务保存 stage、错误和已完成进度。

## 9. 测试矩阵

### 9.1 MarketFrame

- 输入乱序时输出确定性排序。
- 重复 timestamp 明确报错。
- 晚上市数据保留前段 null。
- 中间缺口不填值。
- log return 首行无效。
- rolling 窗口边界与旧实现一致。
- funding join 与半开区间一致。
- DataFrame collect 后数值及 mask 正确。

### 9.2 Research Kernel

- 合成 lag-2 配对恢复。
- inverse relation 恢复。
- 纯同步相关拒绝。
- 独立随机序列候选接近 0。
- 常数序列不产生非有限值。
- BTC raw/residual 分支正确。
- Pair 有效交集和 overlap 正确。
- 旧新相关、beta、edge、shape、accuracy 等价。
- FDR 分母不因预筛而缩小。
- 同 seed 置换可复现。
- 修改测试窗不影响此前候选。

### 9.3 Backtest Context

- O(1) 精确价和 last-valid index 与旧语义一致。
- rolling z 不读取冲击之后数据。
- beta、spread、sigma 与旧实现一致。
- funding 小时索引正确。
- 趋势特征无未来数据。
- cache 不跨版本、截止时间和配置。

### 9.4 Portfolio Backtest

- 信号 bar 后一根 bar open 成交。
- 同 bar 先平后开。
- 四笔手续费口径。
- funding 每小时只结算一次。
- 最大并发持仓。
- 总名义和单标的净敞口。
- 缺价格时整组跳过或按已定义规则处理。
- 回测结束强制平仓。
- 逐笔交易和权益 golden 对照。
- skipReasons、exitReasons 和归因一致。

### 9.5 Optimization 与 Worker

- 多 trial 共享 Context 但不互相污染。
- 同参数命中 trial cache。
- 同 seed 得到同一推荐参数。
- test window 不参与参数选择。
- 取消后不启动新 trial。
- worker 异常正确落库。
- API 健康检查不被 CPU 任务阻塞。

## 10. Benchmark 方法

### 10.1 固定条件

- 记录 CPU、Node 版本、nodejs-polars 版本和 commit。
- 固定数据库快照或 datasetVersion。
- 固定 dataCutoff、symbols、seed 和配置。
- 每个场景至少一次 warmup、五次正式运行。
- 报告 p50、p95、最小值、最大值、RSS peak、heap peak。
- 同时记录结果摘要，防止“更快但少算”。

### 10.2 阶段计时

研究：

```text
sqlLoad
frameBuild
lazyCollect
matrixBuild
pairLagScan
fdr
permutation
foldAggregation
serialization
```

回测：

```text
sqlLoad
frameBuild
contextBuild
trendBuild
runtimeBuild
stateLoop
metrics
serialization
```

### 10.3 失败判定

出现以下任一情况不得切换默认引擎：

- 结果超出等价容差。
- 候选、交易或风控结果无法解释地变化。
- 峰值 RSS 超过旧实现 1.5 倍。
- 重复运行出现持续内存增长。
- 目标场景性能没有显著改善。
- 需要降低统计门槛才能达到业务展示效果。

## 11. 缓存与版本

新增或明确以下版本：

- `strategyVersion`：统计和交易规则版本。
- `featureEngineVersion`：特征与计算引擎版本。
- `datasetVersion`：数据覆盖版本。
- `trendConfigVersion`：趋势配置版本。

规则：

1. 仅浮点实现变化且结果等价时，可只提升 featureEngineVersion。
2. 置换、残差、FDR、信号、成本或交易规则变化时必须提升 strategyVersion。
3. 所有缓存键包含上述适用版本。
4. 旧结果可读但不可冒充新版本缓存。
5. 结果 JSON 显示版本、截止时间、seed 和是否来自缓存。

## 12. 发布与回滚

### 12.1 发布顺序

1. 契约测试和 benchmark 使用新 MarketFrame。
2. 研究内核 shadow compare。
3. 研究 runs 切换新引擎。
4. BacktestContext shadow compare。
5. 组合回测和 optimizer 切换。
6. 前端正式回测切换组合任务接口。
7. Paper Trading 最后接入共享 Context/特征。

### 12.2 Shadow compare

同一输入双跑，记录：

- 研究候选集合差异。
- 每项统计指标差异。
- 逐笔交易首次差异位置。
- equity 最大绝对/相对误差。
- 两条路径耗时和内存。

等价性对照只用于验收，不提供旧同步 API 兼容层；生产结果由新架构生成。

### 12.3 回滚

- 任务失败明确落库，用户可重试；不通过旧同步 API 回退。
- legacy adapter 和旧结果仅作为内部对照资料，不参与生产缓存命中。
- 新旧对照数据按 engine version 隔离。
- Worker 故障不自动回退后再重复执行同一昂贵任务；任务应明确失败或由用户重试。
- 回滚后保留差异日志，便于定位首个不一致阶段。

## 13. 风险与控制

### 13.1 Polars API 和原生依赖

风险：0.25.2 API overload、null 行为或原生平台包与预期不同。

控制：集中适配层、契约测试、部署平台 CI；不知道的 API 不写入生产代码。

### 13.2 双份内存

风险：SQLite rows 和 DataFrame 同时驻留。

控制：列投影、列数组构造、及时释放 rows、记录 RSS；必要时再评估 Parquet 缓存，不提前增加复杂度。

### 13.3 Null 语义漂移

风险：pivot 后填 0 或 forward-fill 改变相关、overlap 和回测。

控制：显式有效 mask、golden 测试、禁止隐式填充。

### 13.4 浮点顺序

风险：列式聚合和旧循环累加顺序不同。

控制：预先定义容差；候选门槛附近额外输出差值，不能简单放宽断言。

### 13.5 市场没有有效 Edge

风险：优化后仍经常返回 0 pair。

控制：保留真实分布诊断和空结果摘要；性能优化不承担创造统计关系的职责。

### 13.6 Worker 复制与并发

风险：复制大型 frame 抵消计算收益，或并发导致内存峰值。

控制：先 benchmark 自建连接、transfer buffer 和 shared buffer；限制 worker 数；按任务预算调度。

### 13.7 策略语义混入性能改造

风险：置换、TP/SL 或缺失值修复造成结果变化，却被误认为新引擎误差。

控制：性能等价提交与策略修复分开；策略修复提升 strategyVersion。

## 14. 文件级改动清单

### 新增

- `backend/src/frames/types.ts`
- `backend/src/frames/polarsAdapter.ts`
- `backend/src/frames/marketFrame.ts`
- `backend/src/research/matrix.ts`
- `backend/src/research/kernels.ts`
- `backend/src/research/legacyAdapter.ts`
- `backend/src/backtest/context.ts`
- `backend/src/backtest/contextCache.ts`
- `backend/src/workers/researchWorker.ts`
- `backend/src/workers/backtestWorker.ts`
- `backend/src/workers/optimizationWorker.ts`
- `test/marketFrame.test.ts`
- `test/researchKernel.test.ts`
- `test/backtestContext.test.ts`
- `test/leadLagStats.test.ts`
- `test/researchIsolation.test.ts`
- `test/backtestEquivalence.test.ts`

### 修改

- `backend/src/api/research.ts`
- `backend/src/research/engine.ts`
- `backend/src/backtest/engine.ts`
- `backend/src/backtest/portfolioEngine.ts`
- `backend/src/backtest/metrics.ts`
- `backend/src/backtest/signals/leadLag.ts`
- `backend/src/features/trendCache.ts`
- `backend/src/optimization/optimizer.ts`
- `backend/src/services/optimizationManager.ts`
- `backend/src/repositories/runs.ts`
- `shared/constants.ts`
- `shared/types.ts`
- `frontend/src/lib/api.ts`
- `frontend/src/App.tsx`
- `frontend/src/components/backtest/BacktestControls.tsx`
- `test/leadLag.test.ts`
- `test/rollingResearch.test.ts`
- `test/backtest.test.ts`
- `test/portfolioBacktest.test.ts`
- `test/optimizer.test.ts`
- `bench.ts`
- `bench2.ts`
- `bench3.ts`

文件名是建议边界；实施中可以在不改变职责的前提下合并少量适配文件，但不得把 Polars、统计、状态机和 API 再次集中到单一大文件。

## 15. 分阶段检查清单

### Phase 0

- [x] 固定 benchmark 输入和输出摘要。
- [x] 补齐统计、时间隔离、费用和 funding 测试。
- [x] 保存旧实现 golden。

### Phase 1

- [x] Polars 适配层契约测试通过。
- [x] MarketFrame 保持排序、null 和时间边界。
- [x] 内存峰值有记录。

### Phase 2

- [x] TypedArray kernel 与旧 evaluate 等价。
- [x] 无临时 pair rows 和 lag slices。
- [x] 研究性能达到门槛或有 profile 解释。

### Phase 3

- [x] rolling 输出真实统计字段。
- [x] strategy/engine version 正确升级。
- [x] 空结果具备完整摘要。

### Phase 4

- [x] Context O(1) 读取。
- [x] rolling signal 和 trend 无未来数据。
- [x] cache 不跨版本。

### Phase 5

- [x] 旧单配对实现与组合状态机在共同语义配置下逐笔交易和权益等价，并有新 Context golden 回归。
- [x] 热循环无 Map 扫描和 bars filter。
- [x] 回测性能和内存达标。

### Phase 6

- [x] 前端、组合、寻优和 Paper 规则口径明确。
- [x] legacy 研究 adapter 和旧单配对回测仅作为内部等价性回归，不是生产或兼容入口。
- [x] UI 显示版本与数据截止时间。

### Phase 7

- [x] cache 先查后算。
- [x] Worker 不传 DatabaseSync。
- [x] 进度、取消和错误可查询。
- [x] API 健康检查不被阻塞。
- [x] 结构化日志完整。

验收记录（2026-08-06，Node `v23.7.0`、nodejs-polars `0.25.2`、seed `20260805`）：固定数据集 `local-candles-20260805T1200Z-v1`，`dataCutoff=2026-08-05T13:00:00.000Z`，每场景 1 次 warmup + 5 次正式运行。研究 `52x720/lag6` p50 `1027.6ms`、p95 `1037.9ms`，研究 `52x2000/lag12` p50 `1960.0ms`、p95 `1966.8ms`，rolling 3 folds p50 `2520.9ms`、p95 `2542.2ms`；组合回测 `20 pairs x 5000 bars` Context 构建 `766.4ms`、状态循环 p50 `33.2ms`、p95 `33.4ms`、RSS peak `595.4MB`。组合场景 trades 依次为 `175 / 289 / 871 / 1851`。20 次重复回测 RSS `606.4MB -> 614.7MB`，未出现单调增长。组合回测 cold/shared context 的 `10 pairs x 3000 bars` 状态循环 p50/p95 分别为 `6461.0/6483.1ms` 与 `11.5/11.6ms`（cold 含每次 Context 构建，shared 已 warmup Context 和 pair features）。当前权益会计、交易/权益 golden 和 benchmark 按 `lead-lag-portfolio-v5` 及 schema v6 验收。

## 16. 统一质量门槛

每个实施阶段至少执行：

```bash
npm run typecheck
npm test
npm run build
npm run build:api
```

性能 benchmark 不建议放入普通单元测试作为严格时间断言，以免 CI 机器差异导致抖动；应作为固定环境 nightly 或手动 release gate，并保存 artifact。

## 17. 完成定义

满足以下全部条件才认为本轮优化完成：

1. 生产研究通过共享 MarketFrame 和新统计内核运行。
2. Polars 负责适合列式执行的数据准备、收益、rolling 和 join。
3. Pair × Lag 扫描不再大量创建临时数组。
4. 组合回测热循环使用预计算 Context 和 O(1) 列读取。
5. 寻优 trials 共享只读 Context，不重复构建特征。
6. 旧新研究结果在定义容差内等价。
7. 旧新组合回测逐笔交易和权益在定义容差内等价。
8. 研究和组合回测达到性能目标，或经 profile 证明目标需基于硬件重新校准并完成评审。
9. 缓存包含数据截止时间和全部版本，不跨版本误命中。
10. CPU 密集长任务不再阻塞 HTTP 主线程。
11. 前端正式回测与组合/Paper/optimizer 策略口径一致。
12. 结构化日志、进度、取消、失败和回滚路径可用。
13. 原有测试不删除、不放宽，新增等价与统计测试通过。
14. `npm run typecheck`、`npm test`、`npm run build`、`npm run build:api` 全部通过。
15. 空候选结果仍被视为合法研究结论，不通过降低统计门槛伪造产出。
