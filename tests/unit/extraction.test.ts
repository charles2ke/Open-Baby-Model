import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExtractor } from '../../server/src/lib/extraction.js';
import { FileError } from '../../server/src/lib/formats.js';

/** Stands in for the real worker, which the end-to-end tests run: it does what the first byte says. */
const WORKER = `
import { parentPort, workerData } from 'node:worker_threads';
const [action] = workerData;
if (action === 1) throw new Error('secret text');
if (action === 2) parentPort.postMessage({ error: 'Too many pages' });
if (action === 3) parentPort.postMessage({ error: null });
if (action === 4) setInterval(() => undefined, 1000);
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
  });

  it('stops a file that takes too long', async () => {
    await expect(createExtractor(200, url)(Uint8Array.of(4))).rejects.toThrow('took too long to read');
  });
});
