import { parentPort, workerData } from 'node:worker_threads';

import { extractText } from './extract.js';
import { FileError, FileTooLargeError } from './formats.js';

/** Runs one extraction in a thread of its own; see `extraction.ts`. */
try {
  const { data, maxOutputBytes } = workerData as { data: Uint8Array; maxOutputBytes: number };
  parentPort?.postMessage(await extractText(data, maxOutputBytes));
} catch (error) {
  parentPort?.postMessage({
    error: error instanceof FileError ? error.message : null,
    tooLarge: error instanceof FileTooLargeError,
  });
}
