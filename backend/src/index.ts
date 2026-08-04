import { createApp, createServices } from './app.js';
import { config } from './config.js';

const services = createServices();
const app = createApp(services);
const server = app.listen(config.port, config.host, () => {
  console.log(`HyperArbitrary API: http://${config.host}:${config.port}`);
});

function shutdown(): void {
  server.close(() => services.database.close());
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
