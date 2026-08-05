import { useState } from 'react';
import { AlertTriangle, Bot, Info, Play, RotateCcw, Wallet } from 'lucide-react';
import type { PaperAccountSnapshot, PaperEvaluationResult } from '../../../../shared/types';
import { money, time } from '../../lib/format';
import { AccountSummary } from './AccountSummary';
import { PositionsTable } from './PositionsTable';
import { TradeLog } from './TradeLog';

interface Props {
  snapshot: PaperAccountSnapshot | null;
  lastRun: PaperEvaluationResult | null;
  busy: boolean;
  onCreate: (initialCapital: number) => void;
  onEvaluate: () => void;
  onClosePosition: (pairKey: string) => void;
}

const RUN_LABELS: Record<PaperEvaluationResult['status'], string> = {
  evaluated: '已评估',
  duplicate: '该 bar 已评估（幂等跳过）',
  no_account: '尚未创建模拟账户',
};

export function PaperPage({ snapshot, lastRun, busy, onCreate, onEvaluate, onClosePosition }: Props) {
  const [capital, setCapital] = useState(100_000);
  const account = snapshot?.account ?? null;
  const metrics = snapshot?.metrics ?? null;
  const liquidated = account?.status === 'liquidated';

  return <div className="page-content">
    <section className="hero">
      <div><span className="eyebrow"><Bot size={13} /> PAPER TRADING / 04</span><h1>Simulated <em>Execution</em></h1><p>每小时用已收盘 bar 生成信号、按实时 impact 盘口模拟双腿成交；与回测共用同一套信号与成本模型，不连接实盘账户。</p></div>
      <div className="hero-actions">
        <div className="hero-note"><Info size={14} /><span>Scheduler<br /><b>{snapshot?.schedulerEnabled ? 'HOURLY · ON' : 'OFF'}</b></span></div>
        {account
          ? <button className="primary-button" onClick={onEvaluate} disabled={busy}><Play size={15} /> {busy ? 'EVALUATING…' : 'RUN EVALUATION'}</button>
          : <label className="capital-field">$<input type="number" min={1000} step={1000} value={capital} onChange={(event) => setCapital(Number(event.target.value))} /><button className="primary-button" onClick={() => onCreate(capital)} disabled={busy}><Wallet size={15} /> CREATE ACCOUNT</button></label>}
      </div>
    </section>

    {!account
      ? <section className="backtest-empty paper-empty"><span>04</span><strong>还没有模拟账户</strong><p>模拟交易表在账户创建之后才会写入。<br />调度器在没有账户时完全空转，不会产生任何订单。</p></section>
      : <>
        {liquidated && <div className="liquidation-banner"><AlertTriangle size={15} /><span><b>账户已强平</b>：权益跌破维持保证金 {account.config.maintenanceMarginRatio}x，所有仓位已按市价平掉，且不再开新仓。重置账户后可继续模拟。</span></div>}

        <AccountSummary account={account} metrics={metrics!} equity={snapshot!.equity} />

        <section className="paper-run-strip">
          <div><small>ACCOUNT</small><strong>{account.name}</strong><span>初始 {money(account.initialCapital, 0, true)} · 创建于 {time(account.createdAt)}</span></div>
          <div><small>LAST EVALUATION</small><strong>{lastRun ? RUN_LABELS[lastRun.status] : '—'}</strong><span>{lastRun ? `bar ${time(lastRun.barTimestamp)} · 开 ${lastRun.opened.length} / 平 ${lastRun.closed.length} / 跳过 ${lastRun.skipped.length}` : '尚未在本次会话中手动触发'}</span></div>
          <div><small>MARKET SNAPSHOT</small><strong>{time(snapshot!.marketCapturedAt)}</strong><span>研究结果 {lastRun?.researchGeneratedAt ? time(lastRun.researchGeneratedAt) : '按 TTL 缓存'}</span></div>
          <button className="subtle-button" onClick={() => onCreate(account.initialCapital)} disabled={busy}><RotateCcw size={13} /> RESET ACCOUNT</button>
        </section>

        <section className="content-panel">
          <div className="section-heading"><div><span className="eyebrow">OPEN POSITIONS</span><h2>配对持仓</h2></div><div className="heading-meta"><span><i className="live-dot" /> {snapshot!.positions.length} / {account.config.maxPositions} pairs</span><span>单配对 {(account.config.positionPct * 100).toFixed(0)}% 权益（两腿合计）</span></div></div>
          <div className="pool-explainer"><Info size={15} /><span>持仓期间同一配对不重复开仓；掉出成交额 Top 50 不会强制平仓，仍按止盈、止损和超时规则退出。</span></div>
          <PositionsTable positions={snapshot!.positions} onClose={onClosePosition} busy={busy} />
        </section>

        <section className="content-panel">
          <div className="section-heading"><div><span className="eyebrow">ORDER & TRADE LOG</span><h2>成交与跳过原因</h2></div><span className="heading-status">费用按 taker {(account.config.feeRate * 100).toFixed(3)}% · funding 逐小时结算</span></div>
          <TradeLog trades={snapshot!.trades} orders={snapshot!.orders} />
        </section>
      </>}
  </div>;
}
