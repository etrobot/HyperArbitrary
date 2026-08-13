# 研究与回测参数联合优化：实现核对与后续落地计划

> 状态：MVP 主链路已实现；生产级验收与若干增强项待完成
> 核对范围：当前工作树（2026-08-08），实现与测试优先于本文旧计划
> 目标页面：回测页 →「联合优化」
> 支持模式：`trade_only`（兼容）与 `joint`（研究 + 交易参数）
> 当前基线：`lead-lag-research-v8-5m-daily-rolling-score`、`lead-lag-portfolio-v11-5m-daily-score-topk`、`trend-5m-v2`、schema v18、cache namespace `hyperarbitrary.v16`

本文不再把已落地代码写成“计划中的接口”。标记约定：✅ 已实现并有测试、⚠️ 已实现但有边界/缺口、⬜ 仅规划。

## 0. 核对结论

| 领域 | 状态 | 当前证据 | 仍需注意 |
| --- | --- | --- | --- |
| 共享契约与版本 | ✅ | `shared/types.ts`、`shared/constants.ts` 已有联合请求、结果、stage、预算和版本常量 | API 仍需更严格的运行时 body 校验 |
| 时间切分与隔离 | ⚠️ | `backend/src/optimization/timeSeriesSplitter.ts` 生成 expanding folds 和独立 holdout | 价格/研究 cutoff 已隔离；市场池目前按任务结束时点一次解析，并非逐折 as-of |
| 联合编排 | ✅ | `backend/src/optimization/jointOptimizer.ts` 已实现候选生成、廉价筛选、内层搜索、成本压力和 holdout | 研究轴敏感度、真正多起点和部分约束仍未完成 |
| Worker 与生命周期 | ⚠️ | `jointOptimizationWorker.ts`、`OptimizationManager` 支持异步、取消、wall-clock timeout、孤儿任务终止 | 服务重启不续跑；结果仅在终态批量写入；全局队列当前串行 |
| SQLite 持久化 | ⚠️ | schema v16 新增 candidates/folds/cost-scenarios 表，主线程落库 | 仅终态批量写；fold/cost 只保存 winner，joint trial 适配会丢失部分联合字段 |
| API | ⚠️ | `/estimate`、`/runs`、`trials`、`candidates`、`folds`、`cost-scenarios`、`cancel` 已挂载 | 非法字段/轴会被过滤或裁剪；超预算值当前被截断而非明确拒绝 |
| 回测页 | ✅ | `JointOptimizationWorkbench`、配置面板、结果面板、参数应用和 Walk-forward 入口已接入 | 目前只展示 Top 10；无浏览器端自动化测试；刷新恢复键需要与 v16 namespace 对齐 |
| 验证门禁 | ✅ | 当前 `pnpm test` 通过 158 个测试并完成 TypeScript typecheck | 尚无真实数据的深度预算性能门槛 |

后文的“已实现”只表示上述 MVP 代码路径存在，不表示已经满足最终生产交付标准。

### 0.1 发布前优先级

P0（正确性/审计）：

1. 将市场池改为每折 `researchCutoff` 的 as-of universe，或把“任务级固定 universe”明确标记为有幸存者偏差的实验模式；当前 `daily_candle_notional`/`recorded_snapshot` 都只在任务结束时点解析一次。
2. 为 joint 请求增加运行时 schema，非法轴、成本、fold 和超预算值应返回 400，而不是静默过滤、裁剪或异步失败。
3. 保留所有入围候选的 trial/fold/cost 证据，或收窄 API/文案承诺；当前 result 和明细表主要保存 winner，`optimization_trials` 的 joint 适配还会写入占位 `inSample`。
4. 统一 `hyperarbitrary.v16.*` localStorage key，确保页面刷新能恢复 run。
5. 修正 `assertSchedule()` 的毫秒/`minValidationBars` 单位混用，并增加候选级研究依赖校验。
6. 去除 `jointOptimizer.ts` 与 `objective.ts` 的目标/硬约束重复实现，确保单元测试覆盖真实运行路径。

P1（完整性/性能）：接入 `rollStepBars`、研究轴敏感度、准备阶段可取消、结果分页/过滤、增量持久化和真实 Top 50 性能基线。

## 1. 背景与目标

当前项目已经具备以下基础能力：

- 滚动 Lead-Lag 研究、FDR、置换检验和连续评分；
- 静态组合回测与动态 walk-forward 回测；
- 交易-only 参数优化后端，包括粗采样、坐标下降、敏感度、Worker、任务 API 和 SQLite 持久化；
- 联合优化 MVP：研究候选采样/筛选、每折动态研究、交易内层搜索、成本压力、稳健评分、最终 holdout、Worker 和回测页工作台；
- 回测页的历史市场池、任务轮询、参数应用和独立 Walk-forward 入口。

旧版 `trade_only` 优化仍有三个明确边界：

1. 只优化固定配对集合上的 8 个交易参数，不搜索研究参数；
2. 使用旧的单次切分逻辑；`folds` 不是联合模式的 expanding 验证协议；
3. 只接受固定 `pairs`，不会为研究参数重新发现配对。

联合模式已经解决了上述入口问题，但仍不是“全部完成”：API 的严格校验、研究轴敏感度、增量持久化、结果分页和真实数据性能验收仍在待办清单中。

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
- 联合任务异步执行、取消、wall-clock 超时和服务重启时明确终止遗留任务；续跑与增量结果暂未实现；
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

### 2.3 交付状态

- **MVP 已交付**：共享类型、预算估算、研究候选外层、交易内层、嵌套切分、成本场景、最终测试窗、Worker/API、SQLite 表和回测页工作台。
- **生产前必须补齐**：严格请求校验、研究参数邻域敏感度、可配置的真实 rolling step、增量落库/分页、前端刷新恢复键、真实数据性能与浏览器端验收。

## 3. 仓库现状与缺口

### 3.1 已有能力

| 能力 | 当前实现 | 可复用程度 |
| --- | --- | --- |
| 滚动研究 | `backend/src/research/engine.ts` | 高 |
| 静态组合回测 | `backend/src/backtest/portfolioEngine.ts` | 高 |
| 动态回测 | `backend/src/backtest/dynamicPortfolioEngine.ts` | 作为最终复核 |
| 回测上下文 | `backend/src/backtest/context.ts`、`contextCache.ts` | 高 |
| 交易/研究搜索空间 | `backend/src/optimization/searchSpace.ts` | ✅ 已有白名单、轴值、依赖校验和确定性候选生成 |
| 交易-only 优化器 | `backend/src/optimization/optimizer.ts` | ✅ 保留兼容；联合模式目前使用 `jointOptimizer.ts` 自己的采样 + 坐标下降 |
| 目标函数 | `backend/src/optimization/objective.ts` | ✅ 有基础分、稳健分、成本脆弱度、硬约束和推荐状态 |
| 联合编排 | `backend/src/optimization/jointOptimizer.ts` | ✅ MVP 已落地；研究轴敏感度仍缺失 |
| 时间切分 | `backend/src/optimization/timeSeriesSplitter.ts` | ✅ expanding folds + final holdout；`rollStepBars` 尚未生效 |
| 优化任务 | `backend/src/services/optimizationManager.ts` | ✅ Worker、队列、取消、超时、孤儿终止；⚠️ 无续跑/增量落库 |
| 优化 API | `backend/src/api/optimization.ts` | ✅ estimate、runs、trials、candidates、folds、cost-scenarios、cancel |
| 优化表 | `optimization_runs` + 5 张明细表 | ✅ schema v16；⚠️ 明细在终态批量写入 |
| 回测页 | `JointOptimizationWorkbench` / `OptimizationPanel` / `OptimizationResults` | ✅ 已接入 tab、轮询、应用和 Walk-forward |
| 前端 API | `frontend/src/lib/api.ts` | ✅ 已有联合 runs API 封装；⚠️ 明细接口尚未分页 |

### 3.2 必须明确的现状

- `OptimizationAxis.key` 仍限定为 `keyof PortfolioBacktestConfig`；研究参数通过独立的 `ResearchOptimizationAxis` 表达，而不是放宽交易轴类型；
- `DEFAULT_SEARCH_AXES` 有 8 个交易轴，`DEFAULT_RESEARCH_AXES` 有 7 个研究轴；
- `runOptimization()` 仍只接收固定 `pairs`；`runJointOptimization()` 才会在每个 fold 按研究配置重新运行研究；
- `timeSeriesSplitter.ts` 拒绝无法形成最低训练/验证/测试窗口的数据，不再复制旧 optimizer 的短样本同窗退化；
- 联合结果的基础单折目标仍为：

```text
objective = sharpe - abs(maxDrawdownPct) / 100 - lowTradePenalty
```

- 当前历史回测默认没有历史 impact 滑点，`slippageBps` 在现有优化中固定不搜；
- 联合 trials、candidates、folds 和成本场景目前在 Worker 完成后由主线程批量落库；
- 服务重启时 `OptimizationManager.resume()` 会把遗留 `running` 标为 `failed`，不会从中间进度续跑；
- 回测页已提供联合优化入口，但只渲染 Top 10 trials，且没有独立的分页/过滤接口实现。

## 4. 总体架构

联合优化采用“外层研究候选 + 内层交易参数”的分层搜索。这里的“联合”表示最终候选同时包含研究参数和交易参数，不表示对所有轴做完整排列组合。

当前 API 采用 deferred run：`POST /api/optimization/runs` 先返回 `202` 和 run id，日 K/5m 回补及 Worker 在任务队列中执行，前端通过 stage 轮询。`current_top50` 在联合模式被拒绝；但 `daily_candle_notional`、`recorded_snapshot` 当前都只按任务 `endTime` 解析一次市场池，再复用于所有 folds，尚未达到“每折 as-of universe”。`official_asset_ctx_archive` 目前也走日 K 选池分支，没有独立读取归档市场池。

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
- `joint`：已实现模式，外层搜索研究参数，每折动态产生配对，内层搜索交易参数。

默认不移除、不重命名现有交易优化入口和结果字段。联合模式通过新字段扩展，避免已有调用方失效。

## 5. 参数空间设计

### 5.1 研究参数空间

当前白名单与默认轴范围（采样器不会遍历全部笛卡尔积）：

| 参数 | 默认范围/步长 | 单位 | 说明 |
| --- | --- | --- | --- |
| `lookbackBars` | 2–3 天，步长 1 天 | 5m bar | 适配当前约 17 天 5m 历史与嵌套折；更长窗口需更多 5m 数据 |
| `maxLagBars` | 2–12 小时，步长 2 小时 | 5m bar | 直接影响假设数和研究耗时 |
| `minOverlapBars` | 1–2 天，步长 1 天 | 5m bar | 与 `lookbackBars`、lag 和缓冲共同校验 |
| `fdrQ` | 0.05–0.20，步长 0.05 | 比例 | 影响显著性状态，不应替代连续评分 |
| `permutations` | 100–500，步长 50 | 次 | 廉价筛选会临时降到 `SCREENING_PERMUTATIONS=30` |
| `maxPairs` | 5–30，步长 5 | 对 | 作为每折交易候选池上限 |
| `minLagEdge` | 0–0.01，步长 0.0025 | 比例 | 研究阈值；执行配置中的同名字段仍固定 |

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

目前已经执行的约束：

- `validateResearchAxes()` 校验研究轴白名单、范围、整数性、正值、`fdrQ` 区间及 `minOverlapBars + maxLagBars + 2 <= lookbackBars`；
- `buildSplitSchedule()` 校验训练、验证、最终测试窗的最低已收盘 bar；
- API 只从白名单轴中选取字段；联合模式在回补后剔除 bar 不足/陈旧的 symbol，并要求至少 3 个就绪市场；
- `maxHoldBars` 的交易轴只接受整数 bar（基准配置仍可为 `null`）。

仍需补强的约束（不能在当前实现中宣称已完成）：

- 交易轴的 `min/max/step/integer` 组合尚无同等严格的运行时校验，非法值可能被裁剪或静默丢弃；
- `positionPct * maxPositions`、`maxPairs >= maxPositions` 与杠杆/总名义的关系目前没有统一硬拒绝；
- `fallbackPolicy`、成本数组的非负性/整数性和请求对象的完整 schema 尚未由 Zod 或等价运行时 schema 约束；
- 研究窗口、验证窗口和最终测试窗的最低要求在 Worker 切分时校验，创建任务前只有预算估算，没有逐标的 readiness 预览；剔除列表目前只进结构化日志，未进入 run/result 的审计字段。

### 5.4 前端展示单位

后端和持久化仍使用 bar 与比例；前端转换为：

- `lookbackBars` → 天；
- `maxLagBars`、`maxHoldBars` → 小时；
- `fdrQ`、`positionPct` → 百分比；
- `slippageBps` → bps。

联合面板当前只提交轴 key，不提供范围值输入，因此实际范围和 bar 单位由后端默认注册表补全；`OptimizationPanel` 只展示人类可读的单位标签。若后续开放逐轴范围编辑，必须新增明确的小时↔bar、百分比↔比例和空轴组件测试，不能把普通回测页的换算行为当作联合面板已经覆盖。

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

当前实现分五阶段：

#### 阶段 A：研究候选生成

- 使用固定 seed 的分层随机采样（当前实现不是严格的拉丁超立方）；
- 强制包含当前配置、各轴中点和少量边界锚点；
- 启动前会校验轴定义并按最大 lookback 校验历史长度；生成后的每个组合尚未逐一重跑依赖约束，异常候选主要在筛选研究时被标记 `invalid`，应补候选级预校验；
- 预算由 `maxResearchCandidates` 控制，默认档位为 8/12/24，服务端硬上限 40。

#### 阶段 B：廉价研究筛选

- 所有候选先在开发区间 cutoff 上运行一次研究，并把 `permutations` 临时限制为 30；
- 以 `cheapResearchScore()` 汇总 selection rate、lag 稳定性和方向一致性，按分数保留 Top K；
- 当前实现只对 `cheapScore <= 0`/异常候选做筛选，不会在此阶段执行完整的逐折硬约束；
- 入围预算默认 3/4/6，服务端硬上限 10。

廉价筛选的统计结果不能作为最终报告中的严格 p-value。进入最终候选后必须用任务配置指定的完整 permutations 重算。

#### 阶段 C：交易参数内层优化

- 对每个入围研究配置使用独立预算：约 70% 固定 seed 随机采样，剩余预算做逐轴坐标下降；当前联合实现没有真正的多起点阶段，也没有直接调用 `optimizer.ts`；
- 每个研究候选拥有独立交易预算；
- 复用同一研究候选和折的配对结果；
- 复用 MarketFrame/BacktestContext，不重复 pivot 同一批行情；
- 使用验证折稳健目标选择交易参数。

当前 `JointOptimizationTrial.durationMs` 写入固定占位值 1，不能用于 trial p50/p95 性能分析；需要改为真实计时后再开放该指标。

#### 阶段 D：邻域与成本压力

- 对联合候选执行交易参数邻域敏感度；
- 当前只对赢家的交易轴执行 `-step/0/+step` 邻域敏感度；研究轴邻域重算尚未实现；
- 默认运行 0、2、5 bps 三档压力（请求可传自定义列表）；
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

常量/API 在未传 preset 时默认 `standard`；当前联合工作台初始选择 `quick`，但同时把 `innerFolds` 初始化为 3，因此首次运行并不是表中的 quick=2 folds。前端应让 preset 切换同步折数，或明确“preset 预算”和“用户覆盖 folds”的优先级。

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

`POST /api/optimization/estimate` 会返回上述近似值和 `allowed`。它是启动前的预算提示，不是精确计数：当前实现还会产生研究筛选、坐标邻域和最终 holdout 计算，且 trials 结果会去重缓存。estimate 把成本场景固定计为 3，即使 UI 只选择一个场景；自定义预算又会先被 `Math.min()` 裁剪到服务端上限，estimate 也主要按 preset 计算。因此“超限返回 400”和精确预算尚未真正实现；生产版本应基于规范化后的完整请求估算并明确拒绝超限。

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
2. 目标口径：市场池只使用该折 cutoff 时可获得的历史日 K、记录快照或官方归档；当前实现尚未满足，使用的是任务级 endTime 市场池；
3. 配对排行在训练段产生；
4. 配对最早从下一根 bar 或下一决策窗口生效；
5. 验证回测不能使用验证段末尾才计算出的配对；
6. funding 仅使用当时已经发生的逐小时记录；
7. 所有查询区间统一为 `[startTime, endTime)`；
8. `close_timestamp > dataCutoff` 的 candle 必须排除。

当前 `buildSplitSchedule()` 的具体口径是：最后 20%（且不少于 12 小时）作为 final holdout，开发区间再切成“初始研究段 + N 个等长验证段”；每折为 expanding research cutoff，配对从下一根 bar 的 `selectionStart` 生效。默认验证折和最终测试窗各至少 12 小时，最低调度历史为 6 小时。API 接收的 `rollStepBars` 尚未传入切分器，当前并不执行可配置的前推步长。注意：价格/研究 cutoff 隔离不能抵消任务级市场池可能带来的上市、流动性和幸存者偏差。

实现细节还需修正：`assertSchedule()` 目前把毫秒时间差与 `minValidationBars` 的 bar 数直接比较，单位不一致；主切分函数此前已按索引检查 bar 数，因此正常路径未因此放宽，但独立断言函数不能作为可靠的 bar 数验证契约。

### 7.2 最低数据要求

联合模式已经禁止沿用旧 optimizer 在短样本时 train/validation/test 同窗的退化行为：

- 在创建任务时计算最严格研究候选所需 bar；
- 至少拥有完整 warmup、两个内层验证窗口和一个最终测试窗口；
- 任一折研究样本不足时标记该折无效；
- 有效折少于任务配置下限时淘汰候选；
- 整个任务都无法形成最低折数时返回明确错误，不输出推荐参数。

### 7.3 隔离测试状态

- ✅ 修改最终测试窗价格不改变研究/交易参数选择（`test/jointOptimizer.test.ts`）；
- ✅ 短样本、折边界和测试窗独立性（`test/optimizationSplitter.test.ts`）；
- ✅ 未收盘 bar、`dataCutoff` 后数据和 selection 生效边界（现有 research/backtest/walk-forward 测试）；
- ⚠️ 尚未单独断言“篡改测试窗不改变 trials 与敏感度”；
- ⚠️ 尚未覆盖 `rollStepBars` 生效（当前实现尚未接线）及每个 symbol 不同缺口下的完整 readiness 隔离；
- ⬜ 需要补充研究 cutoff 后追加强相关数据不改变每折 pair 排行的联合专用回归测试。

## 8. 目标函数、约束与推荐规则

### 8.1 当前目标函数的保留与扩展

当前 `selectionObjective()` 可作为单折基础分：

```text
baseFoldScore
  = sharpe
  - abs(maxDrawdownPct) / 100
  - lowTradePenalty
```

联合优化当前实际使用 `JOINT_OBJECTIVE_VERSION = joint-objective-v1`，候选总分为：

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

权重作为服务端版本化常量，不在前端自由输入。当前 `jointOptimizer.ts` 使用与上式相同的数值，但权重、离散度、成本脆弱度、硬约束和推荐状态与 `objective.ts` 有重复实现；后续应统一调用 `shared/constants.ts`/`objective.ts`，避免测试覆盖一个实现而运行另一个实现。

### 8.2 硬约束

当前实现明确检查：

- 有效验证折少于要求；
- 验证总交易数少于最低阈值；
- 任一关键折最大回撤超过任务限制；
- 最大成本场景下无交易；
- 研究无有效候选配对（廉价分为 0 或筛选研究异常时不会入围）。

完整逐折优化阶段的异常目前未全部降级为“单候选失败”；部分异常会让整个 Worker/run 失败。生产版应统一候选级错误隔离，并区分数据、研究、回测和基础设施错误。

以下仍属于设计目标或由回测引擎局部承担，并非联合任务的统一硬约束：

- 可用市场/配对覆盖率阈值；
- 杠杆、总名义和单标的敞口的跨参数关系；
- 所有非有限指标和部分结果的统一淘汰原因；
- “5 bps 必须盈利”或成本占毛利比例阈值。

设计目标是按验证折长度归一最低交易数，不能对一天和十天窗口都固定为 10。当前实现使用开发区间总天数计算 `max(10, ceil(devDays * 2))`，并将其与聚合验证交易数比较；这比逐折 `validationDays` 口径更严格，需在后续修正。目标口径为：

```text
minTrades = max(10, ceil(validationDays * minTradesPerDay))
```

### 8.3 推荐状态

结果状态分为：

- `recommended`：有合格候选、最终测试窗至少有一笔交易且无 warning；
- `watch`：存在警告，但仍有足够样本和可解释表现；
- `not_recommended`：当前主要用于 winner 的最终测试窗无交易；
- `insufficient_data`：无法形成最低时间折；
- `failed`：计算或基础设施错误。

推荐状态已统一调用 `objective.ts`：切分阶段无法形成最低时间折时返回 `insufficient_data`；数据足够但所有候选因交易数、回撤或成本硬约束被淘汰时返回 `not_recommended`。回归测试明确区分了这两种语义。

测试窗只影响最终推荐状态，不用于重新选择第二名。当前实现确实只对验证阶段选出的唯一 winner 运行一次 holdout；若 winner 测试窗无交易，状态为 `not_recommended`，不会回头挑第二名。

仍需补强：当前硬约束没有直接要求 5 bps 场景盈利，也没有把测试窗回撤纳入状态门槛；因此“零滑点盈利、压力场景失效”仍可能以非推荐/关注之外的结果形式出现，不能把 `recommended` 当作可交易许可。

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

- 结果会展示所请求成本场景的收益、Sharpe、回撤、交易数和 `costShareOfGrossPnl`；默认是 0/2/5 bps；
- 稳健分使用基准场景与最大滑点场景的目标下降计算 `costFragility`，而不是单独按“保守场景盈利”排序；
- 当前没有统一的 `costShareOfGrossPnl` 警告和“仅零滑点盈利不得推荐”硬门槛，需在生产验收前补齐；
- 历史 impact 深度不由 candle 伪造，bps 仅是压力假设。

## 10. 后端落地

### 10.1 共享类型

当前 `shared/types.ts` 已落地：

- 保留现有 `OptimizationAxis`，用于 `trade_only` 兼容；
- `ResearchOptimizationAxis`、`TradeOptimizationAxis`；
- `JointOptimizationRequest`、`JointOptimizationBudget`、`JointOptimizationValidation`；
- `JointFoldMetric`、`ResearchCandidateResult`、`CostScenarioMetric`；
- `JointOptimizationResult`、`JointOptimizationTrial`、推荐状态和 stage 联合类型。

`JointOptimizationResult` 当前包含：

```text
mode
bestResearchConfig
bestBacktestConfig
bestResearchCandidateIndex
bestValidation
test
folds
costScenarios
researchCandidates
trials
sensitivity
warnings
eliminatedReasons
recommendationStatus
datasetVersion
dataCutoff
researchStrategyVersion
portfolioStrategyVersion
trendConfigVersion
seed
completedAt
```

`featureEngineVersion` 当前不在 `JointOptimizationResult` 顶层，只进入任务缓存签名；预算、验证协议和请求配置保存在 `optimization_runs.config_json`。需要审计时必须同时读取 run 元数据与 result JSON。

类型契约仍需整理：`JointOptimizationRequest` 同时带 joint 字段和可选 `pairs`，但 API 的 `trade_only` 分支仍读取遗留字段 `baseConfig`、`axes`、`options`，不是 `baseBacktestConfig`、`tradeAxes`。应改成 `TradeOnlyOptimizationRequest | JointOptimizationRequest` 的判别联合，并由同一运行时 schema 校验。

### 10.2 参数注册表

`backend/src/optimization/searchSpace.ts` 当前提供：

- 交易轴继续由 `DEFAULT_SEARCH_AXES` 提供；
- 研究轴白名单 `RESEARCH_AXIS_KEYS`；
- 每个轴声明类型、单位、范围、步长或离散候选；
- `researchAxisValues()`、`clampResearchValue()`、`applyResearchParams()`、`validateResearchAxes()`；
- `researchSignature()` 和确定性 `generateResearchCandidates()`；
- `log` 轴只有在采样器真正支持时才开放，否则不在 API 中接受。

交易轴目前只有 `clampValue()` 等基础裁剪函数；`normalizeAxis()`、严格的交易轴校验和跨轴风险约束仍是待办。

### 10.3 时间切分

`backend/src/optimization/timeSeriesSplitter.ts` 已实现：

- 生成开发区间与最终测试区间；
- 生成 expanding folds；rolling step 参数尚未接入；
- 计算每折 research warmup、selection 生效点和验证区间；
- 校验折之间非重叠和最低 bar；输入时间轴会排序并由上游去重，切分器本身尚未对未排序输入直接抛错；
- 为测试提供纯函数接口。

联合模式使用共享 splitter；旧 `optimizer.ts` 的 `splitWindows()` 仍保留给 `trade_only`，两种模式的切分口径目前并不完全相同。

### 10.4 联合编排

`backend/src/optimization/jointOptimizer.ts` 当前职责：

1. 生成研究候选；
2. 执行廉价筛选；
3. 对入围候选运行完整滚动研究；
4. 将每折配对交给本文件内的随机采样 + 坐标下降交易搜索；
5. 聚合折指标和成本场景；
6. 计算稳健目标；
7. 对赢家执行交易参数敏感度（研究参数敏感度尚未实现）；
8. 冻结最优配置；
9. 运行最终测试；
10. 组装 MVP 结果；完整的全候选审计轨迹仍受持久化限制。

联合逻辑没有塞入 `optimizer.ts`；现有 optimizer 继续服务固定配对的 `trade_only` 兼容路径。

### 10.5 研究缓存

当前进程内研究缓存键为研究配置签名 + fold `researchEnd`。任务级结果缓存签名实际包含：

```text
cacheNamespace
operation
symbols
baseResearchConfig
baseBacktestConfig
researchAxes
tradeAxes
validation
costScenariosBps
budget
datasetVersion
dataCutoff
researchStrategyVersion
portfolioStrategyVersion
featureEngineVersion
trendConfigVersion
objectiveVersion
seed
```

相同研究候选和 fold 在一次 Worker 运行内只计算一次。交易 trial 在一次候选评估内按参数签名去重；目前没有独立的持久化研究缓存表或跨 run trial 缓存。

市场池模式和 fallback policy 没有独立进入 manager job，但最终 symbol 列表与 dataset version 会进入签名；若两个不同市场池规则解析出相同 symbols/数据，它们可能共享缓存语义。生产版应把 universe provenance 作为显式缓存字段。

数据准备与缓存口径：

- `daily_candles` 是独立持久化的 1d 表。联合任务会以本次 `as-of` 的 UTC 日边界检查本地覆盖，只对缺口发起日 K 请求；完全命中缓存的 symbol 不再消耗请求间隔。成功查询但因上市/下架边界返回空白的区间也会写入 `schema_meta` 覆盖水位，避免重复点击反复请求同一空窗口。
- 当前日的准备阶段排除已下架市场；历史 `as-of` 仍保留已知下架市场，以免把历史市场池错误变成当前幸存者集合。
- `HYPERLIQUID_MARKET_ARCHIVE_URL`（默认 `https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z`）目前由 `AssetCtxArchiveProvider` 读取 `*-1h-futures.feather`，用于历史成交额/市场池回退。它不是 5m candle 数据源，也不会自动填充 `candles` 表；不能用 1h OHLCV 无损替代 5m 联合优化。若要利用更长归档，需另行接入 5m 数据导入，或实现明确的 1h 优化模式。
- 页面显示 `preparing_data` 时含义是“校验本地缓存，必要时补缺口”，不是每次都必然下载。

### 10.6 Worker 与任务管理

`backend/src/services/optimizationManager.ts` 已支持：

- 支持 `joint` job；
- stage 从单一 `worker` 扩展为可读阶段；
- 增加 wall-clock 超时；
- 保留 `SharedArrayBuffer` 协作取消；
- 服务启动时明确终止遗留 running 任务（不续跑）；
- 一个全局 Promise 队列（当前有效并发为 1）；
- 主线程统一写 SQLite；
- trials、research candidates、folds 和成本场景在 Worker 结束后批量落库；
- 终态更新必须防止 cancelled 被 late completed 覆盖。

`startJointDeferred()` 会先创建 run，再异步执行市场池解析和行情回补，因此前端能先看到 `preparing_data`。当前取消在 Worker 阶段通过 `AbortController` + `SharedArrayBuffer` 生效，但准备/回补阶段不会被立即中断，只会在 prepare 返回后检查取消。尚未实现断点续跑、增量结果推送和多 Worker 并发调度。

stage 联合类型如下；当前 `stress_testing` 没有单独上报，成本压力仍发生在 `optimizing_trades` 阶段内：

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

当前异步路由（无同步重计算接口）：

- `POST /api/optimization/estimate`
- `POST /api/optimization/runs`
- `GET /api/optimization/runs/:id`
- `GET /api/optimization/runs/:id/trials`
- `GET /api/optimization/runs/:id/candidates`
- `GET /api/optimization/runs/:id/folds`
- `GET /api/optimization/runs/:id/cost-scenarios`
- `POST /api/optimization/runs/:id/cancel`

已支持：

- 请求中的 `mode: "trade_only" | "joint"`；
- 研究轴、交易轴、预算和验证协议；
- research candidates、folds 和 cost scenarios 查询；
- 服务端预算估算和候选/trial 数量裁剪上限。

尚未支持：

- trials/candidates/folds 的分页与过滤；
- optimization 专用 latest completed 查询；
- 完整运行时 schema 校验及“超上限即 400”（当前是对象断言、白名单筛选和数值裁剪）；
- `fallbackPolicy` 的实际降级分支，以及 `official_asset_ctx_archive` 的独立市场池解析。

联合模式不要求客户端传固定 `pairs`。它传市场池规则或显式 `symbols`，由每个研究候选在每折重新产生配对；但 symbol universe 当前是任务级固定值，不是逐折重建。`trade_only` 保持现有至少两个 symbol 的配对输入。

### 10.8 请求示意

以下是当前 `joint` 请求的代表性形状（多数配置字段可省略并由服务端填默认值，`symbols` 也可省略以使用市场池解析）：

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
  "backfill": true,
  "symbols": ["BTC", "ETH", "SOL"]
}
```

joint 请求返回 `202 { id, status: "running", stage: "preparing_data", estimate }`；准备完成后若命中缓存，会把缓存结果复制到这个新 run，而不是在初始 HTTP 响应中直接返回 completed。`trade_only` 仍要求至少两个 symbol 所组成的固定 `pairs`，命中缓存时可以返回 200 completed。实现必须继续补上共享类型之外的运行时 schema 校验，不能把 body 直接断言成 TypeScript 类型。

## 11. 数据库与兼容性

### 11.1 Schema 策略

当前代码使用 schema v16。数据库启动时：

- v15 → v16 允许一次轻量原地迁移，只执行联合优化新增表的 `CREATE TABLE IF NOT EXISTS`，既有行情和任务保留；
- 更旧版本、缺少 `schema_meta`、5m/1d candle 元数据不匹配或旧 `interval` 表结构会拒绝启动，要求显式整理或重建；
- 迁移来源写入 `schema_migrated_from`，当前数据库命名空间与结果缓存为 `hyperarbitrary.v16`。

因此不能把“schema v15 不迁移”继续写成当前状态；发布前仍应备份数据库，并在真实 v15 文件上跑一次迁移演练。

### 11.2 表设计

保留：

- `optimization_runs`；
- `optimization_trials`；
- `optimization_sensitivity`。

联合模式实际新增：

- `optimization_research_candidates`：研究配置、状态、分数、配对摘要、淘汰原因；
- `optimization_fold_results`：研究候选、交易 trial、fold 和验证指标；
- `optimization_cost_scenarios`：候选在不同成本下的结果；
- `optimization_runs` 通过 `config_json` 保存 `mode`、预算和验证协议；表本身没有独立 `mode` 列。

若继续使用 JSON 字段，也必须为常用查询字段建立独立列：

- `run_id`；
- `candidate_index`；
- `trial_index`；
- `fold_index`；
- `status`；
- `objective`；
- `created_at`。

大体积 equity 和逐笔 trades 当前不写入联合 trial 表；完整最终候选交易明细仍需由独立回测/Walk-forward 任务生成。联合明细目前在 Worker 终态批量保存，尚未实现增量写入。

当前审计限制必须明确：

- `JointOptimizationResult.trials` 只返回 winner 研究候选的 trials，未保留其他入围候选的完整交易搜索轨迹；
- `optimization_fold_results` 和 `optimization_cost_scenarios` 只保存 winner，fold 的 `trial_index` 当前固定为 0；
- joint trials 被适配成旧 `OptimizationTrial` 写表，`inSample` 使用零值占位，`researchCandidateIndex`/`foldMetrics` 不进入该表；
- joint sensitivity 目前只存在 result JSON，manager 没有写入 `optimization_sensitivity`。

在修复前，API 不能宣称“所有候选 × trial × fold 均可从明细表完整重放”。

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

通过 `STRUCTURED_LOGS=1` 输出。当前 manager/optimizer 已输出 run、stage、版本、缓存、取消/超时和错误等字段；下面的候选/trial 字段是诊断目标，其中部分尚未在每次事件中完整发出，不应当作已稳定的日志契约。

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

### 13.1 页面位置（已实现）

在现有回测页通过 header tab 切换“组合回测 / 联合优化”。联合模式由 `BacktestPage.tsx` 渲染 `JointOptimizationWorkbench`，右侧为配置，中心为结果：

- `回测结果`；
- `优化结果`。

不新增顶级导航页，不引入 React Router。

### 13.2 配置区（MVP 已实现）

配置区包含：

- 模式：通过页面 header 在组合回测与联合优化之间切换；工作台当前固定提交 `joint`；
- 预算档位：快速 / 标准 / 深度；
- 日期、市场池和缺失数据策略；
- seed；
- 研究参数轴开关（范围由后端默认注册表补全，UI 尚无逐轴范围编辑）；
- 交易参数轴开关（范围由后端默认注册表补全，UI 尚无逐轴范围编辑）；
- folds、最低有效折；
- 成本压力场景；
- 预计研究候选、回测次数、耗时级别；
- 启动与取消。

高级轴默认折叠。默认值来自共享常量或后端能力接口，不能在前端复制一套容易漂移的范围。

当前交互还有两处一致性缺口：工作台初始为 `quick + 3 folds`，与 quick preset 的 2 folds 不一致；用户取消全部成本按钮后请求会发送空数组，服务端又回退到默认 0/2/5 bps，UI 与实际运行不一致。前端应禁止空成本集或展示规范化后的服务端配置。

### 13.3 运行中状态（MVP 已实现）

状态条显示：

- 当前 stage；
- 总进度；
- 已耗时；
- 取消/失败/完成状态。

研究候选 `x/y`、当前 fold、交易 trial `x/y` 和缓存命中数目前只存在于设计目标；Worker 的 progress detail 没有持久化或传到前端，需要后续扩展 run view。

页面以约 800ms 轮询 run。工作台尝试通过 localStorage 保存 runId；但当前 key 为固定的 `hyperarbitrary.jointOptimizationRunId`，而 `App` 会清理非 `hyperarbitrary.v16.*` 的旧 key，刷新恢复需要先统一命名空间并补回归测试。服务重启后的任务本身不会续跑，只会被标记为 `failed`。

### 13.4 优化结果（MVP 已实现，但展示范围有限）

结果区分六部分：

1. 推荐状态与警告；
2. 当前参数 vs 最优研究参数 vs 最优交易参数；
3. 样本内、滚动验证、最终测试、walk-forward 指标；
4. 0/2/5 bps 成本压力；
5. Top trials 和逐折结果；
6. 单轴敏感度和平台区间。

Top trials 默认按验证目标排序并只展示 winner 研究候选的前 10 条，不按总收益排序；这不是跨研究候选的全局稳健榜。当前表格显示：

- 研究候选编号、验证目标、收益、回撤和交易数；
- 成本场景、逐折指标、研究候选淘汰原因和交易轴敏感度在独立区块展示。

尚未实现：分页/过滤、每个 trial 的完整参数列、候选级成本脆弱度排序，以及研究轴敏感度图。

### 13.5 应用与复核

提供两个动作：

- `应用最优参数`：写回当前 `researchConfig` 和 `backtestConfig`；
- `应用并 Walk-forward 验证`：写回参数后启动已有 walk-forward。

应用前展示变更差异。不得自动覆盖用户配置。应用动作不包含测试窗再寻优，也不自动同步到 Paper Trading。

当前按钮只检查是否存在 `bestResearchConfig`，不会因 `watch`/`not_recommended` 自动禁用。保留人工应用能力可以接受，但确认区必须显著展示推荐状态和风险；生产版可要求对非 `recommended` 结果增加二次风险确认。

## 14. 前端文件级状态与后续改动

| 文件 | 当前状态 |
| --- | --- |
| `frontend/src/lib/api.ts` | ✅ 创建、查询、轮询、取消、trials/candidates/folds/cost-scenarios |
| `frontend/src/App.tsx` | ✅ header tab、参数应用、应用后 Walk-forward；⚠️ runId namespace 恢复需修正 |
| `frontend/src/components/backtest/BacktestPage.tsx` | ✅ 接入联合工作台与模式切换 |
| `frontend/src/components/backtest/JointOptimizationWorkbench.tsx` | ✅ 启动、轮询、取消、结果和应用确认 |
| `frontend/src/components/backtest/OptimizationPanel.tsx` | ✅ 日期、市场池、预算、fold、seed、成本和轴开关 |
| `frontend/src/components/backtest/OptimizationResults.tsx` | ✅ 摘要、测试隔离、成本、fold、Top 10、候选和敏感度 |
| `frontend/src/components/backtest/OptimizationTrialTable.tsx` 等拆分组件 | ⬜ 尚不存在；当前结果表集中在 `OptimizationResults.tsx` |
| `frontend/src/styles.css` | ✅ 已有必要布局样式；仍需移动端和大结果集验收 |

MVP 继续使用 `App.tsx` 集中状态，不为该功能单独引入 Redux/Zustand。后续优先补分页接口、完整 trial 参数展示、研究轴敏感度和前端组件测试，而不是继续拆分文件。

## 15. 分阶段实施

### Phase 0：基线与契约 ✅

- 固化当前交易-only optimizer 测试；
- 记录现有 optimizer、研究和回测性能；（真实数据长期基线仍待补）
- 定义联合类型、状态和版本；
- 定义数据最低要求和预算上限；
- 确认 schema 迁移或重建策略。

当前结论：交易-only 回归测试通过，联合类型可编译；真实数据性能基线未固化。

### Phase 1：时间切分与防泄漏 ✅ / ⚠️

- 实现共享 time-series splitter；
- 实现 expanding folds；可配置 rolling step 尚未接线；
- 禁止短样本同窗退化；
- 加入 final holdout；
- 完成未来数据隔离测试。

当前结论：已有测试证明修改最终测试窗不改变参数选择；“不改变 trials/敏感度”和每折 pair 排行的联合专用测试待补。

### Phase 2：研究外层搜索 ✅ / ⚠️

- 研究轴白名单和依赖校验；
- 固定 seed 候选生成；
- 廉价筛选和完整重算；
- 进程内研究候选缓存；跨任务持久化缓存尚未实现；
- 配对稳定性聚合与淘汰原因。

当前结论：同 seed、同数据的候选和 winner 可复现；廉价筛选不是严格最终 p-value，完整研究只在入围 fold/holdout 重算。

### Phase 3：交易内层与稳健目标 ✅ / ⚠️

- 联合模式使用独立的随机采样 + 坐标下降；交易-only 才复用现有 optimizer；
- 聚合内层 folds；
- 成本压力；
- 硬约束；
- 联合目标与推荐状态；
- 交易参数敏感度；研究参数敏感度尚未实现；
- final holdout。

当前结论：完整返回最佳联合配置和一次 holdout；成本硬门槛、逐折最低交易数和研究轴敏感度仍需修正。

### Phase 4：任务、Worker 与持久化 ✅ / ⚠️

- 联合 Worker；
- progress 与 stage 增量更新；结果明细仍在终态批量落库；
- 取消、超时和终态保护；
- 服务重启处理；
- v15 → v16 轻量新增表迁移；更旧版本仍拒绝启动；
- 缓存和结构化日志。

当前结论：运行、取消、超时、孤儿终止和缓存有集成测试；重启不续跑、并发/增量落库未达到生产标准。

### Phase 5：回测页 ✅ / ⚠️

- 前端 API；
- 联合配置面板；
- 阶段进度；
- 结果、trials、folds、成本和敏感度；
- 参数差异与应用；
- walk-forward 复核；
- runId 恢复（当前 namespace key 有缺口）；

当前结论：可从页面完成一轮 MVP 联合优化、参数应用和 Walk-forward 请求；分页、范围编辑、浏览器测试和刷新恢复待补。

### Phase 6：性能与验收 ⬜

- 真实数据快速/标准/深度基准；
- 内存和并发限制；
- 大结果分页；
- 文档更新；
- 全量测试。

完成标准：在目标机器以真实数据测得并记录 quick/standard/deep 的 wall time、RSS、缓存命中和结果体积；默认预算可接受且无主线程长时间阻塞。

## 16. 测试计划

### 16.1 单元测试

当前已存在并纳入 `pnpm test`：

- `test/optimizationSearchSpace.test.ts`
- `test/optimizationSplitter.test.ts`
- `test/jointOptimizer.test.ts`
- `test/optimizationObjective.test.ts`

覆盖：

- 轴范围、步长、整数和离散值；
- 搜索空间与离散值（UI 单位换算的纯函数部分）；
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

仍需新增：研究轴邻域敏感度、交易轴严格 schema、`rollStepBars`、成本硬门槛、非有限指标和逐折最低交易数口径。特别注意：`test/optimizationObjective.test.ts` 目前测试 `objective.ts`，而 joint 运行路径存在重复实现，不能据此证明实际联合评分已被同一组测试覆盖。

### 16.2 隔离测试

现有测试已覆盖部分场景，联合模式还需扩展：

- ✅ final holdout 篡改不影响选择；
- fold cutoff 后数据不影响研究；
- selection 生效前不交易；
- 未收盘 bar 不进入；
- 后续市场快照不回填历史；
- funding 不从未来回填；
- ⬜ 篡改 holdout 不影响 trials/敏感度；
- ⬜ cutoff 后追加强相关序列不影响对应折的 pair 排行；
- ⬜ 后续上市/流动性变化的 symbol 不进入更早 fold 的 as-of universe。

### 16.3 Worker 与生命周期

覆盖：

- 正常完成；
- 排队取消；
- Worker 运行中取消；准备/回补阶段的立即取消待补；
- 超时；
- Worker 异常；
- 服务重启后的 running 任务被明确标记 failed（不是 resume）；
- cancelled 不被 completed 覆盖；
- trials 终态批量落库；增量落库待实现；
- 缓存命中；
- schema 不匹配明确失败。

### 16.4 API

覆盖：

- `trade_only` 向后兼容；
- `joint` 请求成功；
- 部分非法轴会被白名单过滤，非法范围的统一 400 契约待补；
- trade-only 可在 Worker 前返回 422 readiness；joint 的回补/readiness 在 deferred prepare 内执行，会剔除不就绪 symbol，少于 3 个时把已创建 run 标为 `failed`，尚无统一 422 预检或前端 excluded 列表；
- 自定义预算超限当前被裁剪；明确 400 契约待补；
- 轮询状态与 stage；
- candidates/folds 可查询；trials/candidates/folds 分页待补；
- cancel 幂等；
- runId 轮询可用；latest optimization 和刷新 namespace 恢复待补；
- 请求不能覆盖当前策略版本。

### 16.5 前端

覆盖：

- 轴选择；逐轴范围编辑与校验待补；
- 预算估算；
- 启动、取消、刷新恢复；
- 阶段进度；
- 失败和数据不足提示；
- Top 10 trials；完整分页列表待补；
- 成本压力；
- 参数应用；
- 应用后 walk-forward 请求；
- 不自动覆盖当前配置；
- ⬜ 浏览器端启动/取消/刷新恢复和应用差异测试。

### 16.6 全量门禁

当前门禁使用项目约定的 Node 包管理器：

```bash
pnpm test
```

本次核对结果：`pnpm test` 通过 158 个测试并完成前端/后端 TypeScript typecheck。测试失败不通过验收，不通过跳过、忽略或吞掉异常掩盖问题；该结果不替代真实数据性能和浏览器端验收。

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

当前 joint trial 的 `durationMs` 是占位值，候选级计时也混合了筛选与优化阶段；在修复真实计时前，不应发布 trial p50/p95 指标。

### 17.2 基准脚本

现有 `benchJointOptimization.ts` 使用合成行情覆盖 6/10 symbols 和自定义 quick/standard 小预算，并记录候选数、入围数、trials、folds、wall time、heap 增量、RSS 与结果 JSON 大小。它还不是生产基准：尚未覆盖真实 30/Top 50、deep、冷/热持久化缓存、取消和超时。

后续应在目标机器补齐：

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
- 进程内/结果缓存可减少重复研究（热缓存收益仍需真实数据测量）；
- trials 未来应采用分页；当前前端只渲染 Top 10；
- 完整 equity/trades 只保存最终候选，避免数据库膨胀。

## 18. 验收清单

### 功能（MVP）

- [x] 回测页可选择联合优化；
- [x] 可配置研究轴/交易轴开关、预算、folds 和成本；
- [x] 可启动、取消并轮询；刷新恢复 ⚠️（namespace 修复待补）；
- [x] 可查看研究候选、Top trials、folds、成本和交易轴敏感度；
- [x] 可应用研究和交易参数；
- [x] 可用应用后的配置启动 walk-forward。

### 功能（生产增强）

- [ ] 逐轴范围编辑、分页/过滤和完整 trial 参数审计；
- [ ] 研究轴敏感度与候选级成本脆弱度展示；
- [ ] 服务重启后的断点续跑或可验证的恢复策略。

### 正确性

- [x] 最终测试窗不参与选择；
- [x] 每折研究只读 cutoff 前数据；
- [x] 短样本不复用同窗冒充样本外；
- [x] 相同 seed 和版本可复现；
- [x] 成本压力参与稳健分；
- [x] 已实现的硬约束候选不会进入推荐；⚠️ 风险关系和 5 bps 盈利门槛待补；
- [x] 交易-only 模式保持兼容。

### 可观测性

- [x] 每个 run 和研究 candidate 可定位；trial/fold/cost 明细目前主要覆盖 winner；
- [x] 候选淘汰原因和 run 终态错误可见；
- [ ] 所有无交易原因都能在联合结果中细分；
- [x] 取消、超时和失败终态有日志与持久化状态；
- [ ] 对 progress/stage 单调性增加仓储级保护与回归测试；当前主要依赖 Worker 上报顺序；
- [ ] 候选/trial 级结构化日志字段完全稳定化。

### 性能与稳定性

- [x] 预算启动前可估算；
- [ ] 超候选/trial 上限请求明确返回 400；当前会裁剪；
- [x] Worker 不阻塞 API；
- [x] 当前全局队列并发受控（串行）；
- [x] 任务终态有 cancelled/timeout 保护；
- [ ] 大结果分页；
- [x] 重启后无永久 running 孤儿任务（明确标记 failed，不续跑）；
- [ ] 真实数据 quick/standard/deep 性能阈值。

## 19. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 联合搜索计算爆炸 | 无法交互使用 | 分层预算、廉价筛选、缓存、硬上限 |
| 多次尝试导致过拟合 | 样本外失效 | 嵌套验证、final holdout、敏感度惩罚 |
| 历史数据只有约 17 天 | folds 不可靠 | 明确最低数据要求，持续本地采集 |
| 零滑点过于乐观 | 推荐不可执行 | 0/2/5 bps 压力与成本脆弱度惩罚；补充压力场景盈利硬门槛 |
| 市场池幸存者偏差 | 结果虚高 | `current_top50` 已禁用；仍需把任务级 endTime 市场池改为逐折 cutoff as-of |
| SQLite 写竞争 | 任务失败 | 主线程统一写、终态批量写、WAL；增量写仍待评估 |
| 结果体积过大 | DB/前端变慢 | 当前只渲染 Top 10、只存汇总指标；分页和过滤仍待实现 |
| 服务重启遗留 running | 状态错误 | 启动时明确标记 failed；不假装支持 resume |
| 目标函数权重继续被调参 | 二次过拟合 | 权重版本化，不开放自由搜索 |
| 研究参数含义冲突 | 配置难解释 | 区分 research minLagEdge 与 execution minLagEdge |
| 前端 runId 恢复失效 | 用户误以为任务消失 | 统一 `hyperarbitrary.v16.*` storage key，并增加刷新回归测试 |
| 研究筛选与最终统计口径混淆 | p-value 被误读 | UI 明示 cheap score 仅用于筛选，入围候选才用完整 permutations |

## 20. 文件改动总览

当前实现相关的核心文件（含兼容路径）：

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
backend/src/workers/jointOptimizationWorker.ts
backend/src/api/optimization.ts
backend/src/repositories/optimizations.ts
backend/src/db/client.ts
backend/src/db/schema.ts
backend/src/app.ts

frontend/src/lib/api.ts
frontend/src/App.tsx
frontend/src/components/backtest/BacktestPage.tsx
frontend/src/components/backtest/OptimizationPanel.tsx
frontend/src/components/backtest/OptimizationResults.tsx
frontend/src/components/backtest/JointOptimizationWorkbench.tsx
frontend/src/styles.css

test/optimizationSearchSpace.test.ts
test/optimizationSplitter.test.ts
test/jointOptimizer.test.ts
test/optimizationObjective.test.ts
test/worker.test.ts
test/apiSmoke.test.ts
test/runPersistence.test.ts
test/walkForward.test.ts
test/jointPersistence.test.ts

benchJointOptimization.ts
docs/STRATEGY.md
docs/DATA_MODEL.md
README.md
```

旧计划曾列出的 `OptimizationTrialTable.tsx`、`OptimizationSensitivity.tsx`、`OptimizationFoldResults.tsx` 和 `ParameterField.tsx` 当前并不存在；它们不应继续作为“已计划但已接入”的文件引用。后续新增文件只在分页、组件测试或研究轴敏感度确实需要时再拆分。

## 21. 文档关联

- 策略、信号、持仓与版本口径见 `docs/STRATEGY.md`；
- 数据表、coverage、`datasetVersion` 与并发见 `docs/DATA_MODEL.md`；
- 当前交易参数优化实现见 `backend/src/optimization/`；
- 当前回测页面见 `frontend/src/components/backtest/`。

`README.md` 已改为引用本文件，旧的 `docs/backtest_optimize.md` 已删除，不需要再保留兼容入口。关联文档仍有一处需要同步：`docs/DATA_MODEL.md` 顶部已写 schema v16，但末尾“当前算法版本”段仍写 schema v15，应在下一次文档整理中统一。

## 22. 最终交付标准

当前实现达到的是 MVP，不等同于以下全部标准。发布前需逐项把 ⚠️/⬜ 清零。

只有同时达到以下条件，联合优化才可视为可用：

1. 研究参数和交易参数确实在同一候选评价协议下被选择；
2. 不是固定配对上的交易参数优化换名；
3. 每折市场池、研究、信号和价格都只使用 cutoff 时可见数据，最终测试窗从未参与选择；
4. 成本压力、最差折、交易/研究参数敏感度进入推荐判断；
5. 任务可取消、可超时、可恢复或明确终止；
6. 回测页和持久化明细可解释每个推荐、警告及入围候选的淘汰过程；
7. walk-forward 复核与优化结果分开展示；
8. 全量测试和性能基线通过；
9. 没有删除或破坏现有回测、优化和 Paper Trading 能力。

当前尚未满足第 3（逐折市场池）、第 4（研究轴敏感度）、第 6（全候选审计轨迹）和第 8（真实数据性能/浏览器验收）项，因此应标记为“可试用 MVP”，不能标记为生产推荐系统。
