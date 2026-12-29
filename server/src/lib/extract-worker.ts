import { parentPort, workerData } from 'node:worker_threads';

import { extractText } from './extract.js';
import { FileError } from './formats.js';

/** Runs one extraction in a thread of its own; see `extraction.ts`. */
try {
  parentPort?.postMessage(await extractText(workerData as Uint8Array));
} catch (error) {
  parentPort?.postMessage({ error: error instanceof FileError ? error.message : null });
}
