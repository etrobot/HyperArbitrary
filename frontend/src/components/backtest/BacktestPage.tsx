import type { BacktestConfig, BacktestResult, PairResearchResult } from '../../../../shared/types';
import { BacktestCharts } from './BacktestCharts';
import { BacktestControls } from './BacktestControls';

interface Props { pair: PairResearchResult | null; result: BacktestResult | null; config: BacktestConfig; onConfigChange: (config: BacktestConfig) => void; onRun: () => void; busy: boolean; }
export function BacktestPage({ pair, result, config, onConfigChange, onRun, busy }: Props) {
  return <div className="page-content"><section className="hero"><div><span className="eyebrow">BACKTEST ENGINE / 03</span><h1>Historical <em>Backtest</em></h1><p>严格按时间顺序执行：信号 bar 只读历史信息，最早下一根 bar 开盘成交。</p></div><div className="hero-note"><span>MODE<br /><b>READ-ONLY</b></span></div></section><div className="backtest-layout"><BacktestControls config={config} onChange={onConfigChange} onRun={onRun} busy={busy} /><div className="backtest-main">{pair ? <div className="selected-pair-banner"><div><span>SELECTED PAIR</span><strong>{pair.leader} <em>→</em> {pair.follower}</strong><small>{pair.lagBars}h lag · {pair.relationSign > 0 ? 'positive' : 'inverse'} relation · score {pair.score.toFixed(1)}</small></div><span className="validation-chip">FDR q {pair.fdrQValue.toFixed(3)}</span></div> : <div className="backtest-empty"><span>01</span><strong>先从研究结果选择配对</strong><p>回到 Lead-Lag Lab，在配对排行中点击 BACKTEST。</p></div>}{result && <BacktestCharts result={result} />}</div></div></div>;
}
