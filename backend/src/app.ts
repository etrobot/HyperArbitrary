import cors from 'cors';
import express, { type Express } from 'express';

import { createDataRouter } from './api/data.js';
import { createHealthRouter } from './api/health.js';
import { createMarketsRouter } from './api/markets.js';
import { createOptimizationRouter } from './api/optimization.js';
import { createPaperRouter } from './api/paper.js';
import { config } from './config.js';
import { DatabaseClient } from './db/client.js';
import { DataBackfillRepository } from './repositories/backfills.js';
import { MarketRepository } from './repositories/markets.js';
import { OptimizationRunRepository } from './repositories/optimizations.js';
import { ResearchRunRepository } from './repositories/pairs.js';
import { BacktestRunTaskRepository, ResearchRunTaskRepository } from './repositories/runs.js';
import { PaperRepository } from './repositories/paper.js';
import { HyperliquidClient } from './services/hyperliquid.js';
import { MarketDataService } from './services/marketData.js';
import { HistoryIngestService, MarketHistoryRepository } from './services/klineIngest.js';
import { BackfillManager } from './services/backfillManager.js';
import { OptimizationManager } from './services/optimizationManager.js';
import { CachedResearchProvider, PaperTradingService } from './services/paperTrading.js';
import { PaperTradingScheduler } from './services/scheduler.js';
import { createBacktestRouter } from './api/research.js';
import { createResearchRouter } from './api/research.js';
import { createPipelineRouter } from './api/pipeline.js';
import { PipelineRunRepository } from './repositories/pipelineRuns.js';
import { PipelineManager } from './services/pipelineManager.js';
import { WalkForwardRepository } from './repositories/walkForward.js';
import { AssetCtxArchiveProvider } from './services/assetCtxArchive.js';
import { WalkForwardManager } from './services/walkForwardManager.js';
import { createWalkForwardRouter } from './api/walkForward.js';
import { OffHoursRunRepository } from './repositories/offHours.js';
import { OffHoursOptimizationRepository } from './repositories/offHoursOptimization.js';
import { OffHoursManager } from './services/offHoursManager.js';
import { StockDailyRepository, StockQuoteClient, StockQuoteService } from './services/stockQuotes.js';
import { createOffHoursRouter } from './api/offhours.js';

export interface AppServices {
  database: DatabaseClient;
  markets: MarketRepository;
  marketData: MarketDataService;
  history: MarketHistoryRepository;
  historyIngest: HistoryIngestService;
  paper: PaperTradingService;
  paperScheduler: PaperTradingScheduler | null;
  researchRuns: ResearchRunTaskRepository;
  backtestRuns: BacktestRunTaskRepository;
  optimizations: OptimizationManager;
  backfills: BackfillManager;
  pipelines: PipelineManager;
  walkForward: WalkForwardManager;
  offHours: OffHoursManager;
}

export function createServices(): AppServices {
  const database = new DatabaseClient(config.databasePath);
  const markets = new MarketRepository(database);
  const history = new MarketHistoryRepository(database);
  const hyperliquid = new HyperliquidClient(config.hyperliquidInfoUrl);
  const marketData = new MarketDataService(
    hyperliquid,
    markets,
    config.marketSnapshotTtlMs,
  );
  const historyIngest = new HistoryIngestService(hyperliquid, history);
  const paper = new PaperTradingService({
    database,
    repository: new PaperRepository(database),
    history,
    marketData,
    research: new CachedResearchProvider(
      new ResearchRunRepository(database),
      history,
      marketData,
      historyIngest,
    ),
    ingest: historyIngest,
    defaultInitialCapital: config.paper.initialCapital,
  });
  const researchRuns = new ResearchRunTaskRepository(database);
  const backtestRuns = new BacktestRunTaskRepository(database);
  const optimizations = new OptimizationManager(new OptimizationRunRepository(database));
  optimizations.resume();
  const backfills = new BackfillManager(new DataBackfillRepository(database), historyIngest);
  const pipelines = new PipelineManager(
    new PipelineRunRepository(database),
    marketData,
    markets,
    history,
    backfills,
    researchRuns,
    backtestRuns,
  );
  pipelines.resume();
  const walkForward = new WalkForwardManager(
    new WalkForwardRepository(database),
    markets,
    history,
    historyIngest,
    researchRuns,
    new AssetCtxArchiveProvider({
      archiveUrl: config.hyperliquidMarketArchiveUrl,
      archivePath: config.hyperliquidMarketArchivePath,
      extractPath: config.hyperliquidMarketArchiveExtractPath,
    }),
  );
  walkForward.resume();
  const stockDaily = new StockDailyRepository(database);
  const offHours = new OffHoursManager(
    new OffHoursRunRepository(database),
    new OffHoursOptimizationRepository(database),
    history,
    historyIngest,
    new StockQuoteService(new StockQuoteClient(), stockDaily),
    stockDaily,
  );
  offHours.resume();
  return {
    database,
    markets,
    marketData,
    history,
    historyIngest,
    paper,
    researchRuns,
    backtestRuns,
    optimizations,
    backfills,
    pipelines,
    walkForward,
    offHours,
    // 调度器在没有 paper 账户时空转，因此默认装配是安全的。
    paperScheduler: config.paper.enabled
      ? new PaperTradingScheduler(paper, { intervalMs: config.paper.intervalMs })
      : null,
  };
}

export function createApp(services: AppServices): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: ['http://127.0.0.1:5180', 'http://localhost:5180'] }));
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/health', createHealthRouter(services.database, services.markets, services.paper, services.paperScheduler));
  app.use('/api/markets', createMarketsRouter(services.marketData));
  app.use('/api/data', createDataRouter(services.history, services.historyIngest, services.backfills, services.marketData));
  app.use('/api/research', createResearchRouter(services.history, services.historyIngest, services.marketData, services.researchRuns));
  app.use('/api/backtest', createBacktestRouter(services.history, services.historyIngest, services.backtestRuns));
  app.use('/api/pipeline', createPipelineRouter(services.pipelines));
  app.use('/api/walk-forward-backtest', createWalkForwardRouter(services.walkForward));
  app.use('/api/offhours', createOffHoursRouter(services.offHours));
  app.use('/api/optimization', createOptimizationRouter(services.history, services.historyIngest, services.optimizations, services.markets, services.marketData));
  app.use('/api/paper', createPaperRouter(services.paper, services.paperScheduler));
  app.use('/api', (_request, response) => {
    response.status(404).json({ detail: 'API 路径不存在' });
  });
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    const message = error instanceof Error ? error.message : String(error);
    response.status(500).json({ detail: message || '服务器内部错误' });
  });
  return app;
}
