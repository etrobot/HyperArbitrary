# 任意标的 Lead-Lag 回测优化计划

## 1. 目标

回测要发现的是市场池中**任意两个标的**之间的 Lead-Lag：

```text
leader(t - lag) -> follower(t)
```

每个候选只允许依赖：

- leader 自己的历史 bar；
- follower 自己的历史 bar；
- 两者共同存在的已收盘时间点。

BTC 只是普通标的。BTC 可以作为 leader 或 follower 参与扫描，但不能作为所有非 BTC 配对的强制第三因子，不能决定其他两个标的是否有资格进入研究，也不能改变它们的收益序列。

本计划的第一优先级是移除研究引擎中的 BTC 强依赖，恢复真正的全市场任意配对扫描。后续再优化统计筛选、每日候选延续和交易触发。

## 2. 已确认的根本问题

问题位于 `backend/src/research/engine.ts` 的 `buildPairAxes()`。

当前矩阵路径会先检查 leader、follower 和 BTC 三者在同一时间点是否有效：

```typescript
const btcValid = btcIndex < 0
  || input.matrix.valid[btcIndex * input.matrix.width + t] === 1;

if (leaderValid && followerValid && btcValid) {
  // 收集该时间点
}
```

随后，只要市场池里存在 BTC，所有非 BTC 配对都会执行：

```typescript
x = residualize(x, btcReturns);
y = residualize(y, btcReturns);
```

这造成三个直接错误。

### 2.1 任意两标的研究被错误变成三标的研究

研究 `SOL -> ETH` 时，本应只要求 SOL 和 ETH 在同一小时有有效收益。当前实现还要求 BTC 同一小时有效，BTC 缺失的时间点会被提前删除。

实际有效样本变成：

```text
SOL ∩ ETH ∩ BTC
```

正确口径应为：

```text
SOL ∩ ETH
```

单标的各有几千根 bar，仍然可能因为 BTC 的时间轴、缺口或市场池状态导致非 BTC 配对样本被压缩甚至直接消失。

### 2.2 原始两标的 Lead-Lag 被强制改写

当前非 BTC 配对不是在原始 log return 上计算，而是在分别回归 BTC 后的残差上计算。算法回答的是：

> 扣掉 BTC 同期线性成分后，两个标的的残差是否存在 Lead-Lag？

但本项目要回答的是：

> 任意两个标的的实际收益是否存在可交易的 Lead-Lag？

这是两个不同问题。BTC 残差模型不应被硬编码成所有配对的唯一研究口径。

### 2.3 不同配对使用不同口径，排行不可直接比较

当前：

- BTC 参与的配对使用 `raw`；
- 非 BTC 配对使用 `residual`。

两类配对的相关性、Lag Edge、p 值和评分来自不同数据变换，却进入同一个 Top-K 排行。这会系统性改变候选分布，不是一个统一的任意配对扫描。

## 3. 正确的研究定义

### 3.1 收益

每个标的独立计算 1h log return：

```text
r_symbol(t) = ln(close(t) / close(t - 1))
```

不做 BTC 残差化，不引入任何第三标的。

### 3.2 两两对齐

对有方向配对 `(leader, follower)`：

```text
pair timestamps =
  timestamps where leader return is valid
  AND follower return is valid
```

只在这条 pair-local 时间轴上计算：

- 同期相关；
- `lag = 1..maxLagBars` 的滞后相关；
- Lag Edge；
- 方向命中率；
- 训练、验证和测试指标；
- 置换检验。

BTC 与任何其他 symbol 完全同权：

```text
BTC -> ETH
ETH -> BTC
SOL -> ETH
ETH -> SOL
...
```

### 3.3 Lead-Lag 指标

首版保留当前核心定义，避免一次修改过多变量：

```text
laggedCorrelation =
  corr(leader(t - lag), follower(t))

synchronousCorrelation =
  corr(leader(t), follower(t))

lagEdge =
  abs(laggedCorrelation) - abs(synchronousCorrelation)
```

先只改变输入序列和两两对齐方式，不同时修改 FDR、置换检验、折数和评分。这样才能单独验证移除 BTC 因子的影响。

## 4. 第一阶段：彻底移除 BTC 强依赖

### 4.1 修改 `buildPairAxes()`

目标逻辑：

```typescript
for (const leader of symbols) {
  for (const follower of symbols) {
    if (leader === follower) continue;

    const timestamps = [];
    const leaderReturns = [];
    const followerReturns = [];

    for (const timestamp of matrix.timestamps) {
      if (!leaderValid(timestamp) || !followerValid(timestamp)) continue;

      timestamps.push(timestamp);
      leaderReturns.push(leaderReturn(timestamp));
      followerReturns.push(followerReturn(timestamp));
    }

    if (timestamps.length < minRequiredSamples) continue;

    axes.push({
      leader,
      follower,
      basis: 'raw',
      timestamps,
      x: leaderReturns,
      y: followerReturns,
    });
  }
}
```

必须删除：

- `btc` returns map；
- `btcIndex`；
- `btcValid`；
- factor 完整性检查；
- `residualize()` 在配对研究中的调用；
- “非 BTC 使用 residual、BTC 配对使用 raw”的分支。

如果 `residualize()` 删除后没有其他调用，应一并删除该死代码；若仍有独立实验使用，则移到明确命名的实验模块，不能留在默认研究路径。

### 4.2 统一结果口径

默认研究的所有 `PairResearchResult.returnBasis` 都应为 `raw`。

建议将类型收窄为：

```typescript
returnBasis: 'raw';
```

如果未来确实需要研究市场中性残差，应单独设计可选模型：

```typescript
factorModel: 'none' | 'market_residual';
```

但默认必须是 `none`，并且 factor symbol 或市场指数必须显式配置。不能再用“市场池里恰好存在 BTC”作为隐式开关。本轮不实现该扩展。

### 4.3 清理错误说明

同步修改：

- `docs/STRATEGY.md` 中强制 BTC 残差化的规则；
- 代码注释中的 BTC factor 描述；
- 测试中“BTC 配对 raw、非 BTC 配对 residual”的旧断言；
- 任何把缺少 BTC 解释为非 BTC 配对不可研究的日志或统计字段。

文档应明确：

> 默认 Lead-Lag 发现基于两个标的的原始 log return。BTC 是普通候选标的，不是全局因子。

## 5. 第二阶段：验证任意配对确实恢复

不能只看最后有没有交易，必须先验证研究轴和候选数量。

### 5.1 新增配对轴统计

每个决策日记录：

```text
symbolCount
orderedPairCount = N * (N - 1)
pairAxisBuiltCount
pairAxisRejectedByOverlap
pairAxisSampleMin
pairAxisSampleMedian
pairAxisSampleMax
hypothesisCount
fdrPassedCount
permutationPassedCount
validationPassedCount
stableCandidateCount
selectedPairCount
```

同时为被排除的配对记录有限数量的样例：

```text
leader
follower
leaderValidBars
followerValidBars
overlapBars
requiredOverlapBars
reason
```

日志中不再出现 `excludedByBtcFactor`，因为默认算法不存在 BTC factor。

### 5.2 关键对照

对同一份数据、同一决策日、同一随机种子运行修改前后版本：

```text
旧版：leader ∩ follower ∩ BTC + BTC residual
新版：leader ∩ follower + raw return
```

至少对比：

- 建成的 pair axes 数量；
- 每个非 BTC 配对的有效样本数；
- FDR 分母和通过数；
- 置换通过数；
- 稳定候选数；
- 每日 Top-K；
- 最终交易数。

预期结果不是保证每一天都有配对，而是：

1. 非 BTC 配对不再因 BTC 数据缺失被排除；
2. `SOL -> ETH` 的样本数只由 SOL 和 ETH 决定；
3. 所有配对使用相同 raw return 口径；
4. 候选为零时能证明是两标的统计检验未通过，而不是第三标的造成。

## 6. 第三阶段：修复每日滚动发现

移除 BTC 强依赖后，再处理“某日通过、次日完全消失”的滚动抖动。

### 6.1 每日完整重算保持不变

每个 UTC 决策日仍然只使用该时点之前已收盘的数据：

```text
research window end < decisionTime
```

不得用未来 bar，不得用全区间最终候选回填历史日期。

### 6.2 增加候选生命周期

当前每日 Top-K 相互独立。建议把已严格通过的配对维护为：

```text
new -> active -> expired
```

建议参数：

```text
selectionTtlDays = 3
```

规则：

- 当日通过完整研究：`selectionSource = fresh`；
- 最近 3 天内通过过，且当日方向没有反转、数据仍完整：`selectionSource = carried`；
- 超过 TTL、方向反转、有效样本不足：`expired`；
- 从未通过完整统计检验的配对不能仅靠 TTL 进入交易。

这样做是减少每日选择抖动，不是绕过 FDR 和置换检验。

## 7. 第四阶段：优化筛选功效

只有完成 raw pair 基线后，才能判断剩余配对少是不是统计门槛导致。

### 7.1 不立即修改的参数

第一轮禁止同时修改：

```text
fdrQ = 0.10
permutations = 200
minLagEdge = 0.03
folds = 3
minFoldsRatio = 0.34
```

否则无法区分候选增加究竟来自移除 BTC，还是来自放松门槛。

### 7.2 明确跨折门槛

当前：

```text
ceil(3 * 0.34) = 2
```

即至少 2 折通过。后续应新增显式参数：

```text
minFoldsSelected = 2
```

避免 ratio 在少量折数下产生跳变。实验组可以测试 1 折，但不能直接替换严格基线。

### 7.3 FDR 实验

移除 BTC 残差后，假设数仍约为：

```text
N * (N - 1) * maxLagBars
```

如果诊断显示候选主要归零在 FDR，可另做层级检验实验，但不能用未经校正的 Top-N 预筛选伪造显著性。

正式实现必须满足：

- 纯噪声合成数据验证错误发现率；
- 注入已知 Lead-Lag 的合成数据验证召回率；
- 训练、验证、测试严格分离；
- 策略版本记录检验方法。

## 8. 第五阶段：区分无配对与无交易

研究恢复任意配对后，仍可能有配对但无成交。动态回测需要持久化：

```text
selectedPairCount
signalEvaluatedCount
signalTriggeredCount
skippedNoShock
skippedResponseCompleted
skippedCostFloor
skippedPositionLimit
skippedSymbolExposure
skippedInsufficientMargin
openedPairCount
closedTradeCount
```

只有 `selectedPairCount > 0 && openedPairCount = 0` 时，才评估：

- `signalZ`；
- `costFloorMultiple`；
- 仓位和单标的敞口限制；
- Lag 对应的信号有效窗口。

不能再通过修改研究算法来掩盖信号层没有开仓的问题。

## 9. 测试计划

### 9.1 必须新增

1. 仅提供 SOL 和 ETH，不提供 BTC，也能发现注入的 `SOL -> ETH` Lead-Lag；
2. 提供 BTC 但 BTC bar 大量缺失，SOL/ETH 的 pair overlap 和结果完全不变；
3. 改变 BTC 收益序列，SOL/ETH 的输入轴、指标和候选结果完全不变；
4. SOL/ETH 只按双方共同时间戳对齐；
5. BTC 与其他标的一样可以成为 leader 或 follower；
6. 所有默认研究结果 `returnBasis = raw`；
7. Top 50 的理论有向配对数是 `50 * 49 = 2450`；
8. 每个配对最多扫描 `maxLagBars` 个 Lag；
9. 缺少两腿共同样本时明确报告 `insufficient_pair_overlap`；
10. 不读取决策时间之后的 bar；
11. 相同数据、参数、策略版本和随机种子得到相同结果；
12. Walk-Forward 集成测试包含至少一个不含 BTC 的市场池。

### 9.2 必须删除或改写

现有 `test/leadLagStats.test.ts` 中：

```text
BTC 参与时 raw 与 residual 口径明确分开
```

该测试固化了错误行为，应改写为：

```text
所有配对统一使用 raw return，非 BTC 配对不受 BTC 数据影响
```

同时检查使用固定 BTC/ETH fixture 的测试。测试数据可以继续包含 BTC，但不能让 BTC 成为研究引擎运行的必要条件。

## 10. 实施顺序

### P0：修正算法定义

- 重写 `buildPairAxes()` 为纯两两对齐；
- 移除默认路径的 BTC factor 和 residualize；
- 统一 `returnBasis = raw`；
- 更新策略文档；
- 改写相关单元测试。

### P1：增加诊断

- 记录理论配对数、已建轴数、overlap 排除数；
- 持久化统计筛选漏斗；
- 确保任何空配对日都有明确原因。

### P2：Walk-Forward 集成验证

- 使用不含 BTC 的 3～5 个标的合成数据；
- 注入已知方向和 Lag；
- 验证每日滚动能够持续恢复该配对；
- 验证数据截止时间无泄漏。

### P3：候选生命周期

- 实现 fresh/carried/expired；
- 默认 TTL 3 天；
- 与每日独立 Top-K 做样本外对照。

### P4：统计和交易参数实验

- 根据漏斗决定是否调整跨折、FDR 或置换方案；
- 根据 skip reasons 决定是否调整 signalZ 和成本地板；
- 每类改动单独做对照，不能混在一次修改中。

## 11. 验收标准

算法修正完成必须同时满足：

- 删除非 BTC 配对对 BTC 时间轴的依赖；
- 删除非 BTC 配对的强制 BTC 残差化；
- 没有 BTC 的市场池可以正常运行完整研究；
- 加入、删除或修改 BTC 数据不会改变其他两标的的研究结果；
- 所有配对使用统一 raw return；
- `N` 个标的可尝试构建 `N * (N - 1)` 个有向 pair axes；
- 每日空结果可以定位到两腿 overlap 或统计筛选阶段；
- 单元测试、滚动研究测试和 Walk-Forward 集成测试全部通过；
- 修改前后结果差异有独立对照报告。

## 12. 结论

当前首要问题不是 bar 总量，也不是先调低 FDR 或信号阈值，而是研究对象定义错了：非 BTC 配对被强制绑定到 BTC 时间轴并转换成 BTC 残差。

正确改造顺序是：

```text
移除 BTC 强依赖
  -> 恢复任意两标的 raw Lead-Lag
  -> 验证 pair axes 和每日候选
  -> 增加候选生命周期
  -> 最后再优化统计门槛和交易触发
```

在第一阶段完成之前，不应以降低筛选门槛来增加配对数。
