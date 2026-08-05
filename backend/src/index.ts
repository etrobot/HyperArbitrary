import { createApp, createServices } from './app.js';
import { config } from './config.js';

const services = createServices();
const app = createApp(services);
const server = app.listen(config.port, config.host, () => {
  console.log(`HyperArbitrary API: http://${config.host}:${config.port}`);
});

// 没有 paper 账户时调度器只会返回 no_account，不产生订单。
services.paperScheduler?.start();

function shutdown(): void {
  services.paperScheduler?.stop();
  server.close(() => services.database.close());
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
