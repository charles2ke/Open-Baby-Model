import { beforeEach, describe, expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({
  data: Uint8Array.of(1, 2, 3),
  maxOutputBytes: 123,
  extractText: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('node:worker_threads', () => ({
  parentPort: { postMessage: worker.postMessage },
  workerData: { data: worker.data, maxOutputBytes: worker.maxOutputBytes },
}));

vi.mock('../../server/src/lib/extract.js', () => ({
  extractText: worker.extractText,
}));

beforeEach(() => {
  vi.resetModules();
  worker.extractText.mockReset();
  worker.postMessage.mockReset();
});

async function runWorker(error: unknown): Promise<void> {
  worker.extractText.mockRejectedValueOnce(error);
  await import('../../server/src/lib/extract-worker.js');
  expect(worker.extractText).toHaveBeenCalledOnce();
  expect(worker.extractText).toHaveBeenCalledWith(worker.data, worker.maxOutputBytes);
}

describe('real extraction worker error reporting', () => {
  it('sends the actionable message for a FileError', async () => {
    const { FileError } = await import('../../server/src/lib/formats.js');
    await runWorker(new FileError('Too many pages'));
    expect(worker.postMessage).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledWith({ error: 'Too many pages', tooLarge: false });
  });

  it('marks a FileTooLargeError while preserving its message', async () => {
    const { FileTooLargeError } = await import('../../server/src/lib/formats.js');
    const error = new FileTooLargeError();
    await runWorker(error);
    expect(worker.postMessage).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledWith({ error: error.message, tooLarge: true });
  });

  it('hides unexpected exception details', async () => {
    await runWorker(new Error('private file content'));
    expect(worker.postMessage).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledWith({ error: null, tooLarge: false });
  });
});
