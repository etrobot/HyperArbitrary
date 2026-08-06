# 点击回测后的端到端链路优化计划

## 1. 背景与问题

当前一次 Top 50 研究可以出现以下结果：

- 210 天行情回补 50/50 完成；
- 44 个标的满足约 1734 根 bar 和最新 2 小时的新鲜度要求；
- 3/3 个滚动 folds 完成，共检验 34,056 个假设；
- 36 个假设通过 FDR；
- 最终稳定候选为 0。

这里包含两个不同层面的问题：

1. **统计结果本身不一定异常。** `fdrPassedCount` 是各 fold 内通过 FDR 的假设数之和；候选随后还要经过置换检验、独立验证窗和跨 fold 稳定性过滤。默认 3 folds、`minFoldsRatio = 0.34` 时，同一配对至少要在 2 个 fold 入选。因此 FDR 通过 36 个、最终稳定候选 0 是允许出现的结果，不能通过降低 FDR、`minLagEdge` 或稳定性门槛强行生成候选。
2. **产品链路确实不完整。** 当前前端的研究、异步行情回补和回测是三条独立链路：
   - `RUN RESEARCH` 调用 `/api/research/runs`；
   - 排行中的 `BACKTEST` 只切换到回测页面；
   - `RUN BACKTEST` 只回测当前选中的单个配对；
   - 前端已经定义异步回补 API，但没有接入上述按钮；
   - 现有排行只包含研究评分，没有表示回测状态和回测结果。

本计划的目标不是修改统计口径，而是让用户点击一次“回测”后，可靠地完成：

```text
固定 Top 50 快照
  -> 检查 bar 数和新鲜度
  -> 按需采集/回补行情
  -> 回补后再次检查
  -> 滚动研究
  -> 对稳定候选执行回测
  -> 生成带研究分和回测指标的评分榜
```

## 2. 现状依据

### 2.1 当前前端调用

- `frontend/src/App.tsx`
  - `startResearch()` 只执行研究；
  - `openBacktest()` 只保存配对并切换页面；
  - `executeBacktest()` 只执行所选配对的回测；
  - 全局只有一个 `busy` 和一个字符串 `error`，无法表达各阶段进度和逐标的失败原因。
- `frontend/src/lib/api.ts`
  - 已有 `createBackfillRun()`、`fetchBackfillRun()`，但没有组件调用；
  - `runResearch()` 和 `runBacktest()` 各自创建任务并轮询；
  - readiness 的结构化响应被转换为普通错误字符串。

### 2.2 当前后端调用

- `backend/src/api/research.ts`
  - 研究所需 bar 数由 `rollingContextBars(...)`、`maxLagBars` 和验证窗共同计算，默认约为 1734；
  - 创建研究任务前会同步调用 `ingest.backfillSymbols()`；
  - 回补后用 `inspectCandleReadiness()` 分别检查数量与新鲜度；
  - 研究只使用 `enoughBars && fresh` 的标的，少于两个时返回 422；
  - 回测同样内联回补，但固定只要求 60 根 bar，与研究门槛不一致。
- `backend/src/services/dataCoverage.ts`
  - readiness 已返回 `barCount`、`missingBars`、`latestTimestamp`、`staleByMs`；
  - 新鲜度默认要求最新已收盘 bar 不早于 `endTime - 2h`；
  - `computeCoverage()` 会检查 1h 网格中间缺口，覆盖不完整时 `datasetVersion = null`。
- `backend/src/services/backfillManager.ts`
  - 已支持异步回补、进度、取消和 `partial_failed`；
  - 任务间串行、单任务内默认 3 个 symbol 并发，适合接入长时间 Top 50 回补。
- `backend/src/research/engine.ts`
  - 最终候选经过“FDR -> 置换 -> 验证 -> 跨 fold 稳定性”漏斗；
  - `pairs: []` 是合法完成结果，不是 worker 失败。

## 3. 目标行为与硬性约束

### 3.1 用户行为

市场页、研究页或回测页的主“回测”按钮都应启动同一种 pipeline。一次点击后不再要求用户手动执行研究、选择配对、再次点击回测。

按钮启动时固定以下输入，整个运行期间不得因市场快照刷新而变化：

- Top 50 的 snapshot id 和 symbols；
- `endTime` / data cutoff；
- 研究配置与 rolling options；
- 回测配置；
- 策略、特征引擎和趋势配置版本。

### 3.2 数据门槛

1. 只统计 `timestamp < endTime` 且 `closeTimestamp < endTime` 的已收盘 bar。
2. 每个 symbol 必须同时满足：
   - `barCount >= requiredBars`；
   - `latestTimestamp >= endTime - HISTORY_END_DRIFT_MS`。
3. pipeline 的 `requiredBars` 必须复用研究所需 bar 数计算，不得在 pipeline 内再使用回测路由当前固定的 60 根门槛。
4. readiness 通过不代表数据无中间缺口。研究前还要运行 coverage 检查；存在中间缺口时继续执行需要显式标记 `datasetVersion = null`、禁用缓存并在结果中展示警告。
5. 晚上市标的没有不存在的历史可回补。回补结束后仍不满足门槛时，应记录并排除，不得伪造 bar。

### 3.3 统计约束

- 不为了得到非空榜单自动调低 `fdrQ`、`minLagEdge`、置换检验要求或 `minFoldsRatio`。
- FDR 通过数不能命名为最终候选数。
- `pairs: []` 应作为“研究完成但无稳定候选”的软成功，停止回测并输出完整漏斗诊断。
- 不读取测试窗结果反向选择研究参数，避免数据泄漏。

### 3.4 回测与榜单口径

首版最终榜单不新造黑箱综合分：

- `score` 继续使用现有 `PairResearchResult.score`，作为研究评分和默认排序；
- 对进入回测的每个配对展示回测状态及指标；
- 回测指标至少包括 `totalReturnPct`、`sharpe`、`maxDrawdownPct`、`winRate`、`profitFactor`、`tradeCount` 和成本；
- 组合回测结果还要展示 `pairContributions`，但不能把组合贡献误称为单配对 Sharpe；
- 如果后续要增加 `backtestScore` 或 `combinedScore`，必须先在 `docs/STRATEGY.md` 定义公式、归一化样本、权重和空值处理，再写入代码。本阶段不临时发明权重。

为控制 Top 50 研究后的回测成本，默认回测全部稳定候选，但受现有 `maxPairs` 上限约束。每个候选执行单配对回测，用于生成可比较的行级指标；同时可选执行一次全部候选的组合回测，用于展示共享资金和敞口约束下的整体表现。两类结果必须分开展示。

## 4. 统一 Pipeline 设计

### 4.1 新增后端编排任务

建议新增独立模块，而不是把更多逻辑继续堆入现有 research/backtest 路由：

```text
backend/src/api/pipeline.ts
backend/src/services/pipelineManager.ts
backend/src/repositories/pipelineRuns.ts
```

建议挂载以下新接口；这些是待实现接口，不是当前已有 API：

```text
POST /api/pipeline/runs
GET  /api/pipeline/runs/:id
POST /api/pipeline/runs/:id/cancel
```

创建请求：

```json
{
  "snapshotId": "可选；未传时服务端刷新并固定最新 Top 50",
  "symbols": ["可选；仍需限制在固定快照 Top 50 内"],
  "days": 210,
  "endTime": 0,
  "researchConfig": {},
  "rollingOptions": {
    "folds": 3,
    "trend": true
  },
  "backtestConfig": {},
  "runPortfolioBacktest": true
}
```

`endTime = 0` 仅表示示例占位。真实请求未传时由服务端确定一次并持久化，后续阶段全部复用，不能在每个阶段重新调用 `Date.now()`。

任务状态建议为：

```text
status:
  queued | running | completed | completed_empty |
  partial_failed | failed | cancelled

stage:
  snapshot | readiness | backfill | verify |
  research | pair_backtests | portfolio_backtest |
  ranking | completed
```

`GET /api/pipeline/runs/:id` 至少返回：

```ts
interface PipelineRunView {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'completed_empty'
    | 'partial_failed' | 'failed' | 'cancelled';
  stage: 'snapshot' | 'readiness' | 'backfill' | 'verify'
    | 'research' | 'pair_backtests' | 'portfolio_backtest'
    | 'ranking' | 'completed';
  progress: number;
  snapshotId: string;
  symbols: string[];
  endTime: number;
  requiredBars: number;
  readiness: CandleReadiness | null;
  excludedSymbols: Array<{
    symbol: string;
    reason: 'insufficient_bars' | 'stale' | 'backfill_failed';
    barCount: number;
    missingBars: number;
    latestTimestamp: number | null;
    staleByMs: number | null;
  }>;
  researchRunId: string | null;
  pairBacktests: Array<{
    pairId: string;
    runId: string | null;
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    error: string | null;
  }>;
  portfolioBacktestRunId: string | null;
  result: PipelineResult | null;
  error: string | null;
}
```

类型应放入 `shared/types.ts`，前后端共用，避免前端复制一份不一致的字符串联合类型。

### 4.2 状态流转

```mermaid
stateDiagram-v2
  [*] --> snapshot
  snapshot --> readiness
  readiness --> verify: 全部达标
  readiness --> backfill: 存在数量不足或陈旧标的
  backfill --> verify
  verify --> research: 至少两个标的达标
  verify --> failed: 少于两个标的达标
  research --> completed_empty: 没有稳定候选
  research --> pair_backtests: 存在稳定候选
  pair_backtests --> portfolio_backtest: 启用组合回测且至少一个单配对成功
  pair_backtests --> ranking: 未启用组合回测
  portfolio_backtest --> ranking
  ranking --> completed
  ranking --> partial_failed: 部分配对回测失败
```

阶段只能向前推进。取消、失败或服务重启恢复时，不得再次创建已经成功完成的子任务。pipeline 记录各子任务 id，通过这些 id 实现幂等恢复。

### 4.3 详细执行步骤

#### 阶段 A：snapshot

1. 刷新一次 `metaAndAssetCtxs`；
2. 按 `dayNtlVlm` 固定 Top 50；
3. 持久化 snapshot id、symbols 和 `endTime`；
4. 后续阶段只使用该列表，禁止运行中静默换池。

#### 阶段 B：readiness

1. 使用统一函数计算滚动研究需要的 `requiredBars`；
2. 从本地库读取指定窗口的 candles；
3. 调用现有 `inspectCandleReadiness()`；
4. 持久化逐 symbol 的数量、新鲜度和缺失量；
5. 全部达标则跳过网络回补，直接进入 verify。

这里要把当前研究路由中的 required-bars 计算提取为公开纯函数，例如放入研究配置模块，由 research API、pipeline 和测试共同调用。函数命名以实现时仓库约定为准，本计划不假定当前已经存在该 API。

#### 阶段 C：backfill

1. 仅对 `!enoughBars || !fresh` 的 symbols 创建异步回补；
2. 复用 `BackfillManager` 的进度、取消、限流和 `partial_failed`；
3. pipeline 不得等待一个同步 HTTP 请求完成 Top 50 回补；
4. 每个 symbol 完成时记录 candles/funding 保存数量和错误；
5. 回补调用增加结构化日志：`pipelineRunId`、`backfillRunId`、`symbol`、`startTime`、`endTime`、`savedBars`、`durationMs`、`error`。

现有 `BackfillManager.run()` 接受 days、start/end 和 symbols，但未接受研究的 `minimumBars`。实现时需要保证其回补窗口覆盖 `requiredBars`；不能只传一个不足以覆盖 rolling context 的固定窗口。

#### 阶段 D：verify

回补完成后必须重新读取数据库并再次执行 readiness，不能根据“API 请求成功”推断数据已足够。

处理规则：

- 至少两个 symbols 达标：以 ready 子集继续，记录被排除 symbols；
- 少于两个 symbols 达标：pipeline `failed`，返回完整 readiness；
- 部分回补失败但仍有至少两个 ready symbols：继续研究，最终状态至少为 `partial_failed`；
- coverage 存在中间缺口：允许研究，但 `datasetVersion = null`、禁用缓存并添加显式 warning；
- 如果产品希望“必须 Top 50 全部达标才研究”，应新增 strict 模式；默认保持现有“ready 子集继续”的语义。

#### 阶段 E：research

1. 用 ready symbols、固定 `endTime` 和固定配置创建研究任务；
2. 调用研究路由时设置 `backfill: false`，避免二次采集；
3. 轮询或由服务层订阅研究子任务状态；
4. 保存完整 fold 漏斗：
   - `hypothesisCount`；
   - `fdrPassedCount`；
   - `permutationPassedCount`；
   - `candidates`；
   - 跨 fold 稳定候选数。

若 `pairs.length === 0`：

- pipeline 结束为 `completed_empty`；
- 不创建任何回测任务；
- 榜单为空，但页面必须展示每个 fold 在哪一层归零；
- 不把该状态显示为网络错误或 worker 失败。

#### 阶段 F：pair_backtests

1. 对 `research.pairs` 中每个稳定候选创建一个现有 `/api/backtest/runs` 子任务；
2. 统一传入固定 `startTime`、`endTime`、`datasetVersion` 和 `backfill: false`；
3. 使用有上限的并发队列，初始建议并发 2，避免同时启动过多 worker 和 SQLite 写入；
4. 单个配对失败只标记该行失败，不取消其它配对；
5. 取消 pipeline 时，取消尚未完成的研究和回测子任务。

回测 API 当前固定要求 60 bars。实现 pipeline 前应把回测 readiness 门槛改为根据回测实际信号窗口计算，且 pipeline 传入的数据窗口不得小于研究窗口。不能出现研究已使用 1734 根 bar、回测却因另一个隐式窗口重新采集或使用不同 cutoff 的情况。

#### 阶段 G：portfolio_backtest

如果开启组合回测，将所有单配对回测成功的候选一次性传给现有 portfolio worker，得到共享资金、最大持仓数、单标的敞口和成本约束下的整体结果。

- 单配对结果用于榜单横向比较；
- 组合结果用于评价候选集合；
- 两者使用同一数据版本、cutoff 和配置；
- 组合回测失败不删除已完成的单配对结果，pipeline 标记 `partial_failed`。

#### 阶段 H：ranking

生成 `PipelineResult`：

```ts
interface PipelineRankingRow {
  rank: number;
  pairId: string;
  leader: string;
  follower: string;
  researchScore: number;
  foldsSelected: number | null;
  foldsTotal: number | null;
  selectionRate: number | null;
  validationLagEdge: number;
  permutationP: number;
  backtestStatus: 'completed' | 'failed' | 'cancelled' | 'skipped';
  totalReturnPct: number | null;
  sharpe: number | null;
  maxDrawdownPct: number | null;
  winRate: number | null;
  profitFactor: number | null;
  tradeCount: number | null;
  totalCosts: number | null;
  error: string | null;
}

interface PipelineResult {
  research: RollingResearchResult;
  ranking: PipelineRankingRow[];
  portfolioBacktest: PortfolioBacktestResult | null;
  warnings: string[];
}
```

排序规则首版固定为：

1. `researchScore` 降序；
2. 同分时 `selectionRate` 降序；
3. 再同分时 `pairId` 升序，保证确定性。

回测失败的行不删除，保留原研究排名并显示失败原因。这样既能确认 pipeline 已执行到回测，也不会把“回测服务失败”错误解释为“研究没有候选”。

## 5. 前端改造

### 5.1 统一入口

修改 `frontend/src/App.tsx`：

- 将主按钮改为调用 pipeline API；
- 按钮运行中显示当前阶段，而不只显示 `RUNNING…`；
- 用 `pipelineRun` 取代单一 `busy` 来驱动页面；
- pipeline 完成后直接进入评分榜；
- 保留单配对 `RUN BACKTEST` 作为榜单行级复跑能力，但不再承担完整链路。

建议阶段文案：

```text
固定市场快照
检查行情
采集行情 31/50
复检行情
滚动研究 2/3 folds
回测候选 4/12
生成评分榜
```

### 5.2 API 客户端

修改 `frontend/src/lib/api.ts`：

- 新增 create/get/cancel pipeline 的客户端函数；
- 轮询间隔从固定 250ms 调整为 500ms 至 1s，或按任务时长退避；
- 保留服务端返回的结构化错误体，不能只抛 `detail` 字符串；
- 页面卸载不自动取消服务端任务，用户显式点击取消时才取消；
- 网络轮询短暂失败时展示连接状态，服务端任务仍可继续。这里应使用明确的有限重试和日志，不能用空 catch 掩盖错误。

### 5.3 评分榜与诊断

修改或扩展 `PairRankingTable`：

- 增加回测状态、收益、Sharpe、最大回撤、胜率、交易数和成本列；
- 研究分与回测指标分栏，不显示未经定义的综合分；
- 行级失败显示具体错误；
- `completed_empty` 时展示 fold 漏斗，而不是只显示空表。

新增 pipeline 进度组件，展示：

- Top 50 请求数、ready 数、排除数；
- 每个 symbol 的 bar 数、缺失数、最新 bar 和 stale 时长；
- 回补成功、失败和保存 bar 数；
- 每个 fold 的 FDR、置换、验证候选数；
- 单配对回测完成/失败数量；
- datasetVersion、data cutoff、策略版本和 cache hit。

## 6. 后端日志与可观测性

所有阶段统一使用现有 `structuredLog()`，至少包含：

```text
pipelineRunId
stage
status
progress
snapshotId
symbolCount
readyCount
excludedCount
requiredBars
researchRunId
backtestRunId
pairId
datasetVersion
dataCutoff
durationMs
error
```

关键日志事件：

- `pipeline_created`
- `snapshot_locked`
- `readiness_checked`
- `backfill_started`
- `backfill_symbol_completed`
- `backfill_completed`
- `readiness_verified`
- `research_started`
- `research_funnel_completed`
- `research_empty`
- `pair_backtest_started`
- `pair_backtest_completed`
- `pair_backtest_failed`
- `portfolio_backtest_completed`
- `ranking_completed`
- `pipeline_cancelled`
- `pipeline_failed`

禁止空 catch。可恢复错误也必须记录级别、阶段和关联 id，避免前端只看到“0 个候选”而无法区分数据淘汰、统计淘汰和任务失败。

## 7. 失败策略

| 场景 | pipeline 行为 | UI 行为 |
| --- | --- | --- |
| 行情全部已足够且新鲜 | 跳过 backfill | 显示“无需采集” |
| 部分 symbol 回补失败，但 ready symbols >= 2 | 继续研究，最终至少 `partial_failed` | 展示排除标的及原因 |
| ready symbols < 2 | `failed`，不启动研究 | 展示逐标的 readiness |
| coverage 有中间缺口 | 继续但禁用缓存，加入 warning | 显示数据覆盖不完整 |
| 研究 worker 失败 | `failed`，不启动回测 | 展示 researchRunId 和错误 |
| 研究完成但稳定候选为 0 | `completed_empty` | 展示完整 fold 漏斗 |
| 单个配对回测失败 | 其它配对继续 | 对应榜单行显示失败 |
| 组合回测失败 | 保留单配对榜，`partial_failed` | 榜单可用，组合卡片报错 |
| 用户取消 | 取消活动子任务，状态 `cancelled` | 保留已完成阶段和进度 |
| 服务重启 | 根据已持久化子任务 id 恢复或判定终态 | 继续轮询同一个 pipeline id |

## 8. 实施顺序

### Phase 1：统一类型、门槛和诊断

涉及：

- `shared/types.ts`
- `backend/src/api/research.ts`
- `backend/src/services/dataCoverage.ts`
- `backend/src/research/engine.ts`
- `frontend/src/App.tsx`

任务：

1. 提取统一 required-bars 计算；
2. 在研究 summary 中明确区分 FDR、置换、fold candidate 和 stable candidate；
3. 修正 `CONFIRMED PAIRS` 仅标注 permutation 的错误文案；
4. 前端结构化展示 readiness 和空候选漏斗。

完成标准：不改统计门槛，也能明确解释 36 个 FDR 通过为何最终为 0。

### Phase 2：持久化 Pipeline 和异步回补

涉及：

- 新增 pipeline router、manager、repository；
- `backend/src/app.ts`
- `backend/src/services/backfillManager.ts`
- 数据库 schema/migration；
- `shared/types.ts`

任务：

1. 实现 pipeline 状态机；
2. 接入固定 Top 50 snapshot；
3. 执行 readiness -> async backfill -> verify；
4. 增加取消、恢复和结构化日志。

完成标准：Top 50 冷启动时，创建接口立即返回 202 和 task id，HTTP 请求不等待 210 天行情同步回补。

### Phase 3：研究和批量单配对回测

任务：

1. pipeline 创建研究子任务并关闭重复 backfill；
2. `pairs: []` 正确结束为 `completed_empty`；
3. 对稳定候选限并发执行单配对回测；
4. 生成带回测指标的研究评分榜；
5. 可选执行全部候选组合回测。

完成标准：一次点击可以得到完整榜单，任一单配对失败不会清空其它结果。

### Phase 4：前端一键流程

任务：

1. 主按钮接入 pipeline；
2. 增加阶段进度、取消和刷新后恢复；
3. 增加 readiness、fold 漏斗和回测列；
4. 区分 `completed`、`completed_empty`、`partial_failed` 和 `failed`。

完成标准：用户无需手动切换“研究 -> 选择配对 -> 回测”。

### Phase 5：缓存、并发与回归验证

任务：

1. pipeline cache key 覆盖 snapshot、symbols、cutoff、research config、rolling options、backtest config 和全部版本号；
2. 数据覆盖不完整时禁止错误命中缓存；
3. 限制回测 worker 并发；
4. 增加端到端测试和固定 seed 的可复现测试。

## 9. 测试计划

### 9.1 单元测试

- required-bars 在 API、pipeline 和研究 worker 输入中一致；
- readiness 忽略未收盘 bar；
- `barCount` 足够但 stale 时仍不 ready；
- bar 新鲜但数量不足时仍不 ready；
- coverage 中间缺口令 `datasetVersion = null`；
- 3 folds、`minFoldsRatio = 0.34` 时至少需要 2 folds 入选；
- 最终榜单排序具有确定性。

### 9.2 API/任务生命周期测试

- `POST /api/pipeline/runs` 立即返回 202；
- 全部 ready 时不创建 backfill；
- 部分不 ready 时只回补对应 symbols；
- 回补后必须再次检查；
- 少于两个 ready symbols 时不创建 research run；
- research `pairs: []` 时状态为 `completed_empty` 且无 backtest runs；
- N 个候选创建 N 个单配对回测；
- 单个回测失败后其它回测继续；
- 取消 pipeline 会取消活动子任务；
- 服务重启后同一 pipeline id 可恢复；
- 相同完整 cache key 命中缓存，cutoff 或任一配置变化不命中。

### 9.3 端到端验收

#### 场景 A：本地无历史数据

点击一次回测后应看到：

```text
检查行情 -> 异步采集 -> 复检 -> 研究 -> 回测 -> 评分榜
```

且浏览器请求不会因同步回补长时间挂起。

#### 场景 B：行情已完整

点击后跳过采集，直接进入研究；日志明确记录 `backfill_skipped` 和原因。

#### 场景 C：部分晚上市标的

无法补足的标的被排除，其余 ready 子集继续；结果记录实际研究 universe，不把 50 个请求标的误写成 50 个有效标的。

#### 场景 D：FDR > 0、稳定候选 = 0

任务为 `completed_empty`，页面展示每个 fold 的 FDR、置换和验证候选数量，不启动回测，也不自动放宽阈值。

#### 场景 E：存在稳定候选

所有候选都有行级回测终态；成功行显示指标，失败行显示错误；榜单保留研究评分顺序。

## 10. 最终验收标准

以下条件全部满足才视为优化完成：

- [ ] 用户点击一次主“回测”按钮即可启动完整 pipeline；
- [ ] pipeline 固定 Top 50 snapshot 和统一 data cutoff；
- [ ] 研究前逐 symbol 检查 bar 数量与最新 2 小时新鲜度；
- [ ] 只对不足或陈旧的 symbols 异步回补；
- [ ] 回补后重新读取数据库并复检；
- [ ] readiness、coverage、研究和回测使用一致的数据边界；
- [ ] 研究完成后自动回测所有稳定候选；
- [ ] 无稳定候选时输出漏斗诊断，不伪造候选；
- [ ] 最终榜单同时展示现有研究分与单配对回测指标；
- [ ] 单配对失败不会导致整榜丢失；
- [ ] 页面能区分空结果、部分失败、任务失败和用户取消；
- [ ] 每个阶段都有可关联的结构化日志；
- [ ] pipeline 支持取消、刷新后继续查看以及服务重启恢复；
- [ ] 自动化测试覆盖冷启动、无需回补、部分失败、空候选和正常榜单。

## 11. 明确不在本次优化范围内

- 不调整 FDR、置换检验、验证窗或跨 fold 稳定性门槛来增加候选；
- 不使用当前 `impactPxs` 伪造历史盘口滑点；
- 不改变组合回测的开平顺序、funding 逐小时结算和敞口语义；
- 不把 `dayNtlVlm` 当作历史成交额；
- 不恢复已经废弃的同步研究或同步回测入口；
- 不在没有策略文档定义的情况下增加综合评分公式。
