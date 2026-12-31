import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createExtractor } from '../../server/src/lib/extraction.js';
import { FileError, FileTooLargeError } from '../../server/src/lib/formats.js';

/** Stands in for the real worker, which the end-to-end tests run: it does what the first byte says. */
const WORKER = `
import { parentPort, workerData } from 'node:worker_threads';
const [action] = workerData.data;
if (action === 1) throw new Error('secret text');
if (action === 2) parentPort.postMessage({ error: 'Too many pages' });
if (action === 3) parentPort.postMessage({ error: null });
if (action === 4) setInterval(() => undefined, 1000);
if (action === 6) parentPort.postMessage({ error: 'too much text', tooLarge: true });
if (action === 0) {
  const started = Date.now();
  setTimeout(() => parentPort.postMessage({ text: started + ' ' + Date.now(), source: 'pdf' }), 100);
}
`;

describe('extraction worker', () => {
  let dir: string;
  let url: URL;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-worker-'));
    const file = path.join(dir, 'worker.mjs');
    fs.writeFileSync(file, WORKER);
    url = pathToFileURL(file);
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(() => vi.restoreAllMocks());

  it('reads at most two files at once', async () => {
    const extract = createExtractor(10_000, url);
    const results = await Promise.all(Array.from({ length: 5 }, () => extract(Uint8Array.of(0))));
    const runs = results.map(({ text }) => text.split(' ').map(Number) as [number, number]);
    for (const [start] of runs) {
      expect(runs.filter(([from, to]) => from <= start && start < to).length).toBeLessThanOrEqual(2);
    }
    expect((await extract(Uint8Array.of(0))).source).toBe('pdf');
  });

  it('reports failures without repeating what the file said', async () => {
    const extract = createExtractor(10_000, url);
    await expect(extract(Uint8Array.of(1))).rejects.toThrow(new FileError('That file could not be read'));
    await expect(extract(Uint8Array.of(2))).rejects.toThrow(new FileError('Too many pages'));
    await expect(extract(Uint8Array.of(3))).rejects.toThrow(new FileError('That file could not be read'));
    await expect(extract(Uint8Array.of(6))).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it('stops a file that takes too long', async () => {
    await expect(createExtractor(200, url)(Uint8Array.of(4))).rejects.toThrow('took too long to read');
  });

  it('retains slots until termination completes', async () => {
    const terminate = Worker.prototype.terminate;
    const workers: Worker[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (this: Worker) {
      workers.push(this);
      return terminate.call(this).then(async (code) => {
        await gate;
        return code;
      });
    });
    const extract = createExtractor(10_000, url);
    const results = Promise.all(Array.from({ length: 3 }, () => extract(Uint8Array.of(0))));
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spy).toHaveBeenCalledTimes(2);
    release();
    expect(await results).toHaveLength(3);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('does not release slots after termination fails until the workers exit', async () => {
    const terminate = Worker.prototype.terminate;
    const workers: Worker[] = [];
    const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (this: Worker) {
      workers.push(this);
      return Promise.reject(new Error('termination failed'));
    });
    const extract = createExtractor(100, url);
    const results = Promise.allSettled(Array.from({ length: 3 }, () => extract(Uint8Array.of(4))));
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    workers[0].emit('message', { text: 'late', source: 'pdf' });
    workers[0].emit('error', new Error('late'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spy).toHaveBeenCalledTimes(2);
    await Promise.all(workers.slice().map((worker) => terminate.call(worker)));
    await vi.waitFor(() => expect(workers).toHaveLength(3));
    await terminate.call(workers[2]);
    const settled = await results;
    expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(settled[0]).toMatchObject({ reason: { message: expect.stringContaining('took too long') } });
  });

  it('rejects if a worker exits without reporting a result', async () => {
    await expect(createExtractor(10_000, url)(Uint8Array.of(5))).rejects.toThrow('That file could not be read');
  });
});
