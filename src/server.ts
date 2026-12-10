import http from 'node:http';
import { logger } from 'bulwark-relay/dist/logger.js';
import { subscriptionStore } from 'bulwark-relay/dist/store.js';
import { createRequestHandler } from './app.js';
import { createDelivery } from './delivery.js';
import { Subscriptions } from './subscriptions.js';

const PORT = Number(process.env.PORT ?? 3003);
const HOST = process.env.HOST ?? '0.0.0.0';

// Release identity is a build marker, not a secret: the deployed commit and
// artifact hash. Invalid or absent values are omitted from /api/health.
const releaseIdentity = /^[0-9a-f]{40}-[0-9a-f]{16}$/.test(process.env.COMAIL_RELEASE_IDENTITY ?? '')
  ? process.env.COMAIL_RELEASE_IDENTITY
  : undefined;

const subscriptions = new Subscriptions({
  store: subscriptionStore,
  delivery: createDelivery(),
});

const server = http.createServer(
  createRequestHandler({ subscriptions, releaseIdentity }),
);

server.listen(PORT, HOST, () => {
  // Report the bound address so a PORT=0 start exposes the assigned port.
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : PORT;
  logger.info('relay: listening', { host: HOST, port: boundPort });
});

const shutdown = (signal: string) => {
  logger.info('relay: shutting down', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
