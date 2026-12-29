import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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

it.skipIf(process.platform === 'win32')('logs a shutdown timeout and exits with code 1 for an unfinished request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-shutdown-'));
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../server/src/index.ts', import.meta.url))], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATA_DIR: dir,
      DATABASE_FILE: path.join(dir, 'test.db'),
      PORT: '0',
      HOST: '127.0.0.1',
      ERGO_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  const errors: string[] = [];
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  let request: http.ClientRequest | undefined;
  let requestStarted = false;
  stdout.on('line', (line) => {
    lines.push(line);
    const record = JSON.parse(line);
    if (record.event === 'server.listening') {
      request = http.request({
        host: '127.0.0.1',
        port: record.port,
        path: '/api/auth/register',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '100',
          Expect: '100-continue',
        },
      });
      request.on('error', () => {});
      request.once('continue', () => {
        requestStarted = true;
        // The server accepted the request headers, but its body remains unfinished.
        child.kill('SIGTERM');
      });
      request.flushHeaders();
    }
  });
  stderr.on('line', (line) => errors.push(line));
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 20_000);
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    expect(timedOut).toBe(false);
    expect(requestStarted).toBe(true);
    expect(result).toEqual({ code: 1, signal: null });
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
      level: 'info',
      event: 'server.shutdown',
      signal: 'SIGTERM',
    }));
    const event = errors.map((line) => JSON.parse(line)).find((record) => record.event === 'server.shutdown_timeout');
    expect(event).toMatchObject({ level: 'error', gracePeriodMs: 10_000 });
    expect(new Date(event.timestamp).toISOString()).toBe(event.timestamp);
  } finally {
    clearTimeout(timeout);
    request?.destroy();
    stdout.close();
    stderr.close();
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
