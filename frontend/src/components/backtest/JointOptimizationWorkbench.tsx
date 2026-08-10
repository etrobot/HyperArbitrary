import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  JointOptimizationBudgetEstimate,
  JointOptimizationRequest,
  JointOptimizationResult,
  JointOptimizationStage,
  MarketUniverseFallbackPolicy,
  MarketUniverseMode,
  OptimizationAxis,
  PortfolioBacktestConfig,
  ResearchConfig,
  ResearchOptimizationAxis,
} from '../../../../shared/types';
import {
  cancelJointOptimizationRun,
  createJointOptimizationRun,
  estimateJointOptimization,
  fetchJointOptimizationRun,
} from '../../lib/api';
import { OptimizationPanel, RESEARCH_AXIS_OPTIONS, TRADE_AXIS_OPTIONS, type JointPanelConfig } from './OptimizationPanel';
import { OptimizationResults } from './OptimizationResults';

interface Props {
  researchConfig: Partial<ResearchConfig>;
  backtestConfig: PortfolioBacktestConfig;
  marketUniverseMode: MarketUniverseMode;
  fallbackPolicy: MarketUniverseFallbackPolicy;
  startDate: string;
  endDate: string;
  onStartDateChange: (value: string) => void;
  onEndDateChange: (value: string) => void;
  onUniverseModeChange: (value: MarketUniverseMode) => void;
  onFallbackPolicyChange: (value: MarketUniverseFallbackPolicy) => void;
  onApply: (research: Partial<ResearchConfig>, backtest: PortfolioBacktestConfig) => void;
  onApplyAndWalkForward: (research: Partial<ResearchConfig>, backtest: PortfolioBacktestConfig) => void;
}

const STORAGE_KEY = 'hyperarbitrary.jointOptimizationRunId';
const DAY_MS = 24 * 60 * 60 * 1000;

export function JointOptimizationWorkbench(props: Props) {
  const [config, setConfig] = useState<JointPanelConfig>({
    mode: 'joint',
    preset: 'quick',
    innerFolds: 3,
    minValidFolds: 2,
    costScenariosBps: [0, 2, 5],
    seed: 7,
    enabledResearchAxes: RESEARCH_AXIS_OPTIONS.map((axis) => axis.key),
    enabledTradeAxes: TRADE_AXIS_OPTIONS.map((axis) => axis.key),
  });
  const [estimate, setEstimate] = useState<JointOptimizationBudgetEstimate | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<JointOptimizationResult | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState<JointOptimizationStage | null>(null);
  const [createdAt, setCreatedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const startTime = Math.floor(new Date(`${props.startDate}T00:00:00.000Z`).getTime());
  const endTime = Number.isFinite(startTime) ? Math.floor(new Date(`${props.endDate}T00:00:00.000Z`).getTime()) + DAY_MS : Date.now();

  const refreshEstimate = useCallback(async (cfg: JointPanelConfig) => {
    try {
      const est = await estimateJointOptimization({
        mode: 'joint',
        budget: { preset: cfg.preset },
        validation: { innerFolds: cfg.innerFolds, minValidFolds: cfg.minValidFolds },
      });
      setEstimate(est);
    } catch (err) {
      console.warn('[jointOptimization] estimate failed', err);
      setEstimate(null);
    }
  }, []);
  useEffect(() => { void refreshEstimate(config); }, [config, refreshEstimate]);

  useEffect(() => {
    if (!running || createdAt === null) { setElapsedSec(null); return; }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - createdAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running, createdAt]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
  }, []);

  const poll = useCallback(async (id: string) => {
    try {
      const run = await fetchJointOptimizationRun(id);
      setRunId(id);
      setProgress(run.progress ?? 0);
      setStage((run.stage as JointOptimizationStage) ?? null);
      setCreatedAt(run.createdAt ?? null);
      if (run.status === 'completed' && run.result) {
        setResult(run.result);
        setRunning(false);
        stopPolling();
        return;
      }
      if (run.status === 'failed' || run.status === 'cancelled') {
        setError(run.error ?? `任务 ${run.status}`);
        setRunning(false);
        stopPolling();
        localStorage.removeItem(STORAGE_KEY);
        return;
      }
      setRunning(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      if (message.includes('404') || message.includes('不存在')) {
        localStorage.removeItem(STORAGE_KEY);
        setRunning(false);
        stopPolling();
      }
    }
  }, [stopPolling]);

  const start = async () => {
    if (running) return;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
      setError('请选择有效的 UTC 日期区间后再启动');
      return;
    }
    if (estimate && !estimate.allowed) {
      setError(estimate.reason ?? '预算超出服务端上限');
      return;
    }
    if (!config.enabledResearchAxes.length || !config.enabledTradeAxes.length) {
      setError('请至少启用一个研究参数轴和一个交易参数轴');
      return;
    }

    // 立刻给反馈：HTTP 返回前也可能在排队，但 stage 会马上变成 preparing_data。
    setError(null);
    setResult(null);
    setShowDiff(false);
    setRunning(true);
    setProgress(0);
    setStage('preparing_data');
    setCreatedAt(Date.now());
    console.info('[jointOptimization] start clicked', { startTime, endTime, preset: config.preset });

    const researchAxes = config.enabledResearchAxes.map((key) => ({ key } as ResearchOptimizationAxis));
    const tradeAxes = config.enabledTradeAxes.map((key) => ({ key } as OptimizationAxis));
    const input: JointOptimizationRequest = {
      mode: 'joint',
      startTime,
      endTime,
      marketUniverseMode: props.marketUniverseMode === 'current_top50' ? 'daily_candle_notional' : props.marketUniverseMode,
      fallbackPolicy: props.fallbackPolicy,
      baseResearchConfig: props.researchConfig as ResearchConfig,
      baseBacktestConfig: props.backtestConfig,
      researchAxes,
      tradeAxes,
      validation: { innerFolds: config.innerFolds, minValidFolds: config.minValidFolds },
      costScenariosBps: config.costScenariosBps,
      budget: { preset: config.preset },
      seed: config.seed,
      backfill: true,
    };
    try {
      const created = await createJointOptimizationRun(input);
      console.info('[jointOptimization] run created', created);
      setRunId(created.id);
      localStorage.setItem(STORAGE_KEY, created.id);
      stopPolling();
      pollTimer.current = setInterval(() => void poll(created.id), 800);
      void poll(created.id);
    } catch (err) {
      console.error('[jointOptimization] start failed', err);
      setRunning(false);
      setStage(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const cancel = async () => {
    if (!runId) return;
    try { await cancelJointOptimizationRun(runId); } catch { /* ignore */ }
    setRunning(false);
    stopPolling();
  };

  useEffect(() => {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return;
    void poll(stored);
    pollTimer.current = setInterval(() => void poll(stored), 800);
    return stopPolling;
  }, [poll, stopPolling]);

  const apply = (doWalkForward: boolean) => {
    if (!result?.bestResearchConfig || !result.bestBacktestConfig) return;
    if (!showDiff) { setShowDiff(true); return; }
    if (doWalkForward) {
      props.onApplyAndWalkForward(result.bestResearchConfig, result.bestBacktestConfig);
    } else {
      props.onApply(result.bestResearchConfig, result.bestBacktestConfig);
    }
  };

  const researchDiff = result?.bestResearchConfig
    ? Object.entries(result.bestResearchConfig).filter(([key, value]) => (props.researchConfig as unknown as Record<string, unknown>)[key] !== value)
    : [];
  const tradeDiff = result?.bestBacktestConfig
    ? Object.entries(result.bestBacktestConfig).filter(([key, value]) => (props.backtestConfig as unknown as Record<string, unknown>)[key] !== value)
    : [];

  return <div className="backtest-terminal-shell">
      <main className="backtest-center-column">
        <section className="backtest-statusbar">
          <span className={`backtest-status-dot ${running ? 'running' : result ? 'completed' : ''}`} />
          <b>{running ? '联合优化运行中' : result ? '联合优化完成' : '等待联合优化'}</b>
          {running && <span className="text-primary font-mono">{Math.round(progress * 100)}%</span>}
          {running && stage && <span className="font-mono text-[10px]">{stage}</span>}
          {result && <><span className="backtest-status-separator" /><span className="font-mono text-[10px]">{result.recommendationStatus}</span></>}
        </section>
        <div className="backtest-center-content">
          {error && <div className="mt-3 mx-3 px-3 py-2.5 border border-accent-rose/40 bg-accent-rose/9 text-[#f2a0a0] text-[11px] rounded-lg">{error}</div>}
          {result ? <OptimizationResults result={result} /> : <div className="h-full flex flex-col items-center justify-center text-center text-muted"><span className="text-primary font-mono text-2xl mb-3">{running ? (stage === 'preparing_data' ? 'PREP' : `${Math.round(progress * 100)}%`) : 'READY'}</span><strong className="text-ink text-sm">{running ? (stage === 'preparing_data' ? '正在校验本地日 K 与 5m 缓存，必要时补缺口…' : `阶段：${stage ?? 'working'} · trial 搜索中`) : '配置右侧并启动研究与回测参数联合优化'}</strong><span className="text-[11px] mt-1">外层研究参数 → 每折动态配对 → 内层交易参数 → 成本压力 → 独立测试窗</span></div>}
        </div>
      </main>
      <aside className="backtest-settings-sidebar">
        <div className="backtest-settings-scroll">
          <OptimizationPanel
            config={config}
            onChange={setConfig}
            estimate={estimate}
            running={running}
            progress={progress}
            stage={stage}
            elapsedSec={elapsedSec}
            startDate={props.startDate}
            endDate={props.endDate}
            marketUniverseMode={props.marketUniverseMode}
            fallbackPolicy={props.fallbackPolicy}
            onStartDateChange={props.onStartDateChange}
            onEndDateChange={props.onEndDateChange}
            onUniverseModeChange={props.onUniverseModeChange}
            onFallbackPolicyChange={props.onFallbackPolicyChange}
            onStart={() => void start()}
            onCancel={() => void cancel()}
          />
          {result && <section className="border-t border-hairline p-3.5 space-y-2">
            {showDiff && <div className="rounded-lg border border-hairline bg-surface-card p-2.5 text-[10px] font-mono text-muted space-y-1.5">
              <div className="text-ink">应用前变更预览（不会自动覆盖，需再次确认）</div>
              <div>研究字段 {researchDiff.length} 项 · 交易字段 {tradeDiff.length} 项</div>
              <div className="flex flex-wrap gap-1">{[...researchDiff, ...tradeDiff].slice(0, 12).map(([k, v]) => <code key={k} className="rounded border border-hairline px-1.5 py-0.5 text-ink">{k}={String(v)}</code>)}</div>
            </div>}
            <button className="primary-button wide" onClick={() => apply(false)} disabled={!result.bestResearchConfig}>{showDiff ? '确认应用最优参数' : '应用最优参数'}</button>
            <button className="subtle-button wide justify-center" onClick={() => apply(true)} disabled={!result.bestResearchConfig}>{showDiff ? '确认并 Walk-forward 验证' : '应用并 Walk-forward 验证'}</button>
            <p className="text-muted-soft text-[10px] leading-relaxed">应用只写回当前配置，不自动覆盖、不推送 Paper Trading。首次点击先展示差异。</p>
          </section>}
        </div>
      </aside>
  </div>;
}
