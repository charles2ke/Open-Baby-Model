import http from 'node:http';

import { createApp } from './app.js';
import { loadConfig, readListenOptions } from './lib/config.js';

const config = loadConfig();
const { port, host } = readListenOptions();
const app = createApp({ config });

const server = http.createServer(app);
server.listen({ port, host }, () => {
  process.stdout.write(`baby-model portal listening on http://${host ?? 'localhost'}:${port}\n`);
  if (config.ergo) {
    process.stdout.write(
      `Amazon Ergo (${config.ergo.model}) at ${new URL(config.ergo.baseUrl).host} writes answers from the passages that best match each question\n`,
    );
  }
});

/** How long in-flight requests may take to finish before the process exits anyway. */
const SHUTDOWN_GRACE_MS = 10_000;

let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.stdout.write(`${signal} received, shutting down\n`);
  // Stop accepting connections and let in-flight requests finish, then close
  // the database so that its write-ahead log is checkpointed.
  server.close(() => {
    app.locals.db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => {
    process.stderr.write('Requests still running after the grace period; exiting\n');
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
