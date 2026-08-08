import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import type { PortfolioBacktestConfig } from '../../../../shared/types';

interface Props {
  config: PortfolioBacktestConfig;
  onChange: (config: PortfolioBacktestConfig) => void;
}

const DEFAULT_CONFIG: PortfolioBacktestConfig = {
  initialCapital: 100_000,
  feeRate: 0.00045,
  leverage: 1,
  maxPositions: 5,
  positionPct: 0.2,
  maxSymbolExposurePct: 0.3,
  grossNotionalPct: 2,
  signalZ: 2,
  maxHoldBars: null,
  takeProfitSigmaMult: 2,
  stopLossSigmaMult: 2.5,
  minLagEdge: 0.03,
  costFloorMultiple: 3,
  features: [],
  trendFilter: 'off',
  slippageBps: 0,
  seed: 1,
};

interface ParameterFieldProps {
  label: string;
  code: string;
  description: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}

function ParameterField({ label, code, description, unit, value, min, max, step, onChange }: ParameterFieldProps) {
  return <label className="parameter-row">
    <span className="min-w-0">
      <span className="block text-ink text-[11px] font-medium">{label}</span>
      <span className="block mt-0.5 text-muted-soft text-[9px] font-mono tracking-wider">{code}</span>
      <span className="block mt-1 text-muted text-[10px] leading-snug">{description}</span>
    </span>
    <span className="parameter-input-wrap">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="parameter-input"
      />
      <span className="parameter-unit">{unit}</span>
    </span>
  </label>;
}

export function BacktestControls({ config, onChange }: Props) {
  const set = <K extends keyof PortfolioBacktestConfig>(key: K, value: PortfolioBacktestConfig[K]) => onChange({ ...config, [key]: value });

  return <section className="p-3.5">
    <div className="flex items-center justify-between gap-2 mb-3">
      <div>
        <span className="eyebrow"><SlidersHorizontal size={13} /> PORTFOLIO</span>
        <h2 className="mt-1 text-ink font-semibold text-sm">组合回测参数</h2>
      </div>
      <button className="subtle-button" onClick={() => onChange(DEFAULT_CONFIG)} title="恢复组合回测默认参数">
        <RotateCcw size={13} /> 恢复默认
      </button>
    </div>

    <div className="parameter-table">
      <div className="parameter-table-head"><span>参数</span><span>数值 / 单位</span></div>
      <ParameterField
        label="初始资金"
        code="INITIAL CAPITAL"
        description="回测账户的起始净值"
        unit="USD"
        value={config.initialCapital}
        min={1_000}
        max={100_000_000}
        step={1_000}
        onChange={(value) => set('initialCapital', value)}
      />
      <ParameterField
        label="开仓信号阈值"
        code="SIGNAL Z-SCORE"
        description="领涨冲击达到历史波动的倍数后触发"
        unit="σ"
        value={config.signalZ}
        min={0.5}
        max={10}
        step={0.1}
        onChange={(value) => set('signalZ', value)}
      />
      <ParameterField
        label="单笔仓位"
        code="POSITION SIZE"
        description="每个配对两腿合计的名义价值"
        unit="% 权益"
        value={Number((config.positionPct * 100).toFixed(2))}
        min={1}
        max={100}
        step={1}
        onChange={(value) => set('positionPct', value / 100)}
      />
      <ParameterField
        label="最大同时持仓"
        code="MAX POSITIONS"
        description="任一时刻可持有的配对数量上限"
        unit="组"
        value={config.maxPositions}
        min={1}
        max={50}
        step={1}
        onChange={(value) => set('maxPositions', Math.round(value))}
      />
      <ParameterField
        label="止盈波动倍数"
        code="TP SIGMA"
        description="盈利达到动态波动目标时平仓"
        unit="σ"
        value={config.takeProfitSigmaMult}
        min={0.1}
        max={10}
        step={0.1}
        onChange={(value) => set('takeProfitSigmaMult', value)}
      />
      <ParameterField
        label="止损波动倍数"
        code="SL SIGMA"
        description="亏损达到动态波动目标时平仓"
        unit="σ"
        value={config.stopLossSigmaMult}
        min={0.1}
        max={10}
        step={0.1}
        onChange={(value) => set('stopLossSigmaMult', value)}
      />
    </div>

    <div className="mt-3 border border-primary/20 bg-primary/5 px-2.5 py-2 rounded-md text-[10px] leading-relaxed text-muted">
      <b className="text-primary font-medium">单位说明：</b> σ 表示标准差倍数，本身没有货币单位。实际止盈/止损幅度 = σ 倍数 × 配对价差波动率 × √持有期。
    </div>
  </section>;
}
