export const APP_NAME = 'HyperArbitrary';
export const APP_VERSION = '0.1.0';

export const DEFAULT_PORT = 8000;
export const DEFAULT_SNAPSHOT_TTL_MS = 60_000;

/** 排行榜最多展示多少个市场：上限而非目标，实际数量由流动性过滤决定 */
export const DEFAULT_MARKET_LIMIT = 50;
/** 进入研究池的最低 24h 名义成交额（USD）。Hyperliquid 第 50 名常年不足 100 万美元 */
export const MIN_DAY_NTL_VLM = 10_000_000;
/** 进入研究池的最大 impact 价差（bp）。超过该值时双腿配对的往返成本不可接受 */
export const MAX_SPREAD_BPS = 8;

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** candleSnapshot 单次最多返回 5000 根 K 线，回补必须分页 */
export const CANDLE_PAGE_LIMIT = 5000;
/** Hyperliquid 按小时结算资金费，年化因子与 bar 口径一致 */
export const BARS_PER_YEAR = 365 * 24;

/** Hyperliquid 基础费率档：taker 0.045%、maker 0.015% */
export const DEFAULT_TAKER_FEE_RATE = 0.00045;
export const DEFAULT_MAKER_FEE_RATE = 0.00015;
