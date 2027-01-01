import http from 'node:http';

import { createApp } from './app.js';
import { loadConfig, readListenOptions } from './lib/config.js';

const config = loadConfig();
const { port, host } = readListenOptions();
const app = createApp({ config });

const server = http.createServer(app);
server.listen({ port, host }, () => {
  const address = server.address();
  if (address && typeof address !== 'string') {
    log('info', 'server.listening', { host: address.address, port: address.port });
  }
  if (config.ergo) {
    log('info', 'ergo.enabled', { model: config.ergo.model, host: new URL(config.ergo.baseUrl).host });
  }
});

function log(level: 'info' | 'error', event: string, fields: Record<string, string | number>): void {
  const record = JSON.stringify({ ...fields, timestamp: new Date().toISOString(), level, event });
  (level === 'error' ? process.stderr : process.stdout).write(`${record}\n`);
}

/** How long in-flight requests may take to finish before the process exits anyway. */
const SHUTDOWN_GRACE_MS = 10_000;

let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  log('info', 'server.shutdown', { signal });
  // Stop accepting connections and let in-flight requests finish, then close
  // the database so that its write-ahead log is checkpointed.
  server.close(() => {
    app.locals.db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => {
    log('error', 'server.shutdown_timeout', { gracePeriodMs: SHUTDOWN_GRACE_MS });
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
