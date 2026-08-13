export interface MarketMetadata {
  symbol: string;
  /** Hyperliquid 原生 perp 或 HIP-3 外部 DEX。 */
  marketType?: 'native' | 'hip3';
  dex?: string | null;
  displaySymbol?: string;
  szDecimals: number;
  maxLeverage: number;
  marginTableId: number | null;
  isDelisted: boolean;
  /** 只能逐仓的市场无法参与组合保证金，双腿配对需要单独处理或排除 */
  onlyIsolated: boolean;
}

export interface AssetContext {
  symbol: string;
  markPx: number;
  midPx: number | null;
  oraclePx: number | null;
  prevDayPx: number | null;
  /** 当前小时资金费率（Hyperliquid 按小时结算） */
  funding: number | null;
  premium: number | null;
  openInterest: number | null;
  dayNtlVlm: number;
  dayBaseVlm: number | null;
  /** 名义 impact notional 对应的买一/卖一，用于估算可执行价差 */
  impactBidPx: number | null;
  impactAskPx: number | null;
}

export interface MarketRankingItem extends MarketMetadata, AssetContext {
  rank: number;
  /** (impactAsk - impactBid) / midPx，单位 bp；无法计算时为 null */
  spreadBps: number | null;
}

export interface CandleBar {
  symbol: string;
  timestamp: number;
  closeTimestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** K 线接口没有名义成交额，这一列是明确标注的估算值。 */
  estimatedNotionalVolume: number;
}

export interface FundingBar {
  symbol: string;
  timestamp: number;
  fundingRate: number;
}

export interface ResearchConfig {
  lookbackBars: number;
  maxLagBars: number;
  minOverlapBars: number;
  trainRatio: number;
  fdrQ: number;
  permutations: number;
  maxPairs: number;
  minLagEdge: number;
}

export interface PairResearchResult {
  pairId: string;
  leader: string;
  follower: string;
  lagBars: number;
  /** FFT 峰值抛物线插值得到的亚 bar 滞后；执行仍使用 lagBars 整数网格。 */
  lagEstimateBars?: number;
  relationSign: 1 | -1;
  synchronousCorrelation: number;
  laggedCorrelation: number;
  lagEdge: number;
  directionalAccuracy: number;
  shapeSimilarity: number;
  trainLagEdge: number;
  validationLagEdge: number;
  validationDirectionalAccuracy: number;
  pValue: number;
  fdrQValue: number;
  hypothesisCount: number;
  permutationCount: number;
  score: number;
  /**
   * 连续评分与统计检验分离：所有有足够共同样本的配对都可进入排行，
   * 本字段说明它是否也达到了严格的跨折统计确认门槛。
   */
  validationStatus?: 'validated' | 'provisional' | 'observed';
  statisticallyValidated?: boolean;
  /** 默认研究只使用两条腿各自的原始 log return。 */
  returnBasis: 'raw';
  startTimestamp: number;
  endTimestamp: number;
  // 滚动研究的稳定性特征（一次性扫描时缺省）
  foldsSelected?: number;
  foldsTotal?: number;
  observedFolds?: number;
  fdrPassedFolds?: number;
  permutationEvaluatedFolds?: number;
  permutationPassedFolds?: number;
  validationPassedFolds?: number;
  selectionRate?: number;
  lagStability?: number;
  signConsistency?: number;
  bestLagMedian?: number;
  bestLagIqr?: number;
  testLagEdge?: number;
  trendAdjustment?: number;
  foldPairs?: string[];
  foldStats?: Array<{
    foldIndex: number;
    pValue: number;
    fdrQValue: number;
    permutationP: number;
    hypothesisCount: number;
    fdrPassed?: boolean;
    permutationEvaluated?: boolean;
    permutationPassed?: boolean;
    validationPassed?: boolean;
    statisticallyValidated?: boolean;
  }>;
}


export interface ResearchSummary {
  universeCount: number;
  eligibleCount: number;
  pairCount: number;
  hypothesisCount: number;
  fdrPassedCount: number;
  /** 置换检验通过数；滚动研究为各 fold 之和。 */
  permutationPassedCount?: number;
  /** 经过跨 fold 稳定性过滤的最终候选数。 */
  stableCandidateCount?: number;
  /** 有足够共同样本并成功得到连续评分的无序组合数。 */
  rankedCandidateCount?: number;
  selectedPairCount?: number;
  /** 研究轴与统计筛选漏斗；每日研究结果都会填充。 */
  symbolCount?: number;
  /** 去重后的无序组合数：N * (N - 1) / 2。 */
  pairCombinationCount?: number;
  pairAxisBuiltCount?: number;
  pairAxisRejectedByOverlap?: number;
  pairAxisSampleMin?: number;
  pairAxisSampleMedian?: number;
  pairAxisSampleMax?: number;
  validationPassedCount?: number;
  pairAxisRejectedSamples?: Array<{
    leader: string;
    follower: string;
    leaderValidBars: number;
    followerValidBars: number;
    overlapBars: number;
    requiredOverlapBars: number;
    reason: 'insufficient_pair_overlap';
  }>;
  survivorBias: boolean;
}

export interface ResearchResult {
  config: ResearchConfig;
  generatedAt: string;
  summary: ResearchSummary;
  pairs: PairResearchResult[];
  strategyVersion?: string;
  featureEngineVersion?: string;
  datasetVersion?: string | null;
  dataCutoff?: number | null;
  trendConfigVersion?: string;
  seed?: number;
  /** UI-only task metadata; it does not affect research calculations. */
  cacheHit?: boolean;
}

export interface MarketRankingSnapshot {
  id: string;
  capturedAt: string;
  /** meta.universe 中的合约总数（含已下架） */
  universeCount: number;
  /** 当前快照中按成交额排序并展示的合约数，默认最多 50 个 */
  eligibleCount: number;
  rankings: MarketRankingItem[];
}

// ---------------------------------------------------------------------------
// 模拟交易
// ---------------------------------------------------------------------------

/** 配对方向：以 follower 腿的方向命名，与组合回测逐笔交易的 side 同口径。 */
export type PaperPositionSide = 'long_follower' | 'short_follower';

export type PaperExitReason =
  | 'take_profit'
  | 'stop_loss'
  | 'timeout'
  | 'liquidation'
  | 'manual';

export type PaperOrderIntent = 'open' | 'close';
export type PaperOrderStatus = 'filled' | 'skipped';

/** 候选配对未能开仓的原因，逐条落库供复盘 */
export type PaperSkipReason =
  | 'no_signal'
  | 'already_open'
  | 'max_positions'
  | 'symbol_exposure'
  | 'cost_floor'
  | 'trend_filter'
  | 'size_rounding'
  | 'insufficient_cash'
  | 'missing_price'
  | 'insufficient_history'
  | 'account_liquidated';

export interface PaperTradingConfig {
  feeRate: number;
  /** 单配对占权益比例，指两腿名义价值之和（STRATEGY.md 7.2） */
  positionPct: number;
  maxPositions: number;
  signalZ: number;
  /** 名义 / 保证金；默认 1 表示不加杠杆 */
  leverage: number;
  maintenanceMarginRatio: number;
  /** 单标的净名义敞口占权益上限 */
  maxSymbolExposurePct: number;
  /** 预期收益至少为往返成本的多少倍 */
  costFloorMultiple: number;
  trendFilter: TrendFilterMode;
  /** sigmaSpread * sqrt(maxHoldBars) 的止盈倍数，与组合回测一致 */
  takeProfitSigmaMult: number;
  /** sigmaSpread * sqrt(maxHoldBars) 的止损倍数，与组合回测一致 */
  stopLossSigmaMult: number;
  /** null 表示按 clamp(2 * lag, 4h, 24h) 自动推导 */
  maxHoldBars: number | null;
  /** 信号使用的历史 bar 数 */
  lookbackBars: number;
  /** 研究结果缓存时长，超时才重新扫描 Top 50 */
  researchTtlMs: number;
}

export interface PaperAccount {
  id: string;
  name: string;
  status: 'active' | 'liquidated';
  initialCapital: number;
  /** 已实现现金，不含未实现盈亏，也不含被保证金占用的部分 */
  cash: number;
  realizedPnl: number;
  feesPaid: number;
  fundingPaid: number;
  slippagePaid: number;
  config: PaperTradingConfig;
  createdAt: string;
  updatedAt: string;
  liquidatedAt: string | null;
}

export interface PaperLeg {
  symbol: string;
  direction: 1 | -1;
  /** 基础资产数量，已按 szDecimals 取整 */
  size: number;
  price: number;
  notional: number;
}

export interface PaperPosition {
  id: string;
  accountId: string;
  pairKey: string;
  leaderLeg: PaperLeg;
  followerLeg: PaperLeg;
  lagBars: number;
  side: PaperPositionSide;
  /** 两腿名义价值之和 */
  notional: number;
  margin: number;
  entryFee: number;
  entrySlippage: number;
  fundingAccrued: number;
  /** 已结算 funding 的最后一个小时（UTC 毫秒），避免重复计提 */
  fundingSettledThrough: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldBars: number;
  entryBarTimestamp: number;
  openedAt: string;
}

/** 叠加实时行情后的持仓视图 */
export interface PaperPositionView extends PaperPosition {
  leaderPrice: number | null;
  followerPrice: number | null;
  unrealizedPnl: number | null;
  returnPct: number | null;
  heldBars: number;
}

export interface PaperOrder {
  id: string;
  accountId: string;
  barTimestamp: number;
  pairKey: string;
  leader: string;
  follower: string;
  intent: PaperOrderIntent;
  side: PaperPositionSide;
  status: PaperOrderStatus;
  skipReason: PaperSkipReason | null;
  signalZ: number | null;
  requestedNotional: number;
  createdAt: string;
}

export interface PaperTrade {
  id: string;
  accountId: string;
  orderId: string;
  positionId: string;
  pairKey: string;
  barTimestamp: number;
  action: PaperOrderIntent;
  side: PaperPositionSide;
  exitReason: PaperExitReason | null;
  leaderLeg: PaperLeg;
  followerLeg: PaperLeg;
  notional: number;
  fees: number;
  slippage: number;
  funding: number;
  /** 开仓成交的 pnl 恒为 0，平仓时才结算 */
  pnl: number;
  returnPct: number;
  createdAt: string;
}

export interface PaperEquityPoint {
  barTimestamp: number;
  equity: number;
  cash: number;
  unrealizedPnl: number;
  marginUsed: number;
  grossNotional: number;
  openPositions: number;
}

export interface PaperMetrics {
  equity: number;
  cash: number;
  unrealizedPnl: number;
  realizedPnl: number;
  totalReturnPct: number;
  marginUsed: number;
  /** equity / marginUsed；没有占用保证金时为 null */
  marginLevel: number | null;
  grossNotional: number;
  openPositions: number;
  feesPaid: number;
  fundingPaid: number;
  slippagePaid: number;
  closedTradeCount: number;
  winRate: number | null;
}

export interface PaperAccountSnapshot {
  account: PaperAccount | null;
  positions: PaperPositionView[];
  equity: PaperEquityPoint[];
  trades: PaperTrade[];
  orders: PaperOrder[];
  metrics: PaperMetrics | null;
  /** 用于计算未实现盈亏的行情快照时间，判断数据新鲜度 */
  marketCapturedAt: string | null;
  schedulerEnabled: boolean;
}

export interface PaperSkippedCandidate {
  pairKey: string;
  leader: string;
  follower: string;
  reason: PaperSkipReason;
  signalZ: number | null;
}

export interface PaperEvaluationResult {
  /** duplicate 表示该 bar 已经评估过，本次没有产生任何订单 */
  status: 'evaluated' | 'duplicate' | 'no_account';
  barTimestamp: number;
  opened: PaperTrade[];
  closed: PaperTrade[];
  skipped: PaperSkippedCandidate[];
  liquidated: boolean;
  /** 本次结算的 funding 合计（正数表示收入） */
  fundingSettled: number;
  /** 本次持仓期间两条腿 funding 观测缺失比例；无待结算小时为 null。 */
  fundingMissingRate: number | null;
  equity: PaperEquityPoint | null;
  marketCapturedAt: string | null;
  researchGeneratedAt: string | null;
  detail?: string;
}

export interface HealthPayload {
  status: 'ok';
  service: 'hyperarbitrary';
  version: string;
  schemaVersion: number;
  databasePath: string;
  latestSnapshotAt: string | null;
  paperAccountId: string | null;
  paperSchedulerEnabled: boolean;
}

// ---------------------------------------------------------------------------
// 数据覆盖与 dataset version
// ---------------------------------------------------------------------------

export interface DataGap {
  start: number;
  end: number;
  /** 缺失的小时数 */
  missingBars: number;
}

export interface SymbolCoverage {
  symbol: string;
  expectedBars: number;
  presentBars: number;
  coverageRatio: number;
  gapCount: number;
  gaps: DataGap[];
  latestTimestamp: number | null;
  earliestTimestamp: number | null;
}

export interface DataCoverage {
  algorithm: string;
  generatedAt: string;
  /** 数据截止时间：最新已收盘 bar 的时间 */
  dataCutoff: number | null;
  requestedStart: number;
  requestedEnd: number;
  symbols: SymbolCoverage[];
  overallCoverageRatio: number;
  complete: boolean;
  /** 覆盖完整时按排序后的内容计算，重复数据不变化 */
  datasetVersion: string | null;
}

// ---------------------------------------------------------------------------
// 趋势模块（5m 多尺度，七类状态软隶属度）
// ---------------------------------------------------------------------------

export type TrendRegime =
  | 'mainline_up'
  | 'first_pullback'
  | 'high_stall'
  | 'box_range'
  | 'low_volume_noise'
  | 'grinding_down'
  | 'panic_crash'
  | 'unknown';

export type TrendFilterMode = 'off' | 'avoid_chaos' | 'trend_aligned' | 'strict';

export interface TrendFeatures {
  ret24h: number;
  ret72h: number;
  vol24h: number;
  vol72h: number;
  slope7d: number;
  slope14d: number;
  r2_7d: number;
  r2_14d: number;
  slope30d: number;
  drawdown30d: number;
  rangePosition: number;
  volumeRatio72h: number;
  volRatio72h: number;
  midCrossings: number;
  pullbackSegments: number;
  timeSinceHigh30d: number;
  maxDrawdown24h: number;
  maxDrawdown72h: number;
  fundingExtreme: number;
}

export interface TrendProfile {
  symbol: string;
  timestamp: number;
  regime: TrendRegime;
  /** 0..1 主状态隶属度 */
  membership: number;
  /** 0..1 主/次隶属度差距带来的置信度 */
  confidence: number;
  /** -1..1 方向性趋势分：清晰顺势收敛到 ±1，无序接近 0 */
  score: number;
  direction: 'up' | 'down' | 'flat' | 'unknown';
  configVersion: string;
}

export interface TrendAdjustment {
  /** -1..1 可解释加减分 */
  adjustment: number;
  followerScore: number;
  leaderScore: number;
  /** follower 趋势方向是否与交易方向一致 */
  aligned: boolean;
}

// ---------------------------------------------------------------------------
// 滚动研究（多折样本外验证）
// ---------------------------------------------------------------------------

export interface RollingFold {
  foldIndex: number;
  trainStart: number;
  trainEnd: number;
  validationStart: number;
  validationEnd: number;
  testStart: number;
  testEnd: number;
  hypothesisCount: number;
  fdrPassedCount: number;
  permutationPassedCount: number;
  validationPassedCount: number;
  candidates: number;
  /** 本 fold 得到连续评分的无序组合数，不受显著性硬过滤影响。 */
  rankedCandidates?: number;
  /** 有效收益观测数，分别对应训练、验证和测试窗。 */
  trainValidSamples: number;
  validationValidSamples: number;
  testValidSamples: number;
  seed: number;
}

export interface RollingResearchResult extends ResearchResult {
  rolling: true;
  seed: number;
  strategyVersion: string;
  dataCutoff: number;
  datasetVersion: string | null;
  folds: RollingFold[];
}

// ---------------------------------------------------------------------------
// 组合回测（多配对共享资金）
// ---------------------------------------------------------------------------

export type ExitReason =
  | 'take_profit'
  | 'stop_loss'
  | 'timeout'
  | 'end_of_data';

export interface PortfolioTrade {
  pairId: string;
  /** 下一根 5m bar 的开盘边界。 */
  entryTimestamp: number;
  entryIndex: number;
  /** 触发退出的 5m bar 收盘边界。 */
  exitTimestamp: number;
  exitIndex: number;
  leader: string;
  follower: string;
  side: 'long_follower' | 'short_follower';
  exitReason: ExitReason;
  /** 开仓时预算的名义价值（两腿合计） */
  entryNotional: number;
  leaderNotional: number;
  followerNotional: number;
  pnl: number;
  fees: number;
  funding: number;
  slippage: number;
  returnPct: number;
  /** 按真实 5m 时间差计算；行情缺口不会压缩该数值。 */
  heldBars: number;
  lagBars: number;
  /** 动态每日排行回测的审计归因；静态回测为空。 */
  selectionId?: string;
  selectionDecisionTime?: number;
  selectionRank?: number;
  researchRunId?: string | null;
}

export interface PortfolioMetrics {
  initialCapital: number;
  finalCapital: number;
  totalReturnPct: number;
  annualizedReturnPct: number;
  annualizedVolPct: number;
  sharpe: number | null;
  sortino: number | null;
  calmar: number | null;
  maxDrawdownPct: number;
  maxDrawdownDurationBars: number;
  recoveryBars: number;
  winRate: number | null;
  profitFactor: number | null;
  avgHoldBars: number | null;
  tradeCount: number;
  totalFees: number;
  totalFunding: number;
  totalSlippage: number;
  /** 总成本 / 总毛利；毛利≤0 时为 null */
  costShareOfGrossPnl: number | null;
  equityPeak: number;
}

export interface PortfolioEquityPoint {
  timestamp: number;
  equity: number;
  /** 自由现金；已扣除已成交及排队订单占用的保证金。 */
  cash: number;
  /** 仅持仓的未实现盈亏（含已结算 funding），不包含保证金。 */
  unrealizedPnl: number;
  grossNotional: number;
  openPositions: number;
}

export interface PortfolioBacktestConfig {
  initialCapital: number;
  feeRate: number;
  leverage: number;
  maxPositions: number;
  positionPct: number;
  maxSymbolExposurePct: number;
  grossNotionalPct: number;
  signalZ: number;
  maxHoldBars: number | null;
  takeProfitSigmaMult: number;
  stopLossSigmaMult: number;
  minLagEdge: number;
  costFloorMultiple: number;
  features: Array<Record<string, number>>;
  trendFilter: TrendFilterMode;
  /** 额外滑点压力（bp），寻优不选择此项 */
  slippageBps: number;
  seed: number;
}

export interface PairContribution {
  pairId: string;
  tradeCount: number;
  pnl: number;
  fees: number;
  funding: number;
  returnPct: number;
}

export interface TrendContribution {
  regime: TrendRegime;
  tradeCount: number;
  pnl: number;
  returnPct: number;
}

export interface PortfolioBacktestResult {
  config: PortfolioBacktestConfig;
  metrics: PortfolioMetrics;
  equity: PortfolioEquityPoint[];
  trades: PortfolioTrade[];
  foldResults: Array<{
    foldIndex: number;
    windowStart: number;
    windowEnd: number;
    metrics: PortfolioMetrics;
    tradeCount: number;
    totalReturnPct: number;
  }>;
  skipReasons: Record<string, number>;
  exitReasons: Record<string, number>;
  pairContributions: PairContribution[];
  trendContributions: TrendContribution[];
  warnings: string[];
  /** 持仓期间两条腿 funding 观测缺失比例；无持仓观测时为 null。 */
  fundingMissingRate: number | null;
  datasetVersion: string | null;
  dataCutoff: number | null;
  strategyVersion?: string;
  featureEngineVersion?: string;
  trendConfigVersion?: string;
  /** UI-only task metadata; it does not affect backtest calculations. */
  cacheHit?: boolean;
}

// ---------------------------------------------------------------------------
// 历史每日动态配对选择回测
// ---------------------------------------------------------------------------

export type MarketUniverseMode =
  | 'official_asset_ctx_archive'
  | 'recorded_snapshot'
  | 'daily_candle_notional'
  | 'current_top50';
export type MarketUniverseFallbackPolicy = 'strict' | 'best_available';
export type MarketUniverseStatus = 'ready' | 'degraded' | 'unavailable' | 'invalid';
export type DailySelectionStatus = 'ready' | 'empty' | 'unavailable' | 'failed';
export type WalkForwardStatus = 'queued' | 'running' | 'completed' | 'partial_failed' | 'failed' | 'cancelled';
export type WalkForwardStage =
  | 'planning'
  | 'data_readiness'
  | 'universe_build'
  | 'daily_research'
  | 'selection_schedule'
  | 'portfolio_backtest'
  | 'reporting'
  | 'completed';

export interface HistoricalPairSelection {
  selectionId: string;
  pairKey: string;
  pairId: string;
  decisionTime: number;
  effectiveFrom: number;
  effectiveUntil: number;
  rank: number;
  pair: PairResearchResult;
  researchRunId: string | null;
  marketUniverseId: string;
}

export interface DailyPairSelectionSnapshot {
  decisionTime: number;
  effectiveFrom: number;
  effectiveUntil: number;
  marketUniverseId: string;
  researchRunId: string | null;
  status: DailySelectionStatus;
  pairs: HistoricalPairSelection[];
  warnings: string[];
  requestedSymbolCount?: number;
  readySymbolCount?: number;
  excludedSymbolCount?: number;
  dataCutoff?: number | null;
  datasetVersion?: string | null;
}

export interface DailyMarketUniverseSnapshot {
  id: string;
  runId: string;
  decisionTime: number;
  effectiveFrom: number;
  /** 请求的来源与最终实际来源分开保存，避免降级后丢失数据口径。 */
  requestedSource: MarketUniverseMode;
  actualSource: MarketUniverseMode | null;
  source: MarketUniverseMode;
  symbols: string[];
  estimatedNotionalBySymbol: Record<string, number>;
  capturedAt: number | null;
  ageMs: number | null;
  coverageRatio: number;
  hash: string;
  status: MarketUniverseStatus;
  fallbackReason: string | null;
  estimated: boolean;
  warnings: string[];
  warning?: string;
}

/** 每个决策日的可复现市场池审计记录。 */
export interface HistoricalMarketUniverseAudit {
  decisionTime: number;
  requestedSource: MarketUniverseMode;
  actualSource: MarketUniverseMode | null;
  status: MarketUniverseStatus;
  sourceTimestamp: number | null;
  sourceAgeMs: number | null;
  fallbackReason: string | null;
  candidateSymbolCount: number;
  rankedSymbolCount: number;
  coverageRatio: number;
  top50Hash: string | null;
  warnings: string[];
}

export interface WalkForwardBacktestRequest {
  startTime: number;
  endTime: number;
  decisionTimeUtcHour: 0;
  rebalanceEveryDays: 1;
  topPairsPerDay: number;
  marketUniverseMode: MarketUniverseMode;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  maxArchiveAgeMs?: number;
  maxSnapshotAgeMs?: number;
  researchConfig?: Partial<ResearchConfig>;
  rollingOptions?: {
    folds?: number;
    validationRatio?: number;
    rollStepBars?: number;
    minFoldsRatio?: number;
    trend?: boolean;
    seed?: number;
    /** Internal persisted-run namespace; set by the current manager. */
    strategyVersion?: string;
  };
  backtestConfig?: Partial<PortfolioBacktestConfig>;
  backfill?: boolean;
  /** Internal persisted-run namespace; set by the current manager. */
  engineVersion?: string;
}

export interface WalkForwardDailySelectionStats {
  requestedDays: number;
  readyDays: number;
  emptyDays: number;
  unavailableDays: number;
  failedDays: number;
  uniquePairs: number;
  turnover: number;
}

export interface WalkForwardBacktestResult extends PortfolioBacktestResult {
  selections: DailyPairSelectionSnapshot[];
  universes: DailyMarketUniverseSnapshot[];
  dailySelectionStats: WalkForwardDailySelectionStats;
  survivorBias: boolean;
  marketUniverseMode: MarketUniverseMode;
  skipReasons: Record<string, number>;
  researchStrategyVersion: string;
  backtestStrategyVersion: string;
  featureEngineVersion: string;
  trendConfigVersion: string;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  /** 研究候选与交易触发漏斗，便于区分无配对和无成交。 */
  selectedPairCount?: number;
  signalEvaluatedCount?: number;
  signalTriggeredCount?: number;
  skippedNoShock?: number;
  skippedResponseCompleted?: number;
  skippedCostFloor?: number;
  skippedPositionLimit?: number;
  skippedSymbolExposure?: number;
  skippedInsufficientMargin?: number;
  openedPairCount?: number;
  closedTradeCount?: number;
}

export interface WalkForwardRunView {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: WalkForwardStatus;
  stage: WalkForwardStage;
  progress: number;
  request: WalkForwardBacktestRequest;
  /** 回补/复检阶段的实时行情门槛结果。 */
  readiness: CandleReadiness | null;
  /** 未达到 requiredBars 或新鲜度门槛、明确不会进入研究的市场。 */
  excludedSymbols: PipelineExcludedSymbol[];
  result: WalkForwardBacktestResult | null;
  error: string | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// 一键研究 + 回测 pipeline
// ---------------------------------------------------------------------------

export type PipelineStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'completed_empty'
  | 'partial_failed'
  | 'failed'
  | 'cancelled';

export type PipelineStage =
  | 'snapshot'
  | 'readiness'
  | 'backfill'
  | 'verify'
  | 'research'
  | 'pair_backtests'
  | 'portfolio_backtest'
  | 'ranking'
  | 'completed';

export type PipelineExcludedReason =
  | 'insufficient_bars'
  | 'stale'
  | 'backfill_failed';

export interface CandleReadinessSymbol {
  symbol: string;
  barCount: number;
  latestTimestamp: number | null;
  enoughBars: boolean;
  fresh: boolean;
  missingBars: number;
  staleByMs: number | null;
}

export interface CandleReadiness {
  ready: boolean;
  requiredBars: number;
  freshnessMs: number;
  endTime: number;
  symbols: CandleReadinessSymbol[];
}

export interface PipelineExcludedSymbol {
  symbol: string;
  reason: PipelineExcludedReason;
  barCount: number;
  missingBars: number;
  latestTimestamp: number | null;
  staleByMs: number | null;
}

export type PipelinePairBacktestStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface PipelinePairBacktest {
  pairId: string;
  runId: string | null;
  status: PipelinePairBacktestStatus;
  error: string | null;
  result?: PortfolioBacktestResult | null;
}

export interface PipelineRankingRow {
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

export interface PipelineResult {
  research: RollingResearchResult;
  ranking: PipelineRankingRow[];
  portfolioBacktest: PortfolioBacktestResult | null;
  warnings: string[];
}

export interface PipelineRunRequest {
  snapshotId?: string;
  symbols?: string[];
  days?: number;
  endTime?: number;
  researchConfig?: Partial<ResearchConfig>;
  rollingOptions?: {
    folds?: number;
    validationRatio?: number;
    rollStepBars?: number;
    minFoldsRatio?: number;
    trend?: boolean;
    seed?: number;
    /** Internal persisted-run namespace; set by the current manager. */
    strategyVersion?: string;
  };
  backtestConfig?: Partial<PortfolioBacktestConfig>;
  runPortfolioBacktest?: boolean;
}

export interface PipelineRunView {
  id: string;
  status: PipelineStatus;
  stage: PipelineStage;
  progress: number;
  snapshotId: string;
  symbols: string[];
  endTime: number;
  requiredBars: number;
  readiness: CandleReadiness | null;
  excludedSymbols: PipelineExcludedSymbol[];
  researchRunId: string | null;
  pairBacktests: PipelinePairBacktest[];
  portfolioBacktestRunId: string | null;
  result: PipelineResult | null;
  error: string | null;
  /** 用于服务重启后恢复；不是统计结果的一部分。 */
  request?: PipelineRunRequest;
  backfillRunId?: string | null;
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// 参数寻优
// ---------------------------------------------------------------------------

export interface OptimizationAxis {
  key: keyof PortfolioBacktestConfig;
  min: number;
  max: number;
  /** 网格/邻域步长 */
  step: number;
  integer?: boolean;
  log?: boolean;
}

export interface OptimizationConfig {
  strategyVersion: string;
  datasetVersion: string | null;
  dataCutoff: number | null;
  trendConfigVersion?: string;
  seed: number;
  targetMaxTrials: number;
  coarseGridSize: number;
  coordinateMaxIter: number;
  multiStartSeeds: number;
  sensitivityNeighborSteps: number;
  folds: number;
  fixed: PortfolioBacktestConfig;
  axes: OptimizationAxis[];
}

export interface TrialMetric {
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number | null;
}

export type OptimizationStage = 'coarse' | 'coordinate' | 'multi_start' | 'final';

export interface OptimizationTrial {
  index: number;
  params: Record<string, number>;
  stage: OptimizationStage;
  inSample: TrialMetric;
  validation: TrialMetric;
  durationMs: number;
  cacheHit: boolean;
  error?: string;
}

export interface SensitivityAxis {
  key: string;
  values: number[];
  metrics: Array<{ value: number; objective: number; tradeCount: number; totalReturnPct: number }>;
  bestIndex: number;
  isSensitive: boolean;
  isPlateau: boolean;
  recommendedMin: number;
  recommendedMax: number;
}

export interface OptimizationSensitivity {
  axes: SensitivityAxis[];
}

export interface OptimizationResult {
  config: OptimizationConfig;
  best: PortfolioBacktestConfig;
  bestInSample: TrialMetric;
  bestValidation: TrialMetric;
  /** 独立测试窗结果；参数选择完全不读取此字段。 */
  test: TrialMetric;
  trials: OptimizationTrial[];
  sensitivity: OptimizationSensitivity;
  warnings: string[];
  completedAt: string;
  datasetVersion: string | null;
  dataCutoff: number | null;
  trendConfigVersion?: string;
}

// ---------------------------------------------------------------------------
// 数据回补结果
// ---------------------------------------------------------------------------

export interface BackfillSymbolResult {
  symbol: string;
  candles: number;
  dailyCandles: number;
  funding: number;
  error?: string;
}

export interface BackfillSummary {
  requested: number;
  completed: number;
  failed: number;
  candlesSaved: number;
  dailyCandlesSaved: number;
  fundingSaved: number;
  days: number;
  startTime: number;
  endTime: number;
  results: BackfillSymbolResult[];
}

// ---------------------------------------------------------------------------
// 异步数据回补任务
// ---------------------------------------------------------------------------

export type BackfillRunStatus = 'running' | 'completed' | 'failed' | 'partial_failed' | 'cancelled';

export interface BackfillRun {
  id: string;
  createdAt: number;
  status: BackfillRunStatus;
  progress: number;
  days: number;
  startTime: number;
  endTime: number;
  symbols: string[];
  result: BackfillSummary | null;
  error: string | null;
  completedAt: number | null;
}

// ---------------------------------------------------------------------------
// 研究与回测参数联合优化
// ---------------------------------------------------------------------------

export type ResearchConfigKey = keyof ResearchConfig;

export interface ResearchOptimizationAxis {
  key: ResearchConfigKey;
  min: number;
  max: number;
  step: number;
  integer?: boolean;
  /** 离散允许值；设置后忽略 min/max/step。 */
  candidates?: number[];
}

export type TradeOptimizationAxis = OptimizationAxis;

export type JointOptimizationMode = 'trade_only' | 'joint';

export type JointOptimizationStage =
  | 'queued'
  | 'validating'
  | 'preparing_data'
  | 'sampling_research'
  | 'screening_research'
  | 'optimizing_trades'
  | 'stress_testing'
  | 'sensitivity'
  | 'final_holdout'
  | 'persisting'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type JointBudgetPreset = 'quick' | 'standard' | 'deep';

export interface JointOptimizationBudget {
  preset: JointBudgetPreset;
  maxResearchCandidates?: number;
  shortlistedCandidates?: number;
  tradeTrialsPerCandidate?: number;
}

export interface JointOptimizationValidation {
  innerFolds: number;
  finalTestRatio: number;
  minValidFolds: number;
  rollStepBars?: number;
}

export interface JointOptimizationRequest {
  mode: JointOptimizationMode;
  startTime: number;
  endTime: number;
  marketUniverseMode: MarketUniverseMode;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  baseResearchConfig?: Partial<ResearchConfig>;
  baseBacktestConfig?: Partial<PortfolioBacktestConfig>;
  researchAxes?: ResearchOptimizationAxis[];
  tradeAxes?: OptimizationAxis[];
  validation?: Partial<JointOptimizationValidation>;
  costScenariosBps?: number[];
  budget?: JointOptimizationBudget;
  seed?: number;
  backfill?: boolean;
  /** trade_only 模式使用固定配对。 */
  pairs?: PairResearchResult[];
  /** joint 模式的市场池符号。 */
  symbols?: string[];
}

export interface JointOptimizationBudgetEstimate {
  preset: JointBudgetPreset;
  maxResearchCandidates: number;
  shortlistedCandidates: number;
  tradeTrialsPerCandidate: number;
  innerFolds: number;
  costScenarios: number;
  estimatedBacktests: number;
  allowed: boolean;
  reason?: string;
}

export interface CostScenarioMetric {
  slippageBps: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  costShareOfGrossPnl: number | null;
}

export interface JointFoldMetric {
  foldIndex: number;
  researchCutoff: number;
  validationStart: number;
  validationEnd: number;
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
}

export interface JointOptimizationTrial {
  index: number;
  researchCandidateIndex: number;
  params: Record<string, number>;
  validation: TrialMetric;
  foldMetrics: JointFoldMetric[];
  durationMs: number;
  cacheHit: boolean;
}

export type ResearchCandidateStatus = 'screened_out' | 'optimized' | 'failed' | 'invalid';

export interface ResearchCandidateResult {
  index: number;
  researchConfig: ResearchConfig;
  status: ResearchCandidateStatus;
  eliminationReason?: string;
  cheapScore: number | null;
  robustScore: number | null;
  selectedPairCount: number;
  pairStability: number | null;
  foldCount: number;
  durationMs: number;
  cacheHit?: boolean;
}

export type JointRecommendationStatus =
  | 'recommended'
  | 'watch'
  | 'not_recommended'
  | 'insufficient_data'
  | 'failed';

export interface JointOptimizationResult {
  mode: JointOptimizationMode;
  bestResearchConfig: ResearchConfig | null;
  bestBacktestConfig: PortfolioBacktestConfig | null;
  bestResearchCandidateIndex: number | null;
  bestValidation: TrialMetric | null;
  /** 独立最终测试窗结果；不参与任何选择或敏感度。 */
  test: TrialMetric | null;
  folds: JointFoldMetric[];
  costScenarios: CostScenarioMetric[];
  researchCandidates: ResearchCandidateResult[];
  trials: JointOptimizationTrial[];
  sensitivity: OptimizationSensitivity;
  warnings: string[];
  eliminatedReasons: string[];
  recommendationStatus: JointRecommendationStatus;
  datasetVersion: string | null;
  dataCutoff: number | null;
  researchStrategyVersion: string;
  portfolioStrategyVersion: string;
  trendConfigVersion: string;
  seed: number;
  completedAt: string;
}

// ---------------------------------------------------------------------------
// 休市偏离（Hyperliquid 股票代币 vs 美股收盘价）
// ---------------------------------------------------------------------------

/** 仅用于标记快捷预设；`custom` 时以可编辑的起止时间为准。 */
export type OffHoursWindowMode = 'full' | 'core_night' | 'custom';
export type OffHoursReferenceMode = 'stock_close' | 'hl_session_close';

/** 正股日 K；`tradeDate` 是美东交易日，不做 UTC 对齐。 */
export interface StockDailyBar {
  ticker: string;
  tradeDate: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

export interface OffHoursConfig {
  /** 当前起止时间对应的快捷预设；实际窗口由下方两个 ET 时间参数决定。 */
  windowMode: OffHoursWindowMode;
  /** 参照价所属交易日的窗口起点，美东时间 HH:mm。 */
  windowStartEt: string;
  /** 下一交易日的窗口终点，美东时间 HH:mm。 */
  windowEndEt: string;
  referenceMode: OffHoursReferenceMode;
  /** 触发核心仓的偏离幅度（小数，0.05 = 5%） */
  entryDeviation: number;
  /** 回到参照价附近即全平的阈值 */
  exitDeviation: number;
  /** 每次价格移动多少触发一次对冲 */
  hedgeStep: number;
  /** 单次对冲规模，占核心仓比例 */
  hedgeFraction: number;
  /** 对冲仓最多覆盖核心仓多少 */
  maxHedgeRatio: number;
  maxCoreNotional: number;
  /** 单标的总名义敞口上限（核心 + 对冲） */
  maxNotional: number;
  /** 截面评分后最多同时持有的标的数。 */
  maxPositions: number;
  /** 全组合预留毛名义敞口上限，占初始资金比例。 */
  grossNotionalPct: number;
  /** 核心仓方向收益止盈阈值。 */
  takeProfit: number;
  /** 核心仓方向收益止损阈值。 */
  stopLoss: number;
  /** 最长持有周期，5m bar 数。 */
  maxHoldBars: number;
  minExpectedEdge: number;
  maxFunding: number;
  minBarNotional: number;
  feeRate: number;
  slippageBps: number;
  initialCapital: number;
}

export type OffHoursSessionStatus =
  | 'ok'
  | 'no_reference'
  | 'no_bars'
  | 'insufficient_bars'
  | 'reference_mismatch';

/** 一个休市段（前一交易日收盘 → 次一交易日开盘）的偏离路径统计。 */
export interface OffHoursSessionStat {
  symbol: string;
  ticker: string;
  /** 参照价所属交易日 */
  sessionDate: string;
  /** 休市段结束后开盘的交易日 */
  nextTradeDate: string;
  windowStart: number;
  windowEnd: number;
  status: OffHoursSessionStatus;
  referencePrice: number | null;
  stockClose: number | null;
  nextOpen: number | null;
  nextClose: number | null;
  /** HL 在正股收盘时刻的价格，用于参照价一致性护栏 */
  hlSessionClosePrice: number | null;
  referenceMismatchPct: number | null;
  barCount: number;
  expectedBars: number;
  coverage: number;
  maxDeviationPct: number | null;
  minDeviationPct: number | null;
  maxAbsDeviationPct: number | null;
  maxAbsDeviationAt: number | null;
  /** 配置窗口最后一根 bar 的偏离 */
  terminalDeviationPct: number | null;
  /** 偏离增量的标准差（每 5m，百分点） */
  deviationVolPct: number | null;
  annualizedVolPct: number | null;
  triggered: boolean;
  firstTriggerAt: number | null;
  firstTriggerDeviationPct: number | null;
  /** 触发后是否在窗口结束前回到 exitDeviation 之内 */
  reverted: boolean;
  revertedAfterMs: number | null;
  /** 触发方向上的最大不利延伸（百分点） */
  maxAdverseExcursionPct: number | null;
  nextOpenGapPct: number | null;
  /** terminalDeviation − nextOpenGap：绝对值越大，说明休市偏离越是错价而非提前定价 */
  unrealizedGapPct: number | null;
}

export type OffHoursFillAction =
  | 'open_core'
  | 'add_hedge'
  | 'reduce_hedge'
  | 'close_core'
  | 'close_hedge';

export type OffHoursExitReason = 'take_profit' | 'stop_loss' | 'max_hold' | 'reverted' | 'session_end';

export interface OffHoursFill {
  timestamp: number;
  action: OffHoursFillAction;
  /** +1 买入，-1 卖出 */
  direction: 1 | -1;
  size: number;
  price: number;
  notional: number;
  fee: number;
  slippage: number;
  deviationPct: number;
}

export interface OffHoursTrade {
  symbol: string;
  ticker: string;
  sessionDate: string;
  /** 核心仓方向 */
  side: 'long' | 'short';
  entryTimestamp: number;
  exitTimestamp: number;
  entryDeviationPct: number;
  /** 入场截面分：扣除退出阈值和预估往返成本后的绝对偏离边际。 */
  entryScorePct: number;
  /** 入场时在全部可交易候选中的截面排名（1 为最高）。 */
  entryRank: number;
  exitDeviationPct: number;
  exitReason: OffHoursExitReason;
  coreSize: number;
  corePrice: number;
  maxHedgeSize: number;
  hedgeCount: number;
  grossPnl: number;
  fees: number;
  slippage: number;
  funding: number;
  pnl: number;
  /** 相对核心仓名义的收益率（%） */
  returnPct: number;
  holdBars: number;
  fills: OffHoursFill[];
}

export interface OffHoursStrategyMetrics {
  tradeCount: number;
  winCount: number;
  winRate: number | null;
  grossPnl: number;
  fees: number;
  slippage: number;
  funding: number;
  totalPnl: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  /** 逐段收益的 Sharpe，按交易日年化 */
  sharpe: number | null;
  avgHoldBars: number | null;
  takeProfitExitCount: number;
  stopLossExitCount: number;
  maxHoldExitCount: number;
  revertExitCount: number;
  sessionEndExitCount: number;
}

export interface OffHoursPortfolioDiagnostics {
  /** 所有休市段内出现过的最大同时持仓数。 */
  maxConcurrentPositions: number;
  /** 为开放仓位及其潜在对冲预留的毛名义敞口峰值。 */
  maxReservedGrossNotional: number;
  /** 配置对应的账户级毛名义敞口上限。 */
  grossNotionalLimit: number;
}

export interface OffHoursEquityPoint {
  timestamp: number;
  sessionDate: string;
  equity: number;
  /** 同一套信号但完全不对冲的影子组合 */
  noHedgeEquity: number;
}

export interface OffHoursSymbolSummary {
  symbol: string;
  ticker: string;
  sessionCount: number;
  usableSessionCount: number;
  excludedSessions: Array<{ status: OffHoursSessionStatus; count: number }>;
  meanMaxAbsDeviationPct: number | null;
  medianMaxAbsDeviationPct: number | null;
  p90MaxAbsDeviationPct: number | null;
  meanAnnualizedVolPct: number | null;
  triggeredSessionCount: number;
  triggerRate: number | null;
  revertRate: number | null;
  meanAbsNextOpenGapPct: number | null;
  /** corr(terminalDeviation, nextOpenGap)；接近 1 表示休市偏离是提前定价而非错价 */
  gapCorrelation: number | null;
  strategy: OffHoursStrategyMetrics;
  noHedgeStrategy: OffHoursStrategyMetrics;
}

export interface OffHoursResult {
  config: OffHoursConfig;
  symbols: OffHoursSymbolSummary[];
  sessions: OffHoursSessionStat[];
  trades: OffHoursTrade[];
  equity: OffHoursEquityPoint[];
  portfolio: OffHoursStrategyMetrics;
  noHedgePortfolio: OffHoursStrategyMetrics;
  portfolioDiagnostics: OffHoursPortfolioDiagnostics;
  windowStart: number;
  windowEnd: number;
  tradingDates: string[];
  warnings: string[];
  strategyVersion: string;
  datasetVersion: string | null;
  completedAt: string;
}

export interface OffHoursRunRequest {
  symbols?: string[];
  days?: number;
  config?: Partial<OffHoursConfig>;
  /** 任务内自动回补缺失的 HL 5m bar 与正股日 K；默认 true */
  backfill?: boolean;
}

export type OffHoursRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type OffHoursStage = 'queued' | 'stock_backfill' | 'candle_backfill' | 'analysis' | 'completed';

export interface OffHoursRunView {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: OffHoursRunStatus;
  stage: OffHoursStage;
  progress: number;
  request: OffHoursRunRequest;
  result: OffHoursResult | null;
  warnings: string[];
  error: string | null;
}

/** 标的清单与本地数据就绪度，供前端在发起任务前提示。 */
export interface OffHoursSymbolInfo {
  symbol: string;
  ticker: string;
  quoteCode: string;
  barCount: number;
  latestBarTimestamp: number | null;
  stockDayCount: number;
  latestTradeDate: string | null;
}

// ---------------------------------------------------------------------------
// 休市偏离参数优化
// ---------------------------------------------------------------------------

export type OffHoursOptimizationBudget = 'quick' | 'standard' | 'deep';
export type OffHoursOptimizationStage =
  | 'queued'
  | 'stock_backfill'
  | 'candle_backfill'
  | 'preparing'
  | 'optimizing'
  | 'stress_testing'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type OffHoursOptimizationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface OffHoursOptimizationAxis {
  key: keyof OffHoursConfig;
  label: string;
  min: number;
  max: number;
  step: number;
  integer?: boolean;
}

export interface OffHoursOptimizationFoldMetric {
  foldIndex: number;
  windowStart: number;
  windowEnd: number;
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number | null;
}

export interface OffHoursOptimizationTrial {
  index: number;
  params: Partial<Record<keyof OffHoursConfig, number>>;
  validation: OffHoursOptimizationFoldMetric[];
  objective: number;
  totalReturnPct: number;
  sharpe: number | null;
  maxDrawdownPct: number;
  tradeCount: number;
  winRate: number | null;
  costStressReturnPct: number | null;
  durationMs: number;
}

export interface OffHoursOptimizationSensitivity {
  key: keyof OffHoursConfig;
  values: number[];
  objectives: number[];
  bestIndex: number;
  recommendedMin: number;
  recommendedMax: number;
}

export interface OffHoursOptimizationResult {
  mode: 'offhours';
  bestConfig: OffHoursConfig | null;
  bestValidation: {
    objective: number;
    totalReturnPct: number;
    sharpe: number | null;
    maxDrawdownPct: number;
    tradeCount: number;
    winRate: number | null;
  } | null;
  test: {
    totalReturnPct: number;
    sharpe: number | null;
    maxDrawdownPct: number;
    tradeCount: number;
    winRate: number | null;
  } | null;
  folds: OffHoursOptimizationFoldMetric[];
  trials: OffHoursOptimizationTrial[];
  sensitivity: OffHoursOptimizationSensitivity[];
  costStress: Array<{ slippageBps: number; totalReturnPct: number; sharpe: number | null; maxDrawdownPct: number; tradeCount: number }>;
  warnings: string[];
  recommendationStatus: 'recommended' | 'watch' | 'not_recommended' | 'insufficient_data' | 'failed';
  strategyVersion: string;
  datasetVersion: string | null;
  dataCutoff: number | null;
  seed: number;
  completedAt: string;
}

export interface OffHoursOptimizationRequest {
  symbols?: string[];
  days?: number;
  config?: Partial<OffHoursConfig>;
  budget?: OffHoursOptimizationBudget;
  trials?: number;
  folds?: number;
  costScenariosBps?: number[];
  axes?: Array<keyof OffHoursConfig>;
  seed?: number;
  backfill?: boolean;
}

export interface OffHoursOptimizationRunView {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: OffHoursOptimizationStatus;
  stage: OffHoursOptimizationStage;
  progress: number;
  request: OffHoursOptimizationRequest;
  result: OffHoursOptimizationResult | null;
  warnings: string[];
  error: string | null;
}
