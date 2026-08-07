export const APP_NAME = 'HyperArbitrary';
export const APP_VERSION = '0.1.0';

/** Result/cache namespaces. Bump strategy when statistical or trading semantics change. */
export const RESEARCH_STRATEGY_VERSION = 'lead-lag-research-v4-ranked-pairs';
export const PORTFOLIO_STRATEGY_VERSION = 'lead-lag-portfolio-v6-ranked-selection';

export const DEFAULT_PORT = 8000;
export const DEFAULT_SNAPSHOT_TTL_MS = 60_000;

/** 排行榜最多展示多少个市场：上限而非目标，实际数量由流动性过滤决定 */
export const DEFAULT_MARKET_LIMIT = 50;
/** 旧执行池函数使用的最低 24h 名义成交额（USD）；Top 50 研究排行不使用此门槛。 */
export const MIN_DAY_NTL_VLM = 10_000_000;
/** 旧执行池函数使用的最大 impact 价差（bp）；Top 50 研究排行保留但不预过滤。 */
export const MAX_SPREAD_BPS = 8;

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** Public bulk market-data archive; avoids the requester-pays S3 asset_ctxs path. */
export const HYPERLIQUID_MARKET_ARCHIVE_URL = 'https://frequenthippo.ddns.net/wp-content/uploads/hyperliquid_download-data.7z';
export const HYPERLIQUID_CANDLE_INTERVAL = '1h';
export const HYPERLIQUID_REQUEST_TIMEOUT_MS = 15_000;
/** candleSnapshot 单次最多返回 5000 根 K 线，回补必须分页 */
export const CANDLE_PAGE_LIMIT = 5000;
/** Hyperliquid 按小时结算资金费，年化因子与 bar 口径一致 */
export const BARS_PER_YEAR = 365 * 24;

/** Hyperliquid 基础费率档：taker 0.045%、maker 0.015% */
export const DEFAULT_TAKER_FEE_RATE = 0.00045;
export const DEFAULT_MAKER_FEE_RATE = 0.00015;

export const DEFAULT_LOOKBACK_BARS = 720;
export const DEFAULT_MAX_LAG_BARS = 6;
export const DEFAULT_MIN_OVERLAP_BARS = 240;
export const DEFAULT_FDR_Q = 0.1;
export const DEFAULT_PERMUTATIONS = 200;
export const DEFAULT_TRAIN_RATIO = 0.6;

/** 冲击信号的滚动波动率回看窗口，回测与模拟交易共用 */
export const SIGNAL_VOLATILITY_LOOKBACK_BARS = 48;
/** 估计波动率所需的最少样本，不足时不产生信号 */
export const SIGNAL_MIN_VOLATILITY_SAMPLES = 12;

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
/** 模拟交易按小时评估，与 1h bar 和逐小时 funding 结算口径一致 */
export const PAPER_EVALUATION_INTERVAL_MS = 60 * 60 * 1000;
/** 研究结果缓存时长：小时任务不重跑 Top 50 置换检验，过期才重新扫描 */
export const DEFAULT_RESEARCH_TTL_MS = 24 * 60 * 60 * 1000;
/** 模拟交易默认账户名 */
export const DEFAULT_PAPER_ACCOUNT_NAME = 'HyperArbitrary Paper';

// ---------------------------------------------------------------------------
// 数据与研究窗口（1h bar，Hyperliquid 24/7）
// ---------------------------------------------------------------------------

export const HOUR_MS = 60 * 60 * 1000;

/** 研究窗口：最近 180 天 */
export const DEFAULT_RESEARCH_DAYS = 180;
/** 研究窗口之前的额外预热区间，供滚动折训练与趋势特征预热 */
export const DEFAULT_WARMUP_DAYS = 30;
/** 行情回补完整窗口：180 天研究 + 30 天预热 = 210 天 */
export const TOTAL_HISTORY_DAYS = DEFAULT_RESEARCH_DAYS + DEFAULT_WARMUP_DAYS;
/** 脚本回补默认天数 */
export const DEFAULT_BACKFILL_DAYS = TOTAL_HISTORY_DAYS;
/** 数据截止时间与最新已收盘 bar 之间允许的漂移：最近 2 小时视为未收盘 */
export const HISTORY_END_DRIFT_MS = 2 * HOUR_MS;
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
export const MIN_VALIDATION_BARS = 12;
/** 滚动窗口前推步长（小时），默认 2 周 */
export const DEFAULT_ROLL_STEP_HOURS = 14 * 24;

// ---------------------------------------------------------------------------
// 趋势模块（1h 多尺度）
// ---------------------------------------------------------------------------

/** 短周期（小时）：24h / 72h 收益与波动 */
export const TREND_SHORT_HOURS = [24, 72] as const;
/** 中周期（hour）：7d / 14d 斜率与 R² */
export const TREND_MEDIUM_HOURS = [7 * 24, 14 * 24] as const;
/** 长周期（hour）：30d */
export const TREND_LONG_HOURS = 30 * 24;
/** 量能与波动基线回看小时 */
export const TREND_BASELINE_HOURS = 30 * 24;
/** 结构：中轴穿越与独立回调段统计窗口（hour） */
export const TREND_STRUCTURE_HOURS = 14 * 24;
/** 趋势需要的最少有效样本，不足返回 unknown */
export const TREND_MIN_SAMPLES = 24;
/** 趋势配置版本，阈值写入配置以便缓存与复现 */
export const TREND_CONFIG_VERSION = 'trend-1h-v1';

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
