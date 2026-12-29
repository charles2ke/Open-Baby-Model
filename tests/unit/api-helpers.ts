import type { Express } from 'express';
import request from 'supertest';
import { generateDataKey } from '../../server/src/lib/crypto.js';
import type { AppConfig } from '../../server/src/lib/config.js';

export const PASSWORD = 'a-very-long-password';

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    dataDir: '/tmp/baby-model-test',
    databaseFile: ':memory:',
    masterKey: generateDataKey(),
    secureCookies: false,
    maxUploadBytes: 64 * 1024,
    maxFileBytes: 1024 * 1024,
    extractTimeoutMs: 60_000,
    maxBackupBytes: 1024 * 1024,
    sessionTtlMs: 60_000,
    maxTrainingWords: 10_000,
    ...overrides,
  };
}

export interface Session {
  cookie: string;
  csrfToken: string;
}

/** The session a response issued, through its cookie and CSRF token. */
export function sessionFrom(response: request.Response): Session {
  return {
    cookie: (response.headers['set-cookie'] as unknown as string[])[0].split(';')[0],
    csrfToken: response.body.csrfToken,
  };
}

export async function register(app: Express, email: string): Promise<Session> {
  return sessionFrom(
    await request(app).post('/api/auth/register').send({ email, password: PASSWORD }).expect(201),
  );
}

export async function login(app: Express, email: string, password = PASSWORD): Promise<Session> {
  return sessionFrom(
    await request(app).post('/api/auth/login').send({ email, password }).expect(200),
  );
}

export function authed(app: Express, method: 'get' | 'post' | 'delete', url: string, session: Session) {
  return request(app)[method](url).set('Cookie', session.cookie).set('X-CSRF-Token', session.csrfToken);
}
