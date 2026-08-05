/**
 * 组合回测指标计算（§9.6）：收益、波动、Sharpe/Sortino/Calmar、回撤、交易统计与成本占毛利。
 */
import { BARS_PER_YEAR } from '../../../shared/constants.js';
import type { PortfolioEquityPoint, PortfolioMetrics, PortfolioTrade } from '../../../shared/types.js';

function average(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const m = average(values);
  return Math.sqrt(average(values.map((value) => (value - m) ** 2)));
}

export function computePortfolioMetrics(input: {
  equity: PortfolioEquityPoint[];
  trades: PortfolioTrade[];
  initialCapital: number;
  finalCapital: number;
}): PortfolioMetrics {
  const equity = [...input.equity].sort((a, b) => a.timestamp - b.timestamp);
  const returns: number[] = [];
  for (let i = 1; i < equity.length; i += 1) {
    const prev = equity[i - 1]!.equity;
    if (prev > 0) returns.push(equity[i]!.equity / prev - 1);
  }
  const meanReturn = average(returns);
  const deviation = standardDeviation(returns);
  const downside = returns.filter((r) => r < 0);
  const downsideDeviation = standardDeviation(downside.length ? downside : [0]);

  let peak = input.initialCapital;
  let maxDrawdown = 0;
  let maxDrawdownDurationBars = 0;
  let currentDrawdownStart = -1;
  let recoveryBars = 0;
  let currentRecovery = 0;
  for (let i = 0; i < equity.length; i += 1) {
    const value = equity[i]!.equity;
    if (value > peak) {
      peak = value;
      if (currentDrawdownStart >= 0) {
        recoveryBars = Math.max(recoveryBars, i - currentDrawdownStart);
        currentDrawdownStart = -1;
      }
    } else if (peak > 0) {
      if (currentDrawdownStart < 0) currentDrawdownStart = i;
      const dd = (peak - value) / peak;
      maxDrawdown = Math.max(maxDrawdown, dd);
      maxDrawdownDurationBars = Math.max(maxDrawdownDurationBars, i - currentDrawdownStart);
    }
  }
  if (currentDrawdownStart >= 0) currentRecovery = equity.length - currentDrawdownStart;

  const wins = input.trades.filter((t) => t.pnl > 0);
  const losses = input.trades.filter((t) => t.pnl < 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const totalFees = input.trades.reduce((s, t) => s + t.fees, 0);
  const totalFunding = input.trades.reduce((s, t) => s + t.funding, 0);
  const totalSlippage = input.trades.reduce((s, t) => s + t.slippage, 0);
  const grossPnl = input.trades.reduce((s, t) => s + t.pnl, 0);
  const grossPnlBeforeCost = grossPnl + totalFees + totalSlippage - totalFunding;
  const elapsedYears = equity.length / BARS_PER_YEAR;
  const totalReturnPct = input.initialCapital > 0 ? (input.finalCapital / input.initialCapital - 1) * 100 : 0;
  const annualizedReturnPct = elapsedYears > 0 && input.finalCapital > 0
    ? (Math.pow(Math.max(input.finalCapital / input.initialCapital, 1e-12), 1 / elapsedYears) - 1) * 100 : 0;

  return {
    initialCapital: input.initialCapital,
    finalCapital: input.finalCapital,
    totalReturnPct,
    annualizedReturnPct,
    annualizedVolPct: deviation * Math.sqrt(BARS_PER_YEAR) * 100,
    sharpe: deviation > 0 ? meanReturn / deviation * Math.sqrt(BARS_PER_YEAR) : null,
    sortino: downsideDeviation > 0 ? meanReturn / downsideDeviation * Math.sqrt(BARS_PER_YEAR) : null,
    calmar: maxDrawdown > 0 ? annualizedReturnPct / (maxDrawdown * 100) : null,
    maxDrawdownPct: maxDrawdown * 100,
    maxDrawdownDurationBars,
    recoveryBars: Math.max(recoveryBars, currentRecovery),
    winRate: input.trades.length ? wins.length / input.trades.length : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    avgHoldBars: input.trades.length ? average(input.trades.map((t) => t.heldBars)) : null,
    tradeCount: input.trades.length,
    totalFees,
    totalFunding,
    totalSlippage,
    costShareOfGrossPnl: grossPnlBeforeCost > 0
      ? (totalFees + totalSlippage - totalFunding) / grossPnlBeforeCost : null,
    equityPeak: peak,
  };
}
