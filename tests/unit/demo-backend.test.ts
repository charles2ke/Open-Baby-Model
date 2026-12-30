import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server/src/app.js';
import type { AppConfig } from '../../server/src/lib/config.js';
import { generateDataKey } from '../../server/src/lib/crypto.js';
import { openDatabase } from '../../server/src/lib/db.js';
import { CATEGORIES as STORE_CATEGORIES, MAX_MODELS as STORE_MAX_MODELS, MAX_NOTES as STORE_MAX_NOTES } from '../../server/src/lib/store.js';
import {
  CATEGORIES,
  ITERATIONS,
  MAX_MODELS,
  MAX_NOTES,
  SAMPLE_EMAIL,
  SAMPLE_PASSWORD,
  createDemoBackend,
  memoryStorage,
  type DemoBackend,
  type DemoStorage,
} from '../../demo/backend.js';

const ADDRESS = 'visitor@example.com';
const PASSWORD = 'a-very-long-password';
const NEW_PASSWORD = 'another-long-password';
/** Fewer PBKDF2 iterations than the demo's own keep these tests fast. */
const FAST_ITERATIONS = 1_000;
const MiB = 1024 * 1024;

const BLOOD_PANEL =
  'Annual blood panel taken on 12 March 2024. HDL cholesterol was 62 mg/dL and LDL cholesterol was 98 mg/dL.';
const MORTGAGE = [
  'The mortgage on the apartment is fixed at 3.4 percent until 2031.',
  'The monthly repayment is 1450 EUR.',
  'The repayment is taken on the first day of each month.',
  'The mortgage was taken out with Harbour Bank in 2021.',
  'The original loan was 320000 EUR over 30 years.',
  'The outstanding balance in January 2025 was 291000 EUR.',
  'Overpayments of up to 10 percent a year are allowed without a fee.',
  'An overpayment of 5000 EUR was made in March 2024.',
  'The fixed rate ends in June 2031.',
  'After that the rate becomes variable.',
  'The apartment was valued at 410000 EUR in 2024.',
].join('\n');
const MESSAGE = [
  'From: Dr Smith <smith@clinic.example>',
  `To: ${ADDRESS}`,
  'Subject: =?ISO-8859-1?Q?Caf=E9?= and =?utf-8?B?Y2hvbGVzdGVyb2w=?= results',
  'Date: Tue, 12 Mar 2024 09:00:00 +0000',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('Your HDL cholesterol was 64 mg/dL at the follow-up visit.').toString('base64'),
].join('\r\n');

/** The server as it runs by default, whose limits the demo mirrors. */
function serverConfig(): AppConfig {
  return {
    dataDir: '/tmp/baby-model-test',
    databaseFile: ':memory:',
    masterKey: generateDataKey(),
    secureCookies: false,
    maxUploadBytes: 2 * MiB,
    maxFileBytes: 20 * MiB,
    extractTimeoutMs: 60_000,
    maxBackupBytes: 200 * MiB,
    sessionTtlMs: 60_000,
    maxTrainingWords: 100_000,
  };
}

type Method = 'GET' | 'POST' | 'DELETE' | 'PUT';

interface Call {
  /** A JSON body, or a string sent as one. */
  json?: unknown;
  /** Multipart text fields, which make the body a form. */
  fields?: Record<string, string>;
  /** Multipart files, under `file` unless named otherwise. */
  files?: Array<{ field?: string; name: string; content: string | Uint8Array }>;
  /** A CSRF token to send instead of the session's. */
  csrfToken?: string;
}

interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

interface Client {
  send(method: Method, path: string, call?: Call): Promise<Reply>;
}

/** Browsers send a form's text with CRLF line breaks. */
function browserLineBreaks(text: string): string {
  return text.replace(/\r?\n|\r/g, '\r\n');
}

/** The real server, called as the portal calls it: with its session cookie and CSRF token. */
function serverClient(): Client {
  const agent = request.agent(createApp({ config: serverConfig(), db: openDatabase(':memory:') }));
  let csrfToken = '';
  return {
    async send(method, path, call = {}) {
      const verb = method.toLowerCase() as 'get' | 'post' | 'delete' | 'put';
      let test = agent[verb](path).set('X-CSRF-Token', call.csrfToken ?? csrfToken);
      if (call.fields || call.files) {
        for (const [name, value] of Object.entries(call.fields ?? {})) {
          test = test.field(name, browserLineBreaks(value));
        }
        for (const file of call.files ?? []) {
          test = test.attach(file.field ?? 'file', Buffer.from(file.content), file.name);
        }
      } else if (typeof call.json === 'string') {
        test = test.set('Content-Type', 'application/json').send(call.json);
      } else if (call.json !== undefined) {
        test = test.send(call.json as object);
      }
      const response = await test;
      csrfToken = response.body?.csrfToken ?? csrfToken;
      return { status: response.status, body: response.body };
    },
  };
}

/** The demo backend, called as the portal calls it through `fetch`. */
function demoClient(storage: DemoStorage = memoryStorage()): Client & { backend: DemoBackend } {
  const backend = createDemoBackend({ storage, iterations: FAST_ITERATIONS });
  let csrfToken = '';
  return {
    backend,
    async send(method, path, call = {}) {
      const headers: Record<string, string> = { 'X-CSRF-Token': call.csrfToken ?? csrfToken };
      let body: FormData | string | undefined;
      if (call.fields || call.files) {
        body = new FormData();
        for (const [name, value] of Object.entries(call.fields ?? {})) {
          body.append(name, value);
        }
        for (const file of call.files ?? []) {
          body.append(file.field ?? 'file', new File([file.content], file.name));
        }
      } else if (call.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = typeof call.json === 'string' ? call.json : JSON.stringify(call.json);
      }
      const response = await backend.handle(path, { method, headers, body });
      const parsed = await response.json();
      csrfToken = parsed?.csrfToken ?? csrfToken;
      return { status: response.status, body: parsed };
    },
  };
}

/** A reply without what differs between any two runs: times, durations and tokens. */
function normalise(reply: Reply): Reply {
  return JSON.parse(JSON.stringify(reply), (key, value) => {
    if ((key === 'createdAt' || key === 'trainedAt') && typeof value === 'string') {
      return '<time>';
    }
    if (key === 'durationMs') {
      return 0;
    }
    return key === 'csrfToken' ? '<token>' : value;
  });
}

type Step = [status: number, method: Method, path: string, call?: Call];

/** Makes the same requests of the server and the demo, and expects the same replies with the given statuses. */
async function expectSameReplies(steps: Step[]): Promise<Reply[]> {
  const server = serverClient();
  const demo = demoClient();
  const replies: Reply[] = [];
  for (const [index, [status, method, path, call]] of steps.entries()) {
    const expected = normalise(await server.send(method, path, call));
    const actual = normalise(await demo.send(method, path, call));
    const step = `step ${index}: ${method} ${path}`;
    expect(expected.status, step).toBe(status);
    expect(actual, step).toEqual(expected);
    replies.push(actual);
  }
  return replies;
}

const registration: Call = { json: { email: ADDRESS, password: PASSWORD } };
const register: Step = [201, 'POST', '/api/auth/register', registration];

describe('demo backend', () => {
  it('uses the server categories and model limit', () => {
    expect(CATEGORIES).toEqual(STORE_CATEGORIES);
    expect(MAX_MODELS).toBe(STORE_MAX_MODELS);
    expect(MAX_NOTES).toBe(STORE_MAX_NOTES);
  });

  it('answers every route the server has as the server does', async () => {
    const app = createApp({ config: serverConfig(), db: openDatabase(':memory:') });
    const layers = (app.router as unknown as { stack: Array<{ route?: { path: string; methods: object } }> }).stack;
    const routes = layers.flatMap(({ route }) =>
      route?.path.startsWith('/api/')
        ? Object.keys(route.methods).map((method): Step => [0, method.toUpperCase() as Method, route.path])
        : [],
    );
    expect(routes).toHaveLength(43);
    const server = serverClient();
    const demo = demoClient();
    for (const [, method, path] of routes) {
      if (path === '/api/features') {
        // The one route meant to differ: it says what a page without a server cannot do.
        expect((await demo.send(method, path)).body).toEqual({ files: false, secondFactor: false, passkeys: false, backup: false });
        continue;
      }
      const url = path.replace(/:\w+/g, '1');
      expect(await demo.send(method, url), `${method} ${path}`).toEqual(await server.send(method, url));
    }
  });

  it('serves a visit as the server does', async () => {
    const replies = await expectSameReplies([
      [200, 'GET', '/api/health'],
      [200, 'GET', '/api/ergo'],
      [401, 'GET', '/api/auth/me'],
      [400, 'POST', '/api/auth/register', { json: { email: 'not-an-email', password: PASSWORD } }],
      [400, 'POST', '/api/auth/register', { json: { email: ADDRESS, password: 'too-short' } }],
      [201, 'POST', '/api/auth/register', { json: { email: 'Visitor@Example.com', password: PASSWORD } }],
      [409, 'POST', '/api/auth/register', { json: { email: ADDRESS, password: NEW_PASSWORD } }],
      [200, 'GET', '/api/auth/me'],
      [200, 'GET', '/api/documents'],
      [200, 'GET', '/api/skills'],
      [200, 'GET', '/api/integrations'],
      [403, 'POST', '/api/documents', { json: { title: 'x', category: 'health', content: 'y' }, csrfToken: 'wrong' }],
      [400, 'POST', '/api/documents', { json: { title: ' ', category: 'health', content: 'text' } }],
      [400, 'POST', '/api/documents', { json: { title: 'x', category: 'not-a-category', content: 'text' } }],
      [400, 'POST', '/api/documents', { json: '{ not json' }],
      [400, 'POST', '/api/documents', { json: '"a string"' }],
      [201, 'POST', '/api/documents', { json: { title: 'Blood panel', category: 'health', content: BLOOD_PANEL } }],
      [201, 'POST', '/api/documents', { fields: { category: 'finance' }, files: [{ name: 'mortgage.txt', content: MORTGAGE }] }],
      [201, 'POST', '/api/documents', { fields: { title: 'Payslip', category: 'finance', content: 'Net pay was 4200 EUR.\nThe bonus was paid in June.' } }],
      [415, 'POST', '/api/documents', { fields: { category: 'health' }, files: [{ name: 'scan.bin', content: new Uint8Array([0, 1, 2]) }] }],
      [415, 'POST', '/api/documents', { fields: { category: 'health' }, files: [{ name: 'empty.txt', content: '' }] }],
      [400, 'POST', '/api/documents', { fields: { category: 'health' } }],
      [200, 'GET', '/api/documents'],
      [200, 'GET', '/api/DOCUMENTS/'],
      [200, 'GET', '/api/documents/2'],
      [404, 'GET', '/api/documents/99'],
      [404, 'GET', '/api/documents/two'],
      [400, 'POST', '/api/ask', { json: { question: 'hi' } }],
      [200, 'POST', '/api/ask', { json: { question: 'What was my HDL cholesterol?' } }],
      [200, 'POST', '/api/ask', { json: { question: 'What is the monthly mortgage repayment?' } }],
      [200, 'POST', '/api/ask', { json: { question: 'Where did I go on holiday?' } }],
      [404, 'POST', '/api/ask', { json: { question: 'What was my HDL cholesterol?', modelId: 9 } }],
      [400, 'POST', '/api/models', { json: { name: '', categories: [] } }],
      [400, 'POST', '/api/models', { json: { name: 'Wide', categories: ['finance'], order: 6 } }],
      [201, 'POST', '/api/models', { json: { name: 'Money', categories: ['finance', 'health'], order: 4 } }],
      [201, 'POST', '/api/models', { json: { name: 'School', categories: ['education'] } }],
      [200, 'GET', '/api/models'],
      [409, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', modelId: 1 } }],
      [409, 'POST', '/api/models/1/predict', { json: { text: 'The monthly' } }],
      [422, 'POST', '/api/models/2/train'],
      [404, 'POST', '/api/models/9/train'],
      [200, 'POST', '/api/models/1/train'],
      [200, 'POST', '/api/models/1/predict', { json: { text: 'The monthly' } }],
      [400, 'POST', '/api/models/1/predict', { json: { text: 'x'.repeat(501) } }],
      [404, 'POST', '/api/models/9/predict', { json: { text: 'The monthly' } }],
      [200, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', modelId: 1 } }],
      [200, 'POST', '/api/ask', { json: { question: 'Which degree did I complete?', modelId: 1 } }],
      [201, 'POST', '/api/documents', { json: { title: 'Bonus', category: 'finance', content: 'A bonus of 900 EUR was paid in December.' } }],
      [200, 'GET', '/api/models/1'],
      [201, 'POST', '/api/integrations/email/import', { json: { content: MESSAGE } }],
      [201, 'POST', '/api/integrations/e%6Dail/import', { fields: { title: 'Clinic letter', category: 'other' }, files: [{ name: 'letter.eml', content: MESSAGE }] }],
      [404, 'POST', '/api/integrations/fax/import', { json: { content: MESSAGE } }],
      [422, 'POST', '/api/integrations/email/import', { json: { content: 'just some text' } }],
      [400, 'POST', '/api/integrations/email/import', { json: {} }],
      [400, 'POST', '/api/integrations/email/import', { json: { content: MESSAGE, category: 'nope' } }],
      [415, 'POST', '/api/integrations/bank-csv/import', { files: [{ name: 'export.csv', content: new Uint8Array([0, 1]) }] }],
      [200, 'DELETE', '/api/documents/2'],
      [404, 'DELETE', '/api/documents/2'],
      [200, 'GET', '/api/models/1'],
      [200, 'GET', '/api/account/export'],
      [200, 'DELETE', '/api/models/2'],
      [404, 'DELETE', '/api/models/2'],
      [200, 'GET', '/api/account/sessions'],
      [401, 'POST', '/api/auth/login', { json: { email: ADDRESS, password: 'wrong-password-123' } }],
      [401, 'POST', '/api/auth/login', { json: { email: 'nobody@example.com', password: PASSWORD } }],
      [400, 'POST', '/api/auth/login', { json: { email: ADDRESS } }],
      [200, 'POST', '/api/auth/login', { json: { email: 'VISITOR@example.com', password: PASSWORD } }],
      [200, 'GET', '/api/account/sessions'],
      [400, 'POST', '/api/account/password', { json: { currentPassword: PASSWORD, newPassword: 'too-short' } }],
      [403, 'POST', '/api/account/password', { json: { currentPassword: 'wrong-password-123', newPassword: NEW_PASSWORD } }],
      [400, 'POST', '/api/account/password', { json: { currentPassword: PASSWORD, newPassword: PASSWORD } }],
      [200, 'POST', '/api/account/password', { json: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } }],
      [200, 'GET', '/api/account/sessions'],
      [401, 'POST', '/api/auth/login', { json: { email: ADDRESS, password: PASSWORD } }],
      [200, 'POST', '/api/auth/login', { json: { email: ADDRESS, password: NEW_PASSWORD } }],
      [200, 'DELETE', '/api/account/sessions/others'],
      [200, 'GET', '/api/account/sessions'],
      [200, 'GET', '/api/documents'],
      [200, 'POST', '/api/auth/logout'],
      [401, 'GET', '/api/auth/me'],
      [401, 'POST', '/api/auth/logout'],
      [200, 'POST', '/api/auth/login', { json: { email: ADDRESS, password: NEW_PASSWORD } }],
      [404, 'GET', '/api/nothing-here'],
      [404, 'PUT', '/api/documents'],
      [200, 'DELETE', '/api/account'],
      [401, 'GET', '/api/auth/me'],
      [401, 'POST', '/api/auth/login', { json: { email: ADDRESS, password: NEW_PASSWORD } }],
    ]);
    const answers = replies.filter((reply) => typeof reply.body?.answer === 'string').map((reply) => reply.body.answer);
    expect(answers.join('\n')).toContain('HDL cholesterol was 62 mg/dL');
    const exported = replies.find((reply) => reply.body?.documents?.[0]?.content);
    expect(exported?.body.documents.map((document: { title: string }) => document.title)).toEqual([
      'Blood panel',
      'Payslip',
      'Bonus',
      'Email: Café and cholesterol results',
      'Clinic letter',
    ]);
    expect(exported?.body.documents[1].content).toBe('Net pay was 4200 EUR.\r\nThe bonus was paid in June.');
  });

  it('scopes, follows up, searches, reminds and keeps notes as the server does', async () => {
    const statement = 'Date,Description,Amount\n2025-01-02,Harbour Bank repayment,-1450\n2025-01-09,Net pay,4200';
    const letter = 'Passport issued 1 May 2020, expires 1 May 2030.\fThe passport number is held by the bank.';
    const replies = await expectSameReplies([
      register,
      [201, 'POST', '/api/documents', { json: { title: 'Blood panel', category: 'health', content: BLOOD_PANEL } }],
      [201, 'POST', '/api/documents', { json: { title: 'Mortgage', category: 'finance', content: MORTGAGE } }],
      [201, 'POST', '/api/documents', { json: { title: 'Passport', category: 'other', content: letter } }],
      [201, 'POST', '/api/documents', { fields: { category: 'finance' }, files: [{ name: 'statement.csv', content: statement }] }],
      [201, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'notes.md', content: '# Home\n\n- **Boiler** serviced in 2024.' }] }],
      [201, 'POST', '/api/documents', { json: { title: 'Mortgage again', category: 'finance', content: `${MORTGAGE}\nA fee was paid.` } }],
      [200, 'GET', '/api/documents'],
      [200, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', categories: ['health'] } }],
      [200, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', documentIds: [2] } }],
      [200, 'POST', '/api/ask', { json: { question: 'When does the passport expire?', documentIds: [1], categories: ['other'] } }],
      [404, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', documentIds: [2, 99] } }],
      [400, 'POST', '/api/ask', { json: { question: 'What is the monthly repayment?', documentIds: [] } }],
      [200, 'POST', '/api/ask', { json: { question: 'And when was that taken?', history: ['What was my HDL cholesterol?'] } }],
      [400, 'POST', '/api/ask', { json: { question: 'And when?', history: Array(6).fill('What was it?') } }],
      [201, 'POST', '/api/models', { json: { name: 'Money', categories: ['finance'] } }],
      [200, 'POST', '/api/models/1/train'],
      [200, 'POST', '/api/ask', { json: { question: 'What was my HDL cholesterol?', modelId: 1, documentIds: [1] } }],
      [200, 'POST', '/api/search', { json: { query: 'mortgage repayments' } }],
      [200, 'POST', '/api/search', { json: { query: 'passport', categories: ['other'] } }],
      [200, 'POST', '/api/search', { json: { query: '...' } }],
      [400, 'POST', '/api/search', { json: { query: 'x' } }],
      [404, 'POST', '/api/search', { json: { query: 'passport', documentIds: [99] } }],
      [200, 'GET', '/api/reminders'],
      [201, 'POST', '/api/notes', { json: { title: 'Briefing', questions: ['What was my HDL cholesterol?', 'Where did I go on holiday?'] } }],
      [201, 'POST', '/api/notes', { json: { title: 'Home', questions: ['When was the boiler serviced?'] } }],
      [422, 'POST', '/api/notes', { json: { title: 'Nothing', questions: ['Where did I go on holiday?'] } }],
      [400, 'POST', '/api/notes', { json: { title: '', questions: [] } }],
      [404, 'POST', '/api/notes', { json: { title: 'Gone', questions: ['What was it?'], documentIds: [99] } }],
      [200, 'GET', '/api/notes'],
      [200, 'GET', '/api/account/export'],
      [200, 'DELETE', '/api/documents/1'],
      [200, 'GET', '/api/notes'],
      [200, 'DELETE', '/api/notes/2'],
      [404, 'DELETE', '/api/notes/2'],
      [404, 'DELETE', '/api/notes/two'],
      [200, 'GET', '/api/account/security'],
      [415, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'x.bin', content: new Uint8Array(3 * MiB) }] }],
    ]);
    const of = (index: number) => replies[index]?.body;
    expect(of(6).duplicates).toEqual([{ id: 2, title: 'Mortgage', identical: false }]);
    expect(of(8).grounded).toBe(false);
    expect(of(9).citations.map((citation: { documentId: number }) => citation.documentId)).toEqual([2]);
    expect(of(10).citations[0]).toMatchObject({ documentId: 3, page: 1 });
    expect(of(13)).toMatchObject({ grounded: true, followUpTo: 'What was my HDL cholesterol?' });
    expect(of(17).grounded).toBe(false);
    expect(of(23).reminders[0]).toMatchObject({ date: '2030-05-01', page: 1 });
    expect(of(31)).toMatchObject({ ok: true, deletedNotes: 1 });
  });

  it('says what it leaves to the server', async () => {
    const demo = demoClient();
    await demo.send('POST', '/api/auth/register', registration);
    const pdf = await demo.send('POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'a.pdf', content: '%PDF-1.7' }] });
    expect(pdf.status).toBe(415);
    expect(pdf.body.error).toContain('demo only reads text');
    expect((await demo.send('POST', '/api/account/backup', { json: {} })).status).toBe(501);
  });

  it('limits uploads and accounts as the server does', async () => {
    const amplifiedCsv = `${'A'.repeat(4096)},B\n${Array(513).fill('x,y').join('\n')}`;
    await expectSameReplies([
      register,
      [201, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'limit.txt', content: 'abc '.repeat(MiB / 2) }] }],
      [413, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'over.txt', content: 'abc '.repeat(MiB / 2) + 'd' }] }],
      [413, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'amplified.csv', content: amplifiedCsv }] }],
      [201, 'POST', '/api/documents', { fields: { title: 'Field', category: 'other', content: 'abc '.repeat(MiB / 4).slice(1) } }],
      [413, 'POST', '/api/documents', { fields: { title: 'Field', category: 'other', content: 'abc '.repeat(MiB / 4) } }],
      [413, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ field: 'attachment', name: 'a.txt', content: 'text' }] }],
      [413, 'POST', '/api/documents', { fields: { category: 'other' }, files: [{ name: 'a.txt', content: 'one' }, { name: 'b.txt', content: 'two' }] }],
      [413, 'POST', '/api/integrations/email/import', { files: [{ name: 'over.eml', content: 'a'.repeat(2 * MiB + 1) }] }],
      [400, 'POST', '/api/documents', { json: { title: 'Large', category: 'other', content: 'abc '.repeat(MiB / 2) } }],
      ...Array.from({ length: MAX_MODELS }, (_, index): Step => [
        201,
        'POST',
        '/api/models',
        { json: { name: `Model ${index + 1}`, categories: ['other'] } },
      ]),
      [422, 'POST', '/api/models', { json: { name: 'One too many', categories: ['other'] } }],
    ]);
  }, 30_000);

  it('refuses requests it cannot read as the server does', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expectSameReplies([[400, 'GET', '/api/documents/%E0%A4%A']]);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it('keeps vaults encrypted in the tab storage and derives keys as recommended', async () => {
    const storage = memoryStorage();
    const backend = createDemoBackend({ storage });
    const registered = await backend.handle('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADDRESS, password: PASSWORD }),
    });
    const { csrfToken } = await registered.json();
    const added = await backend.handle('/api/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ title: 'Blood panel', category: 'health', content: BLOOD_PANEL }),
    });
    expect(added.status).toBe(201);
    const saved = storage.getItem('baby-model-demo') ?? '';
    expect(JSON.parse(saved).accounts[0].iterations).toBe(ITERATIONS);
    for (const secret of ['Blood panel', 'cholesterol', PASSWORD]) {
      expect(saved).not.toContain(secret);
    }
  });

  it('signs out when the page reloads and opens the vault again at sign-in', async () => {
    const storage = memoryStorage();
    const first = demoClient(storage);
    await first.send('POST', '/api/auth/register', registration);
    await first.send('POST', '/api/documents', { json: { title: 'Blood panel', category: 'health', content: BLOOD_PANEL } });
    const reloaded = demoClient(storage);
    expect((await reloaded.send('GET', '/api/auth/me')).status).toBe(401);
    expect((await reloaded.send('POST', '/api/auth/login', { json: { email: ADDRESS, password: PASSWORD } })).status).toBe(200);
    expect((await reloaded.send('GET', '/api/documents')).body.documents).toMatchObject([{ id: 1, title: 'Blood panel' }]);
  });

  it('starts afresh when the tab storage holds something else', async () => {
    const storage = memoryStorage();
    storage.setItem('baby-model-demo', '{ not json');
    expect((await demoClient(storage).send('POST', '/api/auth/register', registration)).status).toBe(201);
    storage.setItem('baby-model-demo', JSON.stringify({ version: 2, accounts: [] }));
    expect((await demoClient(storage).send('POST', '/api/auth/register', registration)).status).toBe(201);
  });

  it('refuses changes the tab has no room for and keeps the vault as it was', async () => {
    const items = memoryStorage();
    let full = false;
    const storage: DemoStorage = {
      getItem: (key) => items.getItem(key),
      setItem: (key, value) => {
        if (full) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        items.setItem(key, value);
      },
    };
    const demo = demoClient(storage);
    await demo.send('POST', '/api/auth/register', registration);
    await demo.send('POST', '/api/documents', { json: { title: 'Blood panel', category: 'health', content: BLOOD_PANEL } });
    full = true;
    expect(await demo.send('POST', '/api/documents', { json: { title: 'Payslip', category: 'finance', content: 'Net pay was 4200 EUR.' } })).toEqual({
      status: 507,
      body: { error: "This tab's storage is full. Delete a document or a model, then try again." },
    });
    expect((await demo.send('GET', '/api/documents')).body.documents).toMatchObject([{ title: 'Blood panel' }]);
  });

  it('answers requests one at a time so that none overwrites another', async () => {
    const demo = demoClient();
    await demo.send('POST', '/api/auth/register', registration);
    const added = await Promise.all(
      ['One', 'Two', 'Three'].map((title) =>
        demo.send('POST', '/api/documents', { json: { title, category: 'other', content: `${title} is a document.` } }),
      ),
    );
    expect(added.map((reply) => reply.body.document.id)).toEqual([1, 2, 3]);
    expect((await demo.send('GET', '/api/documents')).body.documents).toHaveLength(3);
  });

  it('reserves the sample email and keeps its password usable after sign-out and reload', async () => {
    const storage = memoryStorage();
    const demo = demoClient(storage);
    expect(await demo.send('POST', '/api/auth/register', { json: { email: 'SAMPLE@example.com', password: NEW_PASSWORD } })).toEqual({
      status: 409,
      body: { error: 'This email is reserved for the sample vault' },
    });
    await demo.backend.ensureSample();
    expect((await demo.send('POST', '/api/auth/login', { json: { email: SAMPLE_EMAIL, password: SAMPLE_PASSWORD } })).status).toBe(200);
    await demo.send('POST', '/api/documents', { json: { title: 'Kept', category: 'other', content: 'Keep this document.' } });
    expect(await demo.send('POST', '/api/account/password', { json: { currentPassword: SAMPLE_PASSWORD, newPassword: NEW_PASSWORD } })).toEqual({
      status: 403,
      body: { error: 'The sample vault password cannot be changed' },
    });
    expect((await demo.send('POST', '/api/auth/logout')).status).toBe(200);
    const reloaded = demoClient(storage);
    await reloaded.backend.ensureSample();
    expect((await reloaded.send('POST', '/api/auth/login', { json: { email: SAMPLE_EMAIL, password: SAMPLE_PASSWORD } })).status).toBe(200);
    expect((await reloaded.send('GET', '/api/documents')).body.documents).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Kept' })]));
  });

  it('preserves a conflicting older account and allows recovery through export and deletion', async () => {
    const storage = memoryStorage();
    const original = demoClient(storage);
    await original.send('POST', '/api/auth/register', registration);
    await original.send('POST', '/api/documents', { json: { title: 'Personal', category: 'other', content: 'Personal document.' } });
    await original.send('POST', '/api/account/password', { json: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } });
    const saved = JSON.parse(storage.getItem('baby-model-demo')!);
    saved.accounts[0].email = SAMPLE_EMAIL;
    storage.setItem('baby-model-demo', JSON.stringify(saved));
    const before = storage.getItem('baby-model-demo');
    const demo = demoClient(storage);
    await expect(demo.backend.ensureSample()).rejects.toThrow('Sign in with its password, export any documents you want to keep, and delete the account');
    expect(storage.getItem('baby-model-demo')).toBe(before);
    expect((await demo.send('POST', '/api/auth/login', { json: { email: SAMPLE_EMAIL, password: NEW_PASSWORD } })).status).toBe(200);
    expect((await demo.send('GET', '/api/account/export')).body.documents).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Personal' })]));
    expect((await demo.send('DELETE', '/api/account')).status).toBe(200);
    await demo.backend.ensureSample();
    expect((await demo.send('POST', '/api/auth/login', { json: { email: SAMPLE_EMAIL, password: SAMPLE_PASSWORD } })).status).toBe(200);
  });

  it('opens a sample vault that answers from its documents and its trained model', async () => {
    const demo = demoClient();
    await demo.backend.ensureSample();
    await demo.backend.ensureSample();
    expect((await demo.send('POST', '/api/auth/login', { json: { email: SAMPLE_EMAIL, password: SAMPLE_PASSWORD } })).status).toBe(200);
    expect((await demo.send('GET', '/api/documents')).body.documents.map((document: { title: string }) => document.title)).toEqual([
      'MSc transcript',
      'Payslip March',
      'Mortgage notes',
      'Vaccination record',
      'Annual blood panel 2024',
    ]);
    expect((await demo.send('GET', '/api/models')).body.models).toMatchObject([
      { id: 1, name: 'Money', categories: ['finance'], status: 'trained', trainedDocuments: 2 },
    ]);
    const asked = await demo.send('POST', '/api/ask', { json: { question: 'What was my HDL cholesterol?' } });
    expect(asked.body.answer).toContain('HDL cholesterol was 62 mg/dL');
    const modelled = await demo.send('POST', '/api/ask', { json: { question: 'What is the monthly repayment?', modelId: 1 } });
    expect(modelled.body).toMatchObject({ grounded: true, model: { id: 1, name: 'Money' } });
    expect(modelled.body.answer).toContain('1450 EUR');
  });
});
