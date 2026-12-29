import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.each([
  { host: '127.0.0.1', expectedHosts: ['127.0.0.1'] },
  { host: '', expectedHosts: ['::', '0.0.0.0'] },
])('logs the listening socket and Ergo endpoint with HOST=$host', async ({ host, expectedHosts }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-startup-'));
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../server/src/index.ts', import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATA_DIR: dir,
      DATABASE_FILE: path.join(dir, 'test.db'),
      PORT: '0',
      HOST: host,
      ERGO_BASE_URL: 'https://ergo.example:8443/v1?private=example',
      ERGO_MODEL: 'test-model',
      ERGO_LOCATION: '',
      ERGO_REASONING_EFFORT: '',
      ERGO_TIMEOUT_MS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    lines.push(line);
    if (JSON.parse(line).event === 'ergo.enabled') child.kill('SIGTERM');
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 10_000);
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    expect(timedOut).toBe(false);
    if (process.platform !== 'win32') {
      expect(result).toEqual({ code: 0, signal: null });
    }
    const records = lines.map((line) => JSON.parse(line));
    const listening = records.find((record) => record.event === 'server.listening');
    expect(expectedHosts).toContain(listening.host);
    expect(listening.port).toBeGreaterThan(0);
    expect(listening.port).toBeLessThanOrEqual(65535);
    const event = records.find((record) => record.event === 'ergo.enabled');
    expect(event).toMatchObject({ level: 'info', model: 'test-model', host: 'ergo.example:8443' });
    expect(JSON.stringify(event)).not.toContain('private=example');
  } finally {
    clearTimeout(timeout);
    stdout.close();
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
