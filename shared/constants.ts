export const APP_NAME = 'HyperArbitrary';
export const APP_VERSION = '0.1.0';

/**
 * Result/cache namespaces.  These are deliberately changed for the current
 * development line: persisted results from the previous rolling implementation
 * must never be interpreted as if they came from this one.
 */
export const RESULT_CACHE_NAMESPACE = 'hyperarbitrary.v16';
export const RESEARCH_STRATEGY_VERSION = 'lead-lag-research-v8-5m-daily-rolling-score';
export const PORTFOLIO_STRATEGY_VERSION = 'lead-lag-portfolio-v11-5m-daily-score-topk';

export const DEFAULT_PORT = 8000;
export const DEFAULT_SNAPSHOT_TTL_MS = 60_000;

/** 排行榜最多展示多少个市场：上限而非目标，实际数量由流动性过滤决定 */
export const DEFAULT_MARKET_LIMIT = 50;

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** Public bulk market-data archive; avoids the requester-pays S3 asset_ctxs path. */
export const HYPERLIQUID_MARKET_ARCHIVE_URL = 'https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z';
export const HYPERLIQUID_CANDLE_INTERVAL = '5m';
export const HYPERLIQUID_DAILY_CANDLE_INTERVAL = '1d';
export const HYPERLIQUID_REQUEST_TIMEOUT_MS = 15_000;
/** 官方 candleSnapshot 只保留最近 5000 根；它不是可向前翻页的单页上限。 */
export const HYPERLIQUID_CANDLE_HISTORY_BARS = 5000;

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const BAR_MINUTES = 5;
export const BAR_MS = BAR_MINUTES * MINUTE_MS;
export const BARS_PER_HOUR = HOUR_MS / BAR_MS;
export const BARS_PER_DAY = 24 * BARS_PER_HOUR;
/** 5m bar 年化因子；funding 仍按真实小时结算。 */
export const BARS_PER_YEAR = 365 * BARS_PER_DAY;

/** Hyperliquid 基础费率档：taker 0.045%、maker 0.015% */
export const DEFAULT_TAKER_FEE_RATE = 0.00045;
export const DEFAULT_MAKER_FEE_RATE = 0.00015;

/** 7 天观察窗；配合三折、每日前推可在官方最近 5000 根 5m 数据内执行。 */
export const DEFAULT_LOOKBACK_BARS = 7 * BARS_PER_DAY;
export const DEFAULT_MAX_LAG_BARS = 6 * BARS_PER_HOUR;
export const DEFAULT_MIN_OVERLAP_BARS = 3 * BARS_PER_DAY;
export const DEFAULT_FDR_Q = 0.1;
export const DEFAULT_PERMUTATIONS = 200;
export const DEFAULT_TRAIN_RATIO = 0.6;

/** 冲击信号的滚动波动率回看窗口，回测与模拟交易共用 */
export const SIGNAL_VOLATILITY_LOOKBACK_BARS = 48 * BARS_PER_HOUR;
/** 估计波动率所需的最少样本，不足时不产生信号 */
export const SIGNAL_MIN_VOLATILITY_SAMPLES = 12 * BARS_PER_HOUR;
/** 自动持仓窗口保持原 4h..24h 的实际时长。 */
export const MIN_AUTO_HOLD_BARS = 4 * BARS_PER_HOUR;
export const MAX_AUTO_HOLD_BARS = 24 * BARS_PER_HOUR;

// ---------------------------------------------------------------------------
// 模拟交易
// ---------------------------------------------------------------------------

export const DEFAULT_PAPER_INITIAL_CAPITAL = 100_000;
/** 权益 / 占用保证金低于该比例时模拟强平（口径同 open-alpha-arena） */
export const DEFAULT_MAINTENANCE_MARGIN_RATIO = 0.5;
/** 单标的净名义敞口上限，占账户权益比例（STRATEGY.md 7.1） */
export const DEFAULT_MAX_SYMBOL_EXPOSURE_PCT = 0.3;
/** 预期单次收益至少要达到往返成本的倍数，否则不进入可交易集合（STRATEGY.md 7.4） */
export const COST_FLOOR_MULTIPLE = 3;
/** 模拟交易随每根已收盘 5m bar 评估；funding 仍只在整点结算。 */
export const PAPER_EVALUATION_INTERVAL_MS = BAR_MS;
/** 研究结果缓存时长：5m 任务不重复重跑 Top 50 置换检验，过期才重新扫描 */
export const DEFAULT_RESEARCH_TTL_MS = 24 * 60 * 60 * 1000;
/** 模拟交易默认账户名 */
export const DEFAULT_PAPER_ACCOUNT_NAME = 'HyperArbitrary Paper';

// ---------------------------------------------------------------------------
// 数据与研究窗口（5m bar，Hyperliquid 24/7）
// ---------------------------------------------------------------------------

/** 默认 walk-forward 交易窗口：最近 7 天。 */
export const DEFAULT_RESEARCH_DAYS = 7;
/** 额外 10 天用于三折滚动评分与特征预热。 */
export const DEFAULT_WARMUP_DAYS = 10;
/** 5m 官方可用窗口约 17 天。 */
export const TOTAL_HISTORY_DAYS = DEFAULT_RESEARCH_DAYS + DEFAULT_WARMUP_DAYS;
/** 脚本回补默认天数 */
export const DEFAULT_BACKFILL_DAYS = TOTAL_HISTORY_DAYS;
/** 数据截止时间与最新已收盘 bar 之间允许的漂移：最近 2 根视为形成中/传输中。 */
export const HISTORY_END_DRIFT_MS = 2 * BAR_MS;
/** dataset version 生成算法标识，用于可复现校验 */
export const DATASET_VERSION_ALGO = 'sha256-v1';

// ---------------------------------------------------------------------------
// 滚动研究（多折样本外验证）
// ---------------------------------------------------------------------------

/** 每折验证窗占可用训练样本的比例（退化修复：训练指标不能顶替验证指标） */
export const DEFAULT_ROLLING_VALIDATION_RATIO = 0.2;
/** 滚动测试窗数量，首版 3 折前推 */
export const DEFAULT_ROLLING_FOLDS = 3;
/** 验证窗样本不足时，判定候选无效所需的最小 bar 数（含 lag+2 缓冲） */
export const MIN_VALIDATION_BARS = 12 * BARS_PER_HOUR;
/** 滚动窗口前推步长（5m bar），默认 1 天。 */
export const DEFAULT_ROLL_STEP_BARS = BARS_PER_DAY;

// ---------------------------------------------------------------------------
// 趋势模块（5m + 日K 多尺度混合）
// ---------------------------------------------------------------------------

/** 短周期：24h / 72h 收益与波动对应的 5m bar 数。 */
export const TREND_SHORT_BARS = [24 * BARS_PER_HOUR, 72 * BARS_PER_HOUR] as const;
/** 中周期：7d / 14d 斜率与 R² 对应的 5m bar 数。 */
export const TREND_MEDIUM_BARS = [7 * BARS_PER_DAY, 14 * BARS_PER_DAY] as const;
/** 长周期：30d（5m bar 数，用于 short-term 特征回退）。 */
export const TREND_LONG_BARS = 30 * BARS_PER_DAY;
/** 量能与波动基线回看 30d（5m bar）。 */
export const TREND_BASELINE_BARS = 30 * BARS_PER_DAY;
/** 结构：中轴穿越与独立回调段统计窗口 14d（5m bar）。 */
export const TREND_STRUCTURE_BARS = 14 * BARS_PER_DAY;
/** 趋势需要的最少 5m 有效样本，不足返回 unknown */
export const TREND_MIN_SAMPLES = 24 * BARS_PER_HOUR;
/** 30d 长周期趋势使用日 K 的 bar 数（30 根日 K = 30 自然日）。 */
export const TREND_DAILY_LONG = 30;
/** 14d 结构分析使用日 K 的 bar 数（14 根日 K = 14 自然日）。 */
export const TREND_DAILY_STRUCTURE = 14;
/** 日 K 趋势的最小有效样本数（不足则回退到 5m 计算）。 */
export const TREND_DAILY_MIN_SAMPLES = 5;
/** 趋势配置版本，阈值写入配置以便缓存与复现 */
export const TREND_CONFIG_VERSION = 'trend-5m-v3';

// ---------------------------------------------------------------------------
// 组合回测
// ---------------------------------------------------------------------------

/** 波动率标定止盈止损：sigmaSpread 的缩放倍数 */
export const DEFAULT_TP_SIGMA_MULT = 2.0;
export const DEFAULT_SL_SIGMA_MULT = 2.5;
/** 单标的净名义敞口上限（占权益比例） */
export const DEFAULT_PORTFOLIO_SYMBOL_EXPOSURE_PCT = 0.3;
/** 总名义敞口上限（占权益比例） */
export const DEFAULT_PORTFOLIO_GROSS_NOTIONAL_PCT = 2.0;
/** 成本压力测试档位 */
export const COST_PRESSURE_CONSERVATIVE_SLIPPAGE_BPS = 2;
export const COST_PRESSURE_EXTREME_SLIPPAGE_BPS = 5;

// ---------------------------------------------------------------------------
// 参数寻优
// ---------------------------------------------------------------------------

/** 粗网格每轴候选数 */
export const DEFAULT_COARSE_GRID_SIZE = 5;
/** 坐标下降最大迭代轮数 */
export const DEFAULT_COORDINATE_MAX_ITER = 3;
/** 随机多起点数量 */
export const DEFAULT_MULTI_START_SEEDS = 4;
/** 邻域稳健性：每轴邻域探测数量 */
export const DEFAULT_SENSITIVITY_NEIGHBOR_STEPS = 3;

// ---------------------------------------------------------------------------
// 研究与回测参数联合优化
// ---------------------------------------------------------------------------

/** 联合优化默认内层折数 */
export const DEFAULT_JOINT_INNER_FOLDS = 3;
/** 开发区间中最终测试窗占全部时钟的比例 */
export const DEFAULT_JOINT_FINAL_TEST_RATIO = 0.2;
/** 可用验证折低于该值时候选不参与推荐 */
export const DEFAULT_JOINT_MIN_VALID_FOLDS = 2;
/** 默认成本压力场景（基准 / 保守 / 极端 滑点 bps） */
export const DEFAULT_JOINT_COST_SCENARIOS_BPS = [0, 2, 5] as const;
/** 联合任务默认 seed */
export const DEFAULT_JOINT_SEED = 7;
/** 研究候选数量硬上限 */
export const MAX_RESEARCH_CANDIDATES = 40;
/** 联合候选进入内层的最大数量 */
export const MAX_SHORTLISTED_CANDIDATES = 10;
/** 联合模式禁止退化为同窗样本外的历史最低 bar 数 */
export const MIN_JOINT_SCHEDULE_BARS = 6 * BARS_PER_HOUR;
/** 最终测试窗最少 bar 数，不足时任务失败而非降级 */
export const MIN_JOINT_FINAL_TEST_BARS = 12 * BARS_PER_HOUR;
/** 每个验证折最少 bar 数（与滚动研究口径一致） */
export const MIN_JOINT_VALIDATION_BARS = 12 * BARS_PER_HOUR;
/** 单候选交易 trial 预算上限 */
export const MAX_TRADE_TRIALS_PER_CANDIDATE = 400;
/** 稳健目标权重（版本化常量，不在前端自由输入） */
export const JOINT_OBJECTIVE_WEIGHTS = {
  foldDispersion: 0.35,
  worstFoldDrawdown: 0.5,
  costFragility: 0.25,
  parameterSensitivity: 0.2,
  pairStability: 0.1,
} as const;
export const JOINT_OBJECTIVE_VERSION = 'joint-objective-v1';

/** 预算档位：研究候选 / 入围候选 / 每候选交易 trials */
export const JOINT_BUDGET_PRESETS = {
  quick: { maxResearchCandidates: 8, shortlistedCandidates: 3, tradeTrialsPerCandidate: 60, innerFolds: 2 },
  standard: { maxResearchCandidates: 12, shortlistedCandidates: 4, tradeTrialsPerCandidate: 120, innerFolds: 3 },
  deep: { maxResearchCandidates: 24, shortlistedCandidates: 6, tradeTrialsPerCandidate: 250, innerFolds: 4 },
} as const;
export type JointBudgetPresetKey = keyof typeof JOINT_BUDGET_PRESETS;

/** 廉价筛选阶段使用的置换检验次数（不作为最终报告参数） */
export const SCREENING_PERMUTATIONS = 30;
/** 联合优化 wall-clock 超时（毫秒）；超时后协作取消并标记 failed */
export const JOINT_OPTIMIZATION_TIMEOUT_MS = 45 * 60 * 1000;
/** 交易-only 优化 wall-clock 超时 */
export const TRADE_OPTIMIZATION_TIMEOUT_MS = 20 * 60 * 1000;
