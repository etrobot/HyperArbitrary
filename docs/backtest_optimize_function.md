# 研究与回测参数联合优化功能落地计划

> 状态：规划稿，不代表功能已实现  
> 目标页面：回测页  
> 目标模式：研究参数与交易/回测参数联合优化  
> 当前基线：`lead-lag-research-v8-5m-daily-rolling-score`、`lead-lag-portfolio-v11-5m-daily-score-topk`、`trend-5m-v2`、schema v15

## 1. 背景与目标

当前项目已经具备以下基础能力：

- 滚动 Lead-Lag 研究、FDR、置换检验和连续评分；
- 静态组合回测与动态 walk-forward 回测；
- 交易参数优化后端，包括粗采样、坐标下降、多起点、敏感度、Worker、任务 API 和 SQLite 持久化；
- 回测页配置、任务轮询、动态市场池、净值与交易明细展示。

现有参数优化仍有三个关键限制：

1. 只优化固定配对集合上的 8 个交易参数，不搜索研究参数；
2. 使用单次 60%/20%/20% 时间切分，`folds: 3` 目前只是结果元数据，不是三折参数验证；
3. 后端已有优化 API，但回测页尚未接入，用户无法配置、观察、应用或复核优化结果。

本功能的目标不是“找到历史收益最高的一组数字”，而是：

1. 在每个历史决策时点只使用当时可见的数据；
2. 联合评估“如何发现配对”和“如何执行交易”；
3. 用滚动样本外表现、成本压力和参数稳定性筛选配置；
4. 输出可解释、可复现、可审计的候选，而不是单一收益峰值；
5. 在回测页完成配置、运行、结果分析、参数应用和独立 walk-forward 复核。

### 1.1 成功定义

功能成功需要同时满足：

- 测试窗从未参与参数选择；
- 联合搜索在可控预算内完成，不执行研究轴与交易轴的完整笛卡尔积；
- 相同数据版本、截止时间、版本号、配置和 seed 得到相同结果；
- 每个推荐参数都能追溯到研究候选、逐折指标、成本场景和淘汰原因；
- 推荐参数必须经过独立测试窗，并可继续运行 walk-forward 复核；
- “回报很差”能被拆解成研究无稳定 edge、信号不足、成本过高、仓位限制、回撤过大等具体原因。

## 2. 范围与边界

### 2.1 本功能包含

- 研究参数外层搜索；
- 交易/回测参数内层搜索；
- 嵌套时间序列验证；
- 基准、保守、极端三档成本压力；
- 稳健目标函数、硬约束和候选淘汰；
- 联合任务异步执行、取消、超时、恢复和增量结果；
- 优化结果、Top trials、敏感度和逐折证据展示；
- 应用最优研究与回测参数；
- 应用后启动现有 walk-forward 进行独立复核。

### 2.2 本功能不包含

- 不自动推送配置到 Paper Trading；
- 不连接实盘账户，不下单；
- 不用最终测试窗反复调参；
- 不自动把历史收益最高的候选标为推荐；
- 不伪造历史盘口或 impact 滑点；
- 不替换已有静态优化和 walk-forward；
- 不在浏览器中执行研究或回测计算；
- 不引入完整研究轴 × 交易轴笛卡尔积；
- 不修改任何大模型 prompt。

## 3. 仓库现状与缺口

### 3.1 已有能力

| 能力 | 当前实现 | 可复用程度 |
| --- | --- | --- |
| 滚动研究 | `backend/src/research/engine.ts` | 高 |
| 静态组合回测 | `backend/src/backtest/portfolioEngine.ts` | 高 |
| 动态回测 | `backend/src/backtest/dynamicPortfolioEngine.ts` | 作为最终复核 |
| 回测上下文 | `backend/src/backtest/context.ts`、`contextCache.ts` | 高 |
| 交易搜索空间 | `backend/src/optimization/searchSpace.ts` | 高，需扩展类型 |
| 现有优化器 | `backend/src/optimization/optimizer.ts` | 保留为内层和兼容模式 |
| 当前目标函数 | `backend/src/optimization/objective.ts` | 需扩展 |
| 优化任务 | `backend/src/services/optimizationManager.ts` | 需扩展生命周期 |
| 优化 API | `backend/src/api/optimization.ts` | 需扩展联合请求 |
| 优化表 | `optimization_runs/trials/sensitivity` | 需扩展逐折与研究候选 |
| 回测页 | `frontend/src/components/backtest/BacktestPage.tsx` | 自然接入点 |
| 前端 API | `frontend/src/lib/api.ts` | 尚无 optimization 封装 |

### 3.2 必须明确的现状

- `OptimizationAxis.key` 当前限定为 `keyof PortfolioBacktestConfig`，不能表达研究参数；
- `DEFAULT_SEARCH_AXES` 当前只有 8 个交易参数；
- `runOptimization()` 只接收固定 `pairs`，不会为每组研究参数重新发现配对；
- 当前 optimizer 采用固定 60/20/20 切分；
- 短于 60 个时间点时，当前实现会让 train、validation、test 使用同一个窗口；
- 当前目标函数为：

```text
objective = sharpe - abs(maxDrawdownPct) / 100 - lowTradePenalty
```

- 当前历史回测默认没有历史 impact 滑点，`slippageBps` 在现有优化中固定不搜；
- optimization trials 在任务完成后批量落库，服务重启恢复和 wall-clock 超时尚未实现；
- 回测页已经有研究参数输入，但没有联合优化任务入口和结果区。

## 4. 总体架构

联合优化采用“外层研究候选 + 内层交易参数”的分层搜索。这里的“联合”表示最终候选同时包含研究参数和交易参数，不表示对所有轴做完整排列组合。

```mermaid
flowchart LR
  User["回测页：联合优化配置"] --> Estimate[预算与数据可用性检查]
  Estimate --> Create[创建异步任务]
  Create --> Split[生成嵌套时间折]
  Split --> Outer[研究参数外层搜索]
  Outer --> Research[每折只用历史数据运行研究]
  Research --> Gate[研究候选门槛]
  Gate --> Inner[交易参数内层优化]
  Inner --> Cost[多成本场景回测]
  Cost --> Rank[稳健目标排名]
  Rank --> Sensitivity[邻域与敏感度]
  Sensitivity --> Freeze[冻结联合配置]
  Freeze --> Holdout[最终测试窗一次评估]
  Holdout --> Result[结果与审计证据]
  Result --> Apply[应用参数]
  Apply --> WalkForward[独立 Walk-forward 复核]
```

### 4.1 任务模式

保留两种模式：

- `trade_only`：兼容现有 API，输入固定配对，仅搜索交易参数；
- `joint`：新增模式，外层搜索研究参数，每折动态产生配对，内层搜索交易参数。

默认不移除、不重命名现有交易优化入口和结果字段。联合模式通过新字段扩展，避免已有调用方失效。

## 5. 参数空间设计

### 5.1 研究参数空间

首版允许搜索：

| 参数 | 建议默认候选 | 单位 | 说明 |
| --- | --- | --- | --- |
| `lookbackBars` | 5、7、10、14 天 | 5m bar | 越大越稳定，但受历史长度限制 |
| `maxLagBars` | 2、4、6、8、12 小时 | 5m bar | 直接影响假设数和研究耗时 |
| `minOverlapBars` | 2、3、5 天 | 5m bar | 必须小于 lookback 的有效训练长度 |
| `fdrQ` | 0.05、0.10、0.15、0.20 | 比例 | 只影响统计状态，不应清空连续评分 |
| `permutations` | 100、250、500 | 次 | 主要影响置信度与运行成本 |
| `maxPairs` | 5、10、20、30 | 对 | 作为交易候选池上限 |
| `minLagEdge` | 0、0.0025、0.005、0.01 | 比例 | 研究输出与执行最低 edge 需区分命名 |

首版固定：

- `trainRatio`：固定现有默认值，避免同时改变样本定义和参数；
- rolling folds：由联合优化验证协议控制，不作为自由搜索轴；
- 市场池模式：由任务级配置指定，不在同一任务内部搜索；
- 数据时间粒度：固定 5m；
- 趋势配置版本：固定当前版本，只作为缓存与复现字段。

### 5.2 交易参数空间

沿用当前 8 个轴：

| 参数 | 当前范围 | 步长 |
| --- | --- | --- |
| `positionPct` | 0.05–0.50 | 0.05 |
| `maxPositions` | 1–10 | 1 |
| `signalZ` | 1.5–3.5 | 0.5 |
| `takeProfitSigmaMult` | 1.0–4.0 | 0.5 |
| `stopLossSigmaMult` | 1.5–5.0 | 0.5 |
| `maxHoldBars` | 4–24 小时 | 2 小时 |
| `costFloorMultiple` | 1–6 | 1 |
| `leverage` | 1–3 | 1 |

继续固定以下风险与数据口径参数：

- `initialCapital`；
- `feeRate`；
- `maxSymbolExposurePct`；
- `grossNotionalPct`；
- `trendFilter`；
- `seed`；
- 基础 `slippageBps`。

固定不代表忽略。手续费、总名义上限、单标的风险和成本压力都参与回测与候选约束，只是不让优化器通过调低成本假设来制造高收益。

### 5.3 参数依赖约束

启动前完成以下校验：

- `minOverlapBars + maxLagBars + validationBuffer <= lookbackBars`；
- `maxHoldBars` 必须为整数 bar 或 `null`；
- `positionPct * maxPositions` 不得明显超过 `grossNotionalPct * leverage` 的可执行范围；
- `maxPairs >= maxPositions`，否则给出警告并在预算估算中说明；
- `fdrQ` 必须在 `(0, 1]`；
- `permutations`、`maxPairs`、bar 参数必须为正整数；
- 研究窗口、验证窗口和最终测试窗必须拥有足够的已收盘 bar；
- 自定义轴只接受后端白名单键，不允许通过动态键修改任意配置字段。

### 5.4 前端展示单位

后端和持久化仍使用 bar 与比例；前端转换为：

- `lookbackBars` → 天；
- `maxLagBars`、`maxHoldBars` → 小时；
- `fdrQ`、`positionPct` → 百分比；
- `slippageBps` → bps。

请求前统一转回后端单位，转换逻辑必须有单元测试，避免 UI 显示值和实际运行值不一致。

## 6. 搜索算法

### 6.1 为什么不能直接联合网格

研究参数会改变：

- 每折需要的历史长度；
- 统计假设数量；
- 配对排行和方向；
- 最终进入回测的 symbols 与 pairs；
- 每个交易 trial 的上下文构建成本。

即使每个研究轴只取 3 个值，7 个研究轴也有 `3^7 = 2187` 组；再乘 400 个交易 trials，将产生约 87 万次组合回测，还未包含滚动折和成本压力场景，无法作为交互功能使用。

### 6.2 分层预算算法

建议分五阶段：

#### 阶段 A：研究候选生成

- 使用固定 seed 的分层随机采样或拉丁超立方；
- 强制包含当前配置、各轴中点和少量边界锚点；
- 候选先做静态合法性校验和历史长度校验；
- 预算由 `maxResearchCandidates` 控制，默认 12，最大 40。

#### 阶段 B：廉价研究筛选

- 降低 permutations 或只在部分 folds 执行昂贵检验；
- 计算排行覆盖率、有效 pair 数、方向一致性、lag 稳定性和 selection rate；
- 淘汰没有足够候选、稳定性过低或数据覆盖不足的研究配置；
- 保留 Top K，默认 4，最大 10。

廉价筛选的统计结果不能作为最终报告中的严格 p-value。进入最终候选后必须用任务配置指定的完整 permutations 重算。

#### 阶段 C：交易参数内层优化

- 对每个入围研究配置复用现有粗采样、坐标下降、多起点；
- 每个研究候选拥有独立交易预算；
- 复用同一研究候选和折的配对结果；
- 复用 MarketFrame/BacktestContext，不重复 pivot 同一批行情；
- 使用验证折稳健目标选择交易参数。

#### 阶段 D：邻域与成本压力

- 对联合候选执行交易参数邻域敏感度；
- 对重要研究参数执行单轴邻域重算；
- 运行 0、2、5 bps 三档压力；
- 计算折间离散度、参数平台宽度和最坏成本场景。

#### 阶段 E：冻结与最终测试

- 根据内层滚动验证冻结研究参数与交易参数；
- 使用完整研究计算重建最终测试窗所需配对；
- 最终测试窗只运行一次；
- 测试结果不反馈到搜索、敏感度或排名；
- 测试失败仍保存任务结果，但标记 `not_recommended`。

### 6.3 预算档位

| 档位 | 研究候选 | 入围研究候选 | 每候选交易 trials | 内层 folds | 用途 |
| --- | ---: | ---: | ---: | ---: | --- |
| 快速 | 8 | 3 | 60 | 2 | UI 冒烟、方向判断 |
| 标准 | 12 | 4 | 120 | 3 | 默认 |
| 深度 | 24 | 6 | 250 | 4 | 离线研究 |

实际预计工作量：

```text
estimatedBacktests
  = selectedResearchCandidates
  * tradeTrialsPerCandidate
  * innerFolds
  * costScenarios
  + sensitivityRuns
  + finalHoldoutRuns
```

任务创建前返回估算值和预算是否允许。超出服务端上限时返回 400，不在运行中无边界扩张。

## 7. 时间切分与防未来数据

### 7.1 嵌套时间序列协议

整个任务时间区间分为：

- 开发区间：用于研究候选和交易参数选择；
- 最终测试区间：全程封存，只在联合配置冻结后使用一次。

开发区间内部使用 expanding 或 rolling folds：

```mermaid
flowchart TB
  F1Train[Fold1训练历史] --> F1Valid[Fold1验证]
  F1Valid --> F2Train[Fold2扩展训练历史]
  F2Train --> F2Valid[Fold2验证]
  F2Valid --> F3Train[Fold3扩展训练历史]
  F3Train --> F3Valid[Fold3验证]
  F3Valid --> Freeze[冻结联合配置]
  Freeze --> Test[最终测试]
```

每折遵循：

1. 研究只读取该折 `researchCutoff` 之前已收盘的数据；
2. 市场池只使用当时可获得的历史日 K、记录快照或官方归档；
3. 配对排行在训练段产生；
4. 配对最早从下一根 bar 或下一决策窗口生效；
5. 验证回测不能使用验证段末尾才计算出的配对；
6. funding 仅使用当时已经发生的逐小时记录；
7. 所有查询区间统一为 `[startTime, endTime)`；
8. `close_timestamp > dataCutoff` 的 candle 必须排除。

### 7.2 最低数据要求

禁止沿用当前 optimizer 在 `n < 60` 时 train/validation/test 同窗的退化行为。联合模式必须：

- 在创建任务时计算最严格研究候选所需 bar；
- 至少拥有完整 warmup、两个内层验证窗口和一个最终测试窗口；
- 任一折研究样本不足时标记该折无效；
- 有效折少于任务配置下限时淘汰候选；
- 整个任务都无法形成最低折数时返回明确错误，不输出推荐参数。

### 7.3 必须通过的隔离测试

- 修改最终测试窗价格，不改变 `bestResearchConfig`；
- 修改最终测试窗价格，不改变 `bestBacktestConfig`；
- 修改最终测试窗价格，不改变 trials 和敏感度；
- 在研究 cutoff 后追加强相关数据，不改变该折配对排行；
- 在验证窗口后追加数据，不改变较早折的交易；
- 未收盘 bar 不进入研究、信号和交易；
- selection 不在 `effectiveFrom` 之前开仓。

## 8. 目标函数、约束与推荐规则

### 8.1 当前目标函数的保留与扩展

当前 `selectionObjective()` 可作为单折基础分：

```text
baseFoldScore
  = sharpe
  - abs(maxDrawdownPct) / 100
  - lowTradePenalty
```

联合优化的候选总分建议为：

```text
robustScore
  = median(validFoldBaseScore)
  - 0.35 * foldScoreDispersion
  - 0.50 * worstFoldDrawdownRatio
  - 0.25 * costFragility
  - 0.20 * parameterSensitivity
  + 0.10 * pairStability
```

字段定义：

- `foldScoreDispersion`：验证折 base score 的稳健离散度；
- `worstFoldDrawdownRatio`：最差折最大回撤绝对值；
- `costFragility`：0 bps 到 5 bps 目标下降幅度；
- `parameterSensitivity`：最佳点相邻参数的目标跨度；
- `pairStability`：selection rate、方向一致性、lag 稳定性的归一化组合。

权重首版作为服务端版本化常量，不在前端自由输入。避免用户对目标函数继续寻优，形成第二层过拟合。

### 8.2 硬约束

候选出现以下任一情况时不参与推荐排名：

- 有效验证折少于要求；
- 验证总交易数少于最低阈值；
- 任一关键折最大回撤超过任务限制；
- 5 bps 场景下无交易或严重失效；
- 可用市场/配对覆盖率低于限制；
- 研究无有效候选配对；
- 参数违反杠杆、总名义或单标的敞口约束；
- 非有限指标、Worker 错误或部分结果缺失。

最低交易数应按折长度归一，不能对一天和十天窗口都固定为 10。建议配置为：

```text
minTrades = max(10, ceil(validationDays * minTradesPerDay))
```

### 8.3 推荐状态

结果状态分为：

- `recommended`：验证、成本压力、敏感度和测试均通过；
- `watch`：存在警告，但仍有足够样本和可解释表现；
- `not_recommended`：测试失效、回撤过高、成本脆弱或稳定性不足；
- `insufficient_data`：无法形成最低时间折；
- `failed`：计算或基础设施错误。

测试窗只影响最终推荐状态，不用于重新选择第二名。否则等价于继续使用测试集调参。

## 9. 成本与可执行性

### 9.1 成本场景

每个入围联合候选至少评估：

| 场景 | 手续费 | 滑点 | Funding |
| --- | --- | --- | --- |
| 基准 | 当前 taker fee | 0 bps | 历史已知值 |
| 保守 | 当前 taker fee | 2 bps/腿 | 历史已知值 |
| 极端 | 当前 taker fee | 5 bps/腿 | 历史已知值 |

2 bps 和 5 bps 已有共享常量，可直接作为压力场景。这里的滑点是压力假设，不宣称重建了历史盘口。

### 9.2 排名口径

- 研究页面可以展示基准场景；
- 推荐排名以保守或最坏场景为核心；
- 结果展示基准到极端的收益、Sharpe、回撤和交易数变化；
- `costShareOfGrossPnl` 过高时必须警告；
- 如果只有零滑点场景盈利，则状态不得为 `recommended`。

## 10. 后端落地

### 10.1 共享类型

修改 `shared/types.ts`：

- 保留现有 `OptimizationAxis`，用于 `trade_only` 兼容；
- 新增 `ResearchOptimizationAxis`；
- 新增 `TradeOptimizationAxis` 或带 `group` 的联合轴；
- 新增 `JointOptimizationRequest`；
- 新增 `JointOptimizationBudget`；
- 新增 `JointOptimizationFoldResult`；
- 新增 `ResearchCandidateResult`；
- 新增 `CostScenarioMetric`；
- 扩展 `OptimizationResult` 或新增 `JointOptimizationResult`；
- 新增明确的任务 stage 联合类型。

推荐结果至少包含：

```text
mode
bestResearchConfig
bestBacktestConfig
bestValidation
test
folds
costScenarios
researchCandidates
trials
sensitivity
warnings
recommendationStatus
datasetVersion
dataCutoff
researchStrategyVersion
portfolioStrategyVersion
featureEngineVersion
trendConfigVersion
seed
completedAt
```

### 10.2 参数注册表

扩展 `backend/src/optimization/searchSpace.ts`：

- 交易轴继续由 `DEFAULT_SEARCH_AXES` 提供；
- 新增研究轴白名单；
- 每个轴声明类型、单位、范围、步长或离散候选；
- 增加 `normalizeAxis()`、`validateAxis()` 和依赖约束；
- 增加稳定的联合签名；
- `log` 轴只有在采样器真正支持时才开放，否则不在 API 中接受。

### 10.3 时间切分

新增 `backend/src/optimization/timeSeriesSplitter.ts`：

- 生成开发区间与最终测试区间；
- 生成 expanding/rolling folds；
- 计算每折 research warmup、selection 生效点和验证区间；
- 严格校验时间单调、非重叠和最低 bar；
- 为测试提供纯函数接口。

现有 optimizer 的 `splitWindows()` 改为调用共享 splitter，或保留旧逻辑仅服务 `trade_only`。联合模式不得复制一套边界计算。

### 10.4 联合编排

新增 `backend/src/optimization/jointOptimizer.ts`，职责：

1. 生成研究候选；
2. 执行廉价筛选；
3. 对入围候选运行完整滚动研究；
4. 将每折配对交给交易内层 optimizer；
5. 聚合折指标和成本场景；
6. 计算稳健目标；
7. 执行研究与交易参数敏感度；
8. 冻结最优配置；
9. 运行最终测试；
10. 返回完整审计结果。

不要把联合逻辑直接塞入 `optimizer.ts`。现有 optimizer 应继续负责固定配对、固定研究结果下的交易参数搜索。

### 10.5 研究缓存

研究缓存键至少包含：

```text
cacheNamespace
operation
marketUniverseMode
symbols
researchConfig
foldStart
foldCutoff
datasetVersion
researchStrategyVersion
trendConfigVersion
seed
```

相同研究候选和 fold 只计算一次。交易 trial 缓存键在现有字段基础上增加：

- 研究候选签名；
- pair selection hash；
- fold；
- cost scenario；
- 交易参数；
- portfolio 和 feature engine 版本。

### 10.6 Worker 与任务管理

扩展 `backend/src/services/optimizationManager.ts`：

- 支持 `joint` job；
- stage 从单一 `worker` 扩展为可读阶段；
- 增加 wall-clock 超时；
- 保留 `SharedArrayBuffer` 协作取消；
- 服务启动时恢复或明确终止遗留 running 任务；
- 队列设置全局并发上限；
- 主线程统一写 SQLite；
- trials、research candidates 和 folds 增量落库；
- 终态更新必须防止 cancelled 被 late completed 覆盖。

建议 stage：

```text
queued
validating
preparing_data
sampling_research
screening_research
optimizing_trades
stress_testing
sensitivity
final_holdout
persisting
completed
failed
cancelled
```

### 10.7 API

扩展现有异步路由，不新增同步重计算接口：

- `POST /api/optimization/runs`
- `GET /api/optimization/runs/:id`
- `GET /api/optimization/runs/:id/trials`
- `POST /api/optimization/runs/:id/cancel`

计划新增：

- 请求中的 `mode: "trade_only" | "joint"`；
- 研究轴、交易轴、预算和验证协议；
- trials 分页与过滤；
- research candidates 和 folds 查询；
- latest completed 查询，或继续由前端 localStorage 恢复活动 run；
- 服务端预算估算和严格 body 校验。

联合模式不要求客户端传固定 `pairs`。它应传市场池规则，由每个研究候选在每折重新产生配对。`trade_only` 保持现有至少两个 symbol 的配对输入。

### 10.8 请求示意

以下只是计划中的请求形状，不是当前已存在 API：

```json
{
  "mode": "joint",
  "startTime": 0,
  "endTime": 0,
  "marketUniverseMode": "daily_candle_notional",
  "fallbackPolicy": "strict",
  "baseResearchConfig": {},
  "baseBacktestConfig": {},
  "researchAxes": [],
  "tradeAxes": [],
  "validation": {
    "innerFolds": 3,
    "finalTestRatio": 0.2,
    "minValidFolds": 2
  },
  "costScenariosBps": [0, 2, 5],
  "budget": {
    "preset": "standard"
  },
  "seed": 7,
  "backfill": true
}
```

实现时必须由共享类型和运行时校验共同约束，不能直接把 body 断言成 TypeScript 类型。

## 11. 数据库与兼容性

### 11.1 Schema 策略

当前 schema v15 不执行自动迁移，版本不匹配会拒绝启动。联合优化落地前必须明确二选一：

1. 提供一次性迁移脚本，并保留已有行情与任务；
2. 明确开发环境备份并重建数据库。

不能只修改 `CREATE TABLE IF NOT EXISTS` 后提升版本，因为旧表不会自动增加字段。

### 11.2 表设计

保留：

- `optimization_runs`；
- `optimization_trials`；
- `optimization_sensitivity`。

建议新增：

- `optimization_research_candidates`：研究配置、状态、分数、配对摘要、淘汰原因；
- `optimization_fold_results`：研究候选、交易 trial、fold、成本场景和指标；
- `optimization_cost_scenarios`：候选在不同成本下的结果；
- 必要时增加 `optimization_runs.mode` 和版本字段。

若继续使用 JSON 字段，也必须为常用查询字段建立独立列：

- `run_id`；
- `candidate_index`；
- `trial_index`；
- `fold_index`；
- `status`；
- `objective`；
- `created_at`。

大体积 equity 和逐笔 trades 不应复制到每个 trial。trials 只存指标和参数；完整交易明细只保留最终候选和必要诊断。

### 11.3 缓存兼容

联合优化必须使用新的 operation 与 cache namespace。任何以下变化都要隔离缓存：

- 研究或组合算法版本；
- 目标函数版本；
- 时间切分协议；
- 成本压力协议；
- 数据版本或截止时间；
- 市场池规则；
- 参数轴定义；
- seed；
- feature/trend 版本。

## 12. 结构化日志与诊断

通过 `STRUCTURED_LOGS=1` 输出。不得只打“优化失败”。

任务级字段：

```text
module
operation
runId
mode
stage
progress
datasetVersion
dataCutoff
researchStrategyVersion
portfolioStrategyVersion
durationMs
error
```

研究候选级字段：

```text
candidateIndex
researchSignature
foldIndex
symbolCount
pairCombinationCount
rankedCandidateCount
selectedPairCount
validationStatusCounts
cacheHit
eliminationReason
durationMs
```

交易 trial 级字段：

```text
trialIndex
tradeSignature
foldIndex
costScenarioBps
objective
tradeCount
maxDrawdownPct
skipReasons
cacheHit
durationMs
```

高频 trial 完成日志使用 debug；阶段开始、阶段完成、候选淘汰和终态使用 info/warn/error。默认结构化日志关闭时不污染测试输出。

## 13. 回测页产品设计

### 13.1 页面位置

在现有回测页右侧设置栏增加“联合参数优化”区块，位于组合回测参数与研究参数附近。中心区域增加：

- `回测结果`；
- `优化结果`。

不新增顶级导航页，不引入 React Router。

### 13.2 配置区

配置区包含：

- 模式：仅交易参数 / 研究与回测联合；
- 预算档位：快速 / 标准 / 深度；
- 日期、市场池和缺失数据策略；
- seed；
- 研究参数轴开关及范围；
- 交易参数轴开关及范围；
- folds、最低有效折；
- 成本压力场景；
- 预计研究候选、回测次数、耗时级别；
- 启动与取消。

高级轴默认折叠。默认值来自共享常量或后端能力接口，不能在前端复制一套容易漂移的范围。

### 13.3 运行中状态

状态条显示：

- 当前 stage；
- 总进度；
- 研究候选 `x/y`；
- 当前 fold；
- 交易 trial `x/y`；
- 已耗时；
- 缓存命中数；
- 取消状态。

页面刷新后通过 localStorage 的 runId 恢复。如果任务已经完成，读取结果；如果任务不存在，清理失效 runId 并明确提示。

### 13.4 优化结果

结果区分六部分：

1. 推荐状态与警告；
2. 当前参数 vs 最优研究参数 vs 最优交易参数；
3. 样本内、滚动验证、最终测试、walk-forward 指标；
4. 0/2/5 bps 成本压力；
5. Top trials 和逐折结果；
6. 单轴敏感度和平台区间。

Top trials 默认按稳健目标排序，不按总收益排序。表格至少显示：

- 研究候选编号；
- 交易 trial；
- 验证稳健分；
- 最差折；
- 收益；
- Sharpe；
- 最大回撤；
- 交易数；
- 成本脆弱度；
- 敏感度；
- 状态与淘汰原因。

### 13.5 应用与复核

提供两个动作：

- `应用最优参数`：写回当前 `researchConfig` 和 `backtestConfig`；
- `应用并 Walk-forward 验证`：写回参数后启动已有 walk-forward。

应用前展示变更差异。不得自动覆盖用户配置。应用动作不包含测试窗再寻优，也不自动同步到 Paper Trading。

## 14. 前端文件级计划

| 文件 | 计划 |
| --- | --- |
| `frontend/src/lib/api.ts` | 创建、查询、轮询、取消、trials/candidates/folds |
| `frontend/src/App.tsx` | 联合优化状态、恢复、启动、取消、应用参数 |
| `frontend/src/components/backtest/BacktestPage.tsx` | 接入配置区和结果模式切换 |
| `frontend/src/components/backtest/OptimizationPanel.tsx` | 轴、预算、验证和启动控制 |
| `frontend/src/components/backtest/OptimizationResults.tsx` | 摘要、警告、参数对比 |
| `frontend/src/components/backtest/OptimizationTrialTable.tsx` | Top trials 与过滤 |
| `frontend/src/components/backtest/OptimizationSensitivity.tsx` | 单轴敏感度 |
| `frontend/src/components/backtest/OptimizationFoldResults.tsx` | 逐折与成本场景 |
| `frontend/src/components/backtest/ParameterField.tsx` | 从现有控制组件抽取复用 |
| `frontend/src/styles.css` | 只补必要优化样式 |

MVP 继续使用 `App.tsx` 集中状态，不为该功能单独引入 Redux/Zustand。

## 15. 分阶段实施

### Phase 0：基线与契约

- 固化当前交易-only optimizer 测试；
- 记录现有 optimizer、研究和回测性能；
- 定义联合类型、状态和版本；
- 定义数据最低要求和预算上限；
- 确认 schema 迁移或重建策略。

完成标准：现有交易优化结果不变，新增联合类型可编译。

### Phase 1：时间切分与防泄漏

- 实现共享 time-series splitter；
- 实现 expanding/rolling folds；
- 禁止短样本同窗退化；
- 加入 final holdout；
- 完成未来数据隔离测试。

完成标准：修改测试窗不影响任何选择结果。

### Phase 2：研究外层搜索

- 研究轴白名单和依赖校验；
- 固定 seed 候选生成；
- 廉价筛选和完整重算；
- 研究候选缓存；
- 配对稳定性聚合与淘汰原因。

完成标准：同 seed 同数据得到相同候选和排行。

### Phase 3：交易内层与稳健目标

- 复用现有 optimizer；
- 聚合内层 folds；
- 成本压力；
- 硬约束；
- 联合目标与推荐状态；
- 研究/交易参数敏感度；
- final holdout。

完成标准：完整返回最佳联合配置，测试窗只计算一次。

### Phase 4：任务、Worker 与持久化

- 联合 Worker；
- 增量 progress 和结果；
- 取消、超时和终态保护；
- 服务重启处理；
- schema 升级；
- 缓存和结构化日志。

完成标准：运行、取消、失败、重启、缓存均有集成测试。

### Phase 5：回测页

- 前端 API；
- 联合配置面板；
- 阶段进度；
- 结果、trials、folds、成本和敏感度；
- 参数差异与应用；
- walk-forward 复核；
- runId 恢复。

完成标准：从回测页完成一整轮联合优化和独立复核。

### Phase 6：性能与验收

- 真实数据快速/标准/深度基准；
- 内存和并发限制；
- 大结果分页；
- 文档更新；
- 全量测试。

完成标准：默认预算能在目标机器可接受时间内完成，且无主线程长时间阻塞。

## 16. 测试计划

### 16.1 单元测试

新增建议：

- `test/optimizationSearchSpace.test.ts`
- `test/optimizationSplitter.test.ts`
- `test/jointOptimizer.test.ts`
- `test/optimizationObjective.test.ts`

覆盖：

- 轴范围、步长、整数和离散值；
- UI 单位换算；
- 参数依赖；
- 候选签名；
- folds 边界；
- 最低数据要求；
- 稳健目标；
- 成本脆弱度；
- 硬约束；
- 推荐状态；
- 固定 seed 复现；
- 缓存命中。

### 16.2 隔离测试

扩展现有 optimizer 和 research isolation 测试：

- final holdout 篡改不影响选择；
- fold cutoff 后数据不影响研究；
- selection 生效前不交易；
- 未收盘 bar 不进入；
- 后续市场快照不回填历史；
- funding 不从未来回填。

### 16.3 Worker 与生命周期

覆盖：

- 正常完成；
- 排队取消；
- 运行中取消；
- 超时；
- Worker 异常；
- 服务重启后的 running 任务；
- cancelled 不被 completed 覆盖；
- trials 增量落库；
- 缓存命中；
- schema 不匹配明确失败。

### 16.4 API

覆盖：

- `trade_only` 向后兼容；
- `joint` 请求成功；
- 非法轴和非法范围返回 400；
- 数据不足返回 422 和逐标的 readiness；
- 预算超限返回 400；
- 轮询状态与 stage；
- trials/candidates/folds 分页；
- cancel 幂等；
- latest 或 runId 恢复；
- 请求不能覆盖当前策略版本。

### 16.5 前端

覆盖：

- 轴选择和范围校验；
- 预算估算；
- 启动、取消、刷新恢复；
- 阶段进度；
- 失败和数据不足提示；
- Top trials；
- 成本压力；
- 参数应用；
- 应用后 walk-forward 请求；
- 不自动覆盖当前配置。

### 16.6 全量门禁

使用项目约定的 Node 包管理器：

```bash
pnpm test
```

测试失败不通过验收，不通过跳过、忽略或吞掉异常掩盖问题。

## 17. 性能基线

### 17.1 必须记录

- 研究候选总数、入围数；
- 每个候选研究 p50/p95；
- 交易 trial p50/p95；
- 每阶段耗时；
- 总 wall time；
- Context 构建与复用次数；
- 研究与交易缓存命中率；
- RSS 与 heap 峰值；
- Worker 序列化耗时；
- 数据库写入耗时；
- 结果 JSON 大小。

### 17.2 基准脚本

现有：

- `bench.ts`：研究；
- `bench2.ts`：组合回测；
- `bench3.ts`：Context 缓存。

计划增加 `benchJointOptimization.ts`，至少包含：

- 10 symbols、快速预算；
- 30 symbols、标准预算；
- Top 50、深度预算；
- 冷缓存与热缓存；
- 取消和超时。

实际阈值必须先在目标机器测量再固化，不能在没有数据的情况下编造固定秒数。

### 17.3 初始验收原则

- 联合优化运行在 Worker，前端/API 主线程可继续响应；
- 内存超过上限时提前拒绝或安全终止；
- 默认标准预算有明确预计工作量；
- 热缓存应显著减少重复研究；
- trials 采用分页，前端不一次渲染全部记录；
- 完整 equity/trades 只保存最终候选，避免数据库膨胀。

## 18. 验收清单

### 功能

- [ ] 回测页可选择联合优化；
- [ ] 可配置研究轴、交易轴、预算、folds 和成本；
- [ ] 可启动、取消、刷新恢复；
- [ ] 可查看研究候选、trials、folds、成本和敏感度；
- [ ] 可应用研究和交易参数；
- [ ] 可用应用后的配置启动 walk-forward。

### 正确性

- [ ] 最终测试窗不参与选择；
- [ ] 每折研究只读 cutoff 前数据；
- [ ] 短样本不复用同窗冒充样本外；
- [ ] 相同 seed 和版本可复现；
- [ ] 成本压力参与推荐；
- [ ] 硬约束候选不会进入推荐；
- [ ] 交易-only 模式保持兼容。

### 可观测性

- [ ] 每个 run/fold/candidate/trial 可定位；
- [ ] 淘汰原因明确；
- [ ] 无交易原因可区分；
- [ ] 取消、超时和失败日志完整；
- [ ] 进度与 stage 不倒退。

### 性能与稳定性

- [ ] 预算启动前可估算；
- [ ] 超预算请求被拒绝；
- [ ] Worker 不阻塞 API；
- [ ] 并发数受控；
- [ ] 任务终态无竞态覆盖；
- [ ] 大结果分页；
- [ ] 重启后无永久 running 孤儿任务。

## 19. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 联合搜索计算爆炸 | 无法交互使用 | 分层预算、廉价筛选、缓存、硬上限 |
| 多次尝试导致过拟合 | 样本外失效 | 嵌套验证、final holdout、敏感度惩罚 |
| 历史数据只有约 17 天 | folds 不可靠 | 明确最低数据要求，持续本地采集 |
| 零滑点过于乐观 | 推荐不可执行 | 0/2/5 bps 压力与保守排名 |
| 市场池幸存者偏差 | 结果虚高 | strict as-of 市场池，禁止当前 Top50 回填 |
| SQLite 写竞争 | 任务失败 | 主线程统一写、批量/增量平衡、WAL |
| 结果体积过大 | DB/前端变慢 | trials 分页，只保存最终完整明细 |
| 服务重启遗留 running | 状态错误 | resume 或启动时明确终止并记录原因 |
| 目标函数权重继续被调参 | 二次过拟合 | 权重版本化，不开放自由搜索 |
| 研究参数含义冲突 | 配置难解释 | 区分 research minLagEdge 与 execution minLagEdge |

## 20. 文件改动总览

后续实施预计涉及：

```text
shared/types.ts
shared/constants.ts

backend/src/optimization/searchSpace.ts
backend/src/optimization/timeSeriesSplitter.ts
backend/src/optimization/jointOptimizer.ts
backend/src/optimization/optimizer.ts
backend/src/optimization/objective.ts
backend/src/services/optimizationManager.ts
backend/src/workers/optimizationWorker.ts
backend/src/api/optimization.ts
backend/src/repositories/optimizations.ts
backend/src/db/schema.ts
backend/src/app.ts

frontend/src/lib/api.ts
frontend/src/App.tsx
frontend/src/components/backtest/BacktestPage.tsx
frontend/src/components/backtest/OptimizationPanel.tsx
frontend/src/components/backtest/OptimizationResults.tsx
frontend/src/components/backtest/OptimizationTrialTable.tsx
frontend/src/components/backtest/OptimizationSensitivity.tsx
frontend/src/components/backtest/OptimizationFoldResults.tsx
frontend/src/components/backtest/ParameterField.tsx
frontend/src/styles.css

test/optimizationSearchSpace.test.ts
test/optimizationSplitter.test.ts
test/jointOptimizer.test.ts
test/optimizationObjective.test.ts
test/worker.test.ts
test/apiSmoke.test.ts
test/runPersistence.test.ts
test/walkForward.test.ts

benchJointOptimization.ts
docs/STRATEGY.md
docs/DATA_MODEL.md
README.md
```

## 21. 文档关联

- 策略、信号、持仓与版本口径见 `docs/STRATEGY.md`；
- 数据表、coverage、`datasetVersion` 与并发见 `docs/DATA_MODEL.md`；
- 当前交易参数优化实现见 `backend/src/optimization/`；
- 当前回测页面见 `frontend/src/components/backtest/`。

`README.md` 当前引用了尚不存在的 `docs/backtest_optimize.md`。后续实施时应将链接改为本文件，或增加兼容入口，避免继续保留断链。本规划阶段不修改 README。

## 22. 最终交付标准

只有同时达到以下条件，联合优化才可视为可用：

1. 研究参数和交易参数确实在同一候选评价协议下被选择；
2. 不是固定配对上的交易参数优化换名；
3. 最终测试窗从未参与选择；
4. 成本压力、最差折和敏感度进入推荐判断；
5. 任务可取消、可超时、可恢复或明确终止；
6. 回测页可解释每个推荐和警告；
7. walk-forward 复核与优化结果分开展示；
8. 全量测试和性能基线通过；
9. 没有删除或破坏现有回测、优化和 Paper Trading 能力。
