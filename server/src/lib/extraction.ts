import { Worker } from 'node:worker_threads';

import { FileError, FileTooLargeError, type ConvertedText } from './formats.js';

/** Reads the text of a PDF, Office file or image. Rejects with a {@link FileError} when it cannot. */
export type Extract = (data: Uint8Array) => Promise<ConvertedText>;

/** Files read at once. The rest wait, so uploads cannot use every processor and all the memory. */
const MAX_CONCURRENT = 2;
const MAX_HEAP_MB = 1024;

/** Beside this module, as TypeScript when run with tsx and as JavaScript once compiled. */
const WORKER_URL = new URL(import.meta.url.replace(/extraction(\.[jt]s).*$/, 'extract-worker$1'));

/**
 * Reads files in worker threads, so that a large or malicious one neither
 * holds up other requests nor runs for longer than `timeoutMs`.
 */
export function createExtractor(
  timeoutMs: number,
  workerUrl = WORKER_URL,
  maxOutputBytes = Number.POSITIVE_INFINITY,
): Extract {
  let running = 0;
  const waiting: Array<() => void> = [];

  const run: Extract = (data) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, {
        workerData: { data, maxOutputBytes },
        resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
        // A library's warnings may quote the file, and must not reach the server's logs.
        stdout: true,
        stderr: true,
      });
      let completed = false;
      let markExited!: () => void;
      const exited = new Promise<void>((resolveExit) => {
        markExited = resolveExit;
      });
      const finish = (settle: () => void): void => {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        // A failed termination is not proof that the worker has stopped.
        void Promise.resolve()
          .then(() => worker.terminate())
          .catch(() => exited)
          .then(settle);
      };
      const timer = setTimeout(
        () => finish(() => reject(new FileError('That file took too long to read. Split it into smaller files.'))),
        timeoutMs,
      );
      worker.once('message', (result: ConvertedText | { error: string | null; tooLarge?: boolean }) =>
        finish(() =>
          'error' in result
            ? reject(
                result.tooLarge
                  ? new FileTooLargeError()
                  : new FileError(result.error ?? 'That file could not be read'),
              )
            : resolve(result),
        ),
      );
      worker.once('error', () => finish(() => reject(new FileError('That file could not be read'))));
      worker.once('exit', () => {
        markExited();
        finish(() => reject(new FileError('That file could not be read')));
      });
    });

  return async (data) => {
    if (running >= MAX_CONCURRENT) {
      await new Promise<void>((resume) => waiting.push(resume));
    } else {
      running += 1;
    }
    try {
      return await run(data);
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        running -= 1;
      }
    }
  };
}
