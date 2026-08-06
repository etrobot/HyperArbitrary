import { AlertTriangle, Info, Play, RotateCcw, Wallet } from 'lucide-react';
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
  const account = snapshot?.account ?? null;
  const metrics = snapshot?.metrics ?? null;
  const liquidated = account?.status === 'liquidated';

  return <div className="p-2 min-[1120px]:flex-1 min-[1120px]:min-h-0 min-[1120px]:flex min-[1120px]:flex-col min-[1120px]:overflow-hidden">
    {!account
      ? <section className="flex flex-col items-center justify-center gap-2 py-16 text-muted text-center"><span className="text-muted-soft font-mono text-2xl font-light">04</span><strong className="text-ink font-medium text-sm">还没有模拟账户</strong><p className="max-w-[280px] text-[11px] leading-relaxed">模拟交易表在账户创建之后才会写入。<br />调度器在没有账户时完全空转，不会产生任何订单。</p></section>
      : <>
        {liquidated && <div className="flex items-start gap-2.5 mt-4 mx-2 px-3 py-2.5 border border-accent-amber/40 bg-accent-amber/9 text-accent-amber text-[11px] rounded-lg min-[1120px]:mx-0 min-[1120px]:mt-2"><AlertTriangle size={15} className="shrink-0 mt-0.5" /><span><b className="font-semibold">账户已强平</b>：权益跌破维持保证金 {account.config.maintenanceMarginRatio}x，所有仓位已按市价平掉，且不再开新仓。重置账户后可继续模拟。</span></div>}

        <AccountSummary account={account} metrics={metrics!} equity={snapshot!.equity} />

        <section className="flex flex-wrap items-center gap-x-6 gap-y-2 mt-2 px-3 py-2.5 border border-hairline bg-surface-soft rounded-lg text-[11px] font-mono min-[1120px]:mt-1.5">
          <div className="flex flex-col gap-0.5"><small className="text-muted-soft font-medium tracking-wider">ACCOUNT</small><strong className="text-ink font-medium">{account.name}</strong><span className="text-muted">初始 {money(account.initialCapital, 0, true)} · 创建于 {time(account.createdAt)}</span></div>
          <div className="flex flex-col gap-0.5"><small className="text-muted-soft font-medium tracking-wider">LAST EVALUATION</small><strong className="text-ink font-medium">{lastRun ? RUN_LABELS[lastRun.status] : '—'}</strong><span className="text-muted">{lastRun ? `bar ${time(lastRun.barTimestamp)} · 开 ${lastRun.opened.length} / 平 ${lastRun.closed.length} / 跳过 ${lastRun.skipped.length}` : '尚未在本次会话中手动触发'}</span></div>
          <div className="flex flex-col gap-0.5"><small className="text-muted-soft font-medium tracking-wider">MARKET SNAPSHOT</small><strong className="text-ink font-medium">{time(snapshot!.marketCapturedAt)}</strong><span className="text-muted">研究结果 {lastRun?.researchGeneratedAt ? time(lastRun.researchGeneratedAt) : '按 TTL 缓存'}</span></div>
          <button className="subtle-button ml-auto" onClick={() => onCreate(account.initialCapital)} disabled={busy}><RotateCcw size={13} /> RESET ACCOUNT</button>
        </section>

        <section className="mt-2 border border-hairline bg-surface-card rounded-xl overflow-hidden min-[1120px]:mt-1.5">
          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-hairline min-[1120px]:py-2.5 min-[1120px]:px-3.5"><div><span className="eyebrow">OPEN POSITIONS</span><h2 className="mt-1 text-ink font-semibold text-sm">配对持仓</h2></div><div className="flex gap-3 text-muted-soft text-[11px] font-mono max-[820px]:flex-col max-[820px]:gap-1 max-[820px]:text-right"><span><i className="live-dot" /> {snapshot!.positions.length} / {account.config.maxPositions} pairs</span><span>单配对 {(account.config.positionPct * 100).toFixed(0)}% 权益（两腿合计）</span></div></div>
          <div className="flex items-start gap-2 px-3 py-2 text-muted-soft text-[11px] leading-relaxed border-b border-hairline bg-surface-soft/50"><Info size={15} className="shrink-0 mt-0.5" /><span>持仓期间同一配对不重复开仓；掉出成交额 Top 50 不会强制平仓，仍按止盈、止损和超时规则退出。</span></div>
          <PositionsTable positions={snapshot!.positions} onClose={onClosePosition} busy={busy} />
        </section>

        <section className="mt-2 border border-hairline bg-surface-card rounded-xl overflow-hidden min-[1120px]:mt-1.5">
          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-hairline min-[1120px]:py-2.5 min-[1120px]:px-3.5"><div><span className="eyebrow">ORDER & TRADE LOG</span><h2 className="mt-1 text-ink font-semibold text-sm">成交与跳过原因</h2></div><span className="text-muted-soft text-[11px] font-mono">费用按 taker {(account.config.feeRate * 100).toFixed(3)}% · funding 逐小时结算</span></div>
          <TradeLog trades={snapshot!.trades} orders={snapshot!.orders} />
        </section>
      </>}
  </div>;
}