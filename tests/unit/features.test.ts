import Database from 'better-sqlite3';
import type { Express } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server/src/app.js';
import { openBackup, sealBackup, type BackupContent } from '../../server/src/lib/backup.js';
import { openDatabase, type Db } from '../../server/src/lib/db.js';
import { extractText } from '../../server/src/lib/extract.js';
import { NO_ANSWER, NO_SCOPED_ANSWER, NO_SCOPED_MODEL_ANSWER } from '../../server/src/lib/model.js';
import { MAX_NOTES, type Store } from '../../server/src/lib/store.js';
import { followUpChunks, resolveFollowUp } from '../../server/src/lib/conversation.js';
import { searchChunks } from '../../server/src/lib/search.js';
import { chunkText } from '../../server/src/lib/text.js';
import { findDuplicates } from '../../server/src/lib/similarity.js';
import { sampleDocx, sampleImage, samplePdf } from '../sample-files.js';
import { authed, register, testConfig, type Session } from './api-helpers.js';

const PASSPHRASE = 'correct horse battery';

describe('files, search, notes and backups', () => {
  let app: Express;
  let db: Db;
  let ada: Session;
  let eve: Session;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    // Read in this process: the end-to-end tests cover the worker thread.
    app = createApp({ config: testConfig(), db, extract: extractText });
    ada = await register(app, 'ada@example.com');
    eve = await register(app, 'eve@example.com');
  });

  const upload = (name: string, data: Buffer, category = 'finance', session = ada) =>
    authed(app, 'post', '/api/documents', session).field('category', category).attach('file', data, name);

  async function add(title: string, category: string, content: string, session = ada): Promise<number> {
    const response = await authed(app, 'post', '/api/documents', session).send({ title, category, content }).expect(201);
    return response.body.document.id;
  }

  const ask = async (body: object, session = ada) => (await authed(app, 'post', '/api/ask', session).send(body).expect(200)).body;

  describe('files', () => {
    it('imports a PDF, a Word document and a scan, encrypts their text and cites them', async () => {
      const pdf = samplePdf([['This policy covers the house.'], ['The annual premium is 240 pounds.']]);
      const added = await upload('policy.pdf', pdf).expect(201);
      expect(added.body.document).toMatchObject({ title: 'policy.pdf', source: 'pdf' });
      await upload('contract.docx', sampleDocx(['The notice period is three months.']), 'professional').expect(201);
      await upload('scan.png', sampleImage(['Tetanus booster given in 2021.']), 'health').expect(201);

      const premium = await ask({ question: 'What is the annual premium?' });
      expect(premium.answer).toContain('240 pounds');
      expect(premium.citations[0]).toMatchObject({ documentTitle: 'policy.pdf', page: 2 });
      const notice = await ask({ question: 'What is the notice period?' });
      expect(notice.citations[0]).toMatchObject({ documentTitle: 'contract.docx', position: 0 });
      const tetanus = await ask({ question: 'When was the tetanus booster given?' });
      expect(tetanus.answer).toContain('2021');

      const stored = JSON.stringify([
        db.prepare('SELECT * FROM documents').all(),
        db.prepare('SELECT * FROM chunks').all(),
      ]);
      for (const word of ['premium', 'notice', 'Tetanus']) {
        expect(stored).not.toContain(word);
      }
    }, 60_000);

    it('refuses what it cannot read, and says what it can', async () => {
      const other = await upload('photo.gif', Buffer.from('GIF89a\u0000\u0001', 'latin1')).expect(415);
      expect(other.body.error).toMatch(/PDF/);
      await upload('policy.pdf', samplePdf([['x']]), 'nonsense').expect(400);
      await upload('broken.pdf', Buffer.from('%PDF-1.7')).expect(422);
      await upload('huge.txt', Buffer.alloc(65 * 1024, 'a')).expect(413);
      const long = samplePdf(Array.from({ length: 40 }, () => Array(40).fill('word '.repeat(12))));
      expect((await upload('long.pdf', long).expect(413)).body.error).toContain('too much text');
    });

    it('does not store a file whose owner erased the account while it was read', async () => {
      const slow = createApp({
        config: testConfig(),
        db: openDatabase(':memory:'),
        extract: async () => {
          await authed(slow, 'delete', '/api/account', owner).expect(200);
          return { text: 'late', source: 'pdf' };
        },
      });
      const owner = await register(slow, 'gone@example.com');
      await authed(slow, 'post', '/api/documents', owner)
        .field('category', 'finance')
        .attach('file', samplePdf([['x']]), 'x.pdf')
        .expect(401);
    });

    it('does not store a file if its session is revoked while it is read', async () => {
      let sessionToken = '';
      const slow = createApp({
        config: testConfig(),
        db: openDatabase(':memory:'),
        extract: async () => {
          const { store } = slow.locals as { store: Store };
          store.deleteSession(sessionToken);
          return { text: 'late', source: 'pdf' };
        },
      });
      const owner = await register(slow, 'revoked@example.com');
      sessionToken = owner.cookie.slice(owner.cookie.indexOf('=') + 1);
      await authed(slow, 'post', '/api/documents', owner)
        .field('category', 'finance')
        .attach('file', samplePdf([['x']]), 'x.pdf')
        .expect(401);
      const { db: slowDb } = slow.locals as { db: Db };
      expect(slowDb.prepare('SELECT COUNT(*) AS count FROM documents').get()).toEqual({ count: 0 });
    });

    it('reports earlier versions of a document to its owner only', async () => {
      const statement = 'On 1 May the water bill of 30 pounds was paid. On 2 May the rent of 900 pounds was paid.';
      const id = await add('May', 'finance', statement);
      const again = await authed(app, 'post', '/api/documents', ada).send({ title: 'May again', category: 'finance', content: statement });
      expect(again.body.duplicates).toEqual([{ id, title: 'May', identical: true }]);
      const longer = await upload('june.md', Buffer.from(`${statement} On 3 June the gas bill was paid.`)).expect(201);
      expect(longer.body.document.source).toBe('markdown');
      expect(longer.body.duplicates).toContainEqual({ id, title: 'May', identical: false });
      const others = await authed(app, 'post', '/api/documents', eve).send({ title: 'x', category: 'finance', content: statement });
      expect(others.body).not.toHaveProperty('duplicates');
    });
  });

  describe('scope and follow-ups', () => {
    it('never cites a document outside the selection, and refuses instead', async () => {
      const home = await add('Home', 'finance', 'The home insurance premium is 240 pounds.');
      const car = await add('Car', 'professional', 'The car insurance premium is 310 pounds.');
      const question = 'What is the insurance premium?';
      const cited = async (scope: object) =>
        (await ask({ question, ...scope })).citations.map((citation: { documentId: number }) => citation.documentId);
      expect((await cited({})).sort()).toEqual([home, car]);
      expect(await cited({ documentIds: [home] })).toEqual([home]);
      expect(await cited({ categories: ['professional'] })).toEqual([car]);
      expect((await cited({ documentIds: [home], categories: ['professional'] })).sort()).toEqual([home, car]);

      const refused = await ask({ question: 'What is the car premium for the car?', categories: ['health'] });
      expect(refused).toMatchObject({ grounded: false, answer: NO_SCOPED_ANSWER, citations: [] });
      await authed(app, 'post', '/api/ask', eve).send({ question, documentIds: [home] }).expect(404);
      await authed(app, 'post', '/api/ask', ada).send({ question, documentIds: [home, 999] }).expect(404);

      const { model } = (await authed(app, 'post', '/api/models', ada).send({ name: 'Cars', categories: ['professional'] })).body;
      await authed(app, 'post', `/api/models/${model.id}/train`, ada).expect(200);
      const outside = await ask({ question, modelId: model.id, documentIds: [home] });
      expect(outside).toMatchObject({ grounded: false, answer: NO_SCOPED_MODEL_ANSWER });
    });

    it('reads a follow-up with the question before it, and still refuses', async () => {
      await add('Loan', 'finance', 'The mortgage with Harbour Bank has a rate of 4.1 percent. The mortgage ends in March 2041.');
      const history = ['What is the rate of the mortgage?'];
      const answer = await ask({ question: 'And when does it end?', history });
      expect(answer).toMatchObject({ grounded: true, followUpTo: history[0] });
      expect(answer.answer).toContain('March 2041');
      expect(await ask({ question: 'What is its insurance excess?', history })).toMatchObject({
        grounded: false, answer: NO_ANSWER,
      });
    });
  });

  it('sends Amazon Ergo the questions a follow-up refers to, and says so', async () => {
    const sent: string[] = [];
    const withErgo = createApp({
      config: testConfig({ ergo: { baseUrl: 'https://ergo.example/v1', model: 'ergo', reasoningEffort: 'low', timeoutMs: 1000 } }),
      db: openDatabase(':memory:'),
      fetch: async (_url, init) => {
        sent.push(String(init?.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'It ends in March 2041 [1].' } }] }));
      },
    });
    const session = await register(withErgo, 'ada@example.com');
    const send = (url: string, body: object) => authed(withErgo, 'post', url, session).send(body);
    await send('/api/documents', { title: 'Loan', category: 'finance', content: 'The mortgage ends in March 2041.' }).expect(201);
    const history = ['What is the rate of the mortgage?'];
    const { body } = await send('/api/ask', { question: 'And when does it end?', history }).expect(200);
    expect(body).toMatchObject({ answer: 'It ends in March 2041 [1].', followUpTo: history[0] });
    expect(sent[0]).toContain(history[0]);
    await send('/api/ask', { question: 'When does the mortgage end?', history }).expect(200);
    expect(sent[1]).not.toContain(history[0]);
  });

  it.each(['session', 'account'] as const)(
    'does not return an Ergo answer if the initiating %s is revoked while it is generated',
    async (invalidated) => {
      const slowDb = openDatabase(':memory:');
      let sessionToken = '';
      let userId = 0;
      const withErgo = createApp({
        config: testConfig({ ergo: { baseUrl: 'https://ergo.example/v1', model: 'ergo', reasoningEffort: 'low', timeoutMs: 1000 } }),
        db: slowDb,
        fetch: async () => {
          const { store } = withErgo.locals as { store: Store };
          if (invalidated === 'session') {
            store.deleteSession(sessionToken);
          } else {
            store.deleteAccount(userId);
          }
          return new Response(JSON.stringify({ choices: [{ message: { content: 'It ends in March 2041 [1].' } }] }));
        },
      });
      const owner = await register(withErgo, 'revoked@example.com');
      sessionToken = owner.cookie.slice(owner.cookie.indexOf('=') + 1);
      userId = (withErgo.locals as { store: Store }).store.authenticate('revoked@example.com', 'a-very-long-password')!.id;
      await authed(withErgo, 'post', '/api/documents', owner)
        .send({ title: 'Loan', category: 'finance', content: 'The mortgage ends in March 2041.' }).expect(201);
      const response = await authed(withErgo, 'post', '/api/ask', owner)
        .send({ question: 'When does the mortgage end?' }).expect(401);
      expect(response.body).toEqual({ error: 'Authentication required' });
      expect(slowDb.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'model.ask'").get())
        .toEqual({ count: 0 });
      slowDb.close();
    },
  );

  it('searches inside the documents of their owner', async () => {
    const id = await add('Visit', 'health', 'The doctor prescribed iron tablets. Rest was advised.');
    await add('Bank', 'finance', 'The tablet computer cost 300 pounds.');
    const search = (body: object, session = ada) => authed(app, 'post', '/api/search', session).send(body);
    const { results, total } = (await search({ query: 'IRON tablet' }).expect(200)).body;
    expect(total).toBe(1);
    expect(results[0]).toMatchObject({ documentId: id, excerpt: 'The doctor prescribed iron tablets.' });
    expect(results[0].matches.map(([from, to]: [number, number]) => results[0].excerpt.slice(from, to))).toEqual(['iron', 'tablets']);
    await add('Boiler', 'other', 'The boiler is new. The boiler was serviced. No leaks were found. The boiler warranty has ended.');
    expect((await search({ query: 'boiler' })).body.results[0].excerpt).toBe(
      'The boiler is new. The boiler was serviced. [...] The boiler warranty has ended.',
    );
    expect((await search({ query: 'tablet', categories: ['finance'] })).body.total).toBe(1);
    expect((await search({ query: '!!!' })).body).toEqual({ results: [], total: 0 });
    expect((await search({ query: 'tablet' }, eve)).body.total).toBe(0);
    await search({ query: 'tablet', documentIds: [id] }, eve).expect(404);
    await search({ query: 'x' }).expect(400);
  });

  it('lists the dates to act on, earliest first', async () => {
    await add(
      'Papers',
      'professional',
      'The passport was issued on 1 May 2020 and expires on 1 May 2030. The certificate is valid until February 2028. ' +
        'Payment is due 15/06/2027. The licence must be renewed by 03/04/2027. Insurance expiry: 2027-12-31. ' +
        'The lease ends on March 5, 2029. The visa expires on 31 February 2028. The course ended in May 2019. ' +
        'On 4 July 2026 the policy was renewed. A legacy archive expires in February 0999. ' +
        'The leap licence expires on 29 February 2028. The invalid leap licence expires on 29 February 2027.',
    );
    const { reminders } = (await authed(app, 'get', '/api/reminders', ada).expect(200)).body;
    expect(reminders.map(({ date }: { date: string }) => date)).toEqual([
      '2026-07-04', '2027-03-04', '2027-06-15', '2027-12-31', '2028-02', '2028-02-29', '2029-03-05', '2030-05-01',
    ]);
    expect((await authed(app, 'get', '/api/reminders', eve)).body.reminders).toEqual([]);
  });

  describe('notes', () => {
    it('saves answers quoted from the documents, encrypted, for their owner', async () => {
      const id = await add('Home', 'finance', 'The home insurance premium is 240 pounds.');
      const save = (body: object, session = ada) => authed(app, 'post', '/api/notes', session).send(body);
      const body = { title: 'Briefing', questions: ['What is the insurance premium?', 'What is the blood type?'] };
      const { note } = (await save({ ...body, answer: 'invented' }).expect(201)).body;
      expect(note.entries[0]).toMatchObject({ grounded: true, citations: [{ documentId: id }] });
      expect(note.entries[1]).toMatchObject({ grounded: false, citations: [] });
      expect(JSON.stringify(note)).not.toContain('invented');
      expect(JSON.stringify(db.prepare('SELECT * FROM notes').all())).not.toContain('premium');

      await save({ title: 'x', questions: [] }).expect(400);
      await save({ title: 'x', questions: ['What is the blood type?'] }).expect(422);
      await save({ ...body, documentIds: [id] }, eve).expect(404);
      expect((await authed(app, 'get', '/api/notes', eve)).body.notes).toEqual([]);
      await authed(app, 'delete', `/api/notes/${note.id}`, eve).expect(404);
      await authed(app, 'delete', '/api/notes/x', ada).expect(404);
      await authed(app, 'delete', `/api/notes/${note.id}`, ada).expect(200);

      // A note quotes its documents, so deleting one deletes the note too.
      await save(body).expect(201);
      const deleted = await authed(app, 'delete', `/api/documents/${id}`, ada).expect(200);
      expect(deleted.body.deletedNotes).toBe(1);
      expect((await authed(app, 'get', '/api/notes', ada)).body.notes).toEqual([]);
    });

    it('limits how many notes an account keeps', async () => {
      await add('Home', 'finance', 'The home insurance premium is 240 pounds.');
      const body = { title: 'x', questions: ['What is the insurance premium?'] };
      await authed(app, 'post', '/api/notes', ada).send(body).expect(201);
      const copy = db.prepare('INSERT INTO notes (user_id, content_encrypted, created_at) SELECT user_id, content_encrypted, created_at FROM notes LIMIT 1');
      for (let index = 1; index < MAX_NOTES; index += 1) {
        copy.run();
      }
      await authed(app, 'post', '/api/notes', ada).send(body).expect(422);
    });
  });

  describe('backups', () => {
    const binary = (response: request.Response, done: (error: Error | null, body: Buffer) => void): void => {
      const parts: Buffer[] = [];
      response.on('data', (part: Buffer) => parts.push(part));
      response.on('end', () => done(null, Buffer.concat(parts)));
    };

    const backUp = (session = ada, passphrase = PASSPHRASE) =>
      authed(app, 'post', '/api/account/backup', session).send({ passphrase }).buffer(true).parse(binary as never);

    const restore = (target: Express, session: Session, file: Buffer, passphrase = PASSPHRASE) =>
      authed(target, 'post', '/api/account/restore', session).field('passphrase', passphrase).attach('file', file, 'x.bmbackup');

    it('restores documents, models, notes and citations into a fresh server with another master key', async () => {
      await add('Older', 'finance', 'The car insurance premium is 310 pounds.');
      await upload('policy.pdf', samplePdf([['This policy covers the house.'], ['The annual premium is 240 pounds.']])).expect(201);
      const { model } = (await authed(app, 'post', '/api/models', ada).send({ name: 'Money', categories: ['finance'] })).body;
      await authed(app, 'post', `/api/models/${model.id}/train`, ada).expect(200);
      await authed(app, 'post', '/api/models', ada).send({ name: 'Untrained', categories: ['health'] }).expect(201);
      const question = 'What is the annual premium?';
      await authed(app, 'post', '/api/notes', ada).send({ title: 'Briefing', questions: [question] }).expect(201);
      const file = (await backUp().expect(200)).body as Buffer;
      expect(file.includes('premium')).toBe(false);

      const fresh = createApp({ config: testConfig(), db: openDatabase(':memory:') });
      const first = await register(fresh, 'someone@example.com');
      await authed(fresh, 'post', '/api/documents', first).send({ title: 'Theirs', category: 'health', content: 'Other text.' });
      const session = await register(fresh, 'ada@example.com');
      const restored = await restore(fresh, session, file).expect(201);
      expect(restored.body).toEqual({ restored: { documents: 2, models: 2, notes: 1 } });

      const get = async (target: Express, url: string, who: Session) => (await authed(target, 'get', url, who).expect(200)).body;
      const { documents } = await get(fresh, '/api/documents', session);
      const policy = documents.find(({ title }: { title: string }) => title === 'policy.pdf');
      expect(policy.source).toBe('pdf');
      const { notes } = await get(fresh, '/api/notes', session);
      expect(notes[0].entries[0].citations[0]).toMatchObject({ documentId: policy.id, page: 2 });
      const { models } = await get(fresh, '/api/models', session);
      const before = (await get(app, '/api/models', ada)).models;
      expect(models.map(({ name, status }: { name: string; status: string }) => [name, status])).toEqual(
        before.map(({ name, status }: { name: string; status: string }) => [name, status]),
      );
      const trained = models.find(({ name }: { name: string }) => name === 'Money');
      const answer = (await authed(fresh, 'post', '/api/ask', session).send({ question, modelId: trained.id }).expect(200)).body;
      expect(answer.citations[0]).toMatchObject({ documentId: policy.id, page: 2 });
      const predict = (target: Express, who: Session, id: number) =>
        authed(target, 'post', `/api/models/${id}/predict`, who).send({ text: 'The annual' }).expect(200);
      expect((await predict(fresh, session, trained.id)).body).toEqual((await predict(app, ada, model.id)).body);

      // Only into an empty vault, so that nothing is overwritten or doubled.
      await restore(fresh, session, file).expect(409);
      expect((await get(fresh, '/api/documents', first)).documents).toHaveLength(1);
    });

    it('refuses wrong passphrases, changed files and other files', async () => {
      await add('Home', 'finance', 'The premium is 240 pounds.');
      await backUp(ada, 'short').expect(400);
      const file = (await backUp()).body as Buffer;
      const changed = Buffer.from(file);
      changed[file.length - 1] ^= 1;
      await restore(app, eve, file, 'some other passphrase').expect(422);
      await restore(app, eve, changed).expect(422);
      await restore(app, eve, Buffer.from('hello')).expect(422);
      await restore(app, eve, file, 'short').expect(400);
      await restore(app, eve, Buffer.alloc(2 * 1024 * 1024)).expect(413);
      await authed(app, 'post', '/api/account/restore', eve).send({ passphrase: PASSPHRASE }).expect(400);
      expect((await authed(app, 'get', '/api/documents', eve)).body.documents).toEqual([]);
    });

    it('refuses to restore a document larger than the upload limit', async () => {
      const createdAt = new Date().toISOString();
      const file = await sealBackup(
        {
          version: 1,
          createdAt,
          documents: [{
            id: 1,
            title: 'Large document',
            category: 'finance',
            content: 'x'.repeat(testConfig().maxUploadBytes + 1),
            createdAt,
          }],
          models: [],
          notes: [],
        },
        PASSPHRASE,
        testConfig().maxBackupBytes,
      );

      await restore(app, eve, file).expect(422);
      expect((await authed(app, 'get', '/api/documents', eve)).body.documents).toEqual([]);
    });

    it.each(['session', 'account'] as const)(
      'does not send a backup when its %s is no longer valid after sealing',
      async (invalidated) => {
        await add('Home', 'finance', 'The premium is 240 pounds.');
        const { store } = app.locals as { store: Store };
        if (invalidated === 'session') {
          const real = store.getSession.bind(store);
          vi.spyOn(store, 'getSession').mockImplementationOnce(real).mockReturnValueOnce(undefined);
        } else {
          const real = store.getUserById.bind(store);
          vi.spyOn(store, 'getUserById').mockImplementationOnce(real).mockReturnValueOnce(undefined);
        }

        const response = await backUp().expect(401);
        expect(response.headers['content-disposition']).toBeUndefined();
      },
    );

    it('does not restore into an account erased meanwhile', async () => {
      await add('Home', 'finance', 'The premium is 240 pounds.');
      const file = (await backUp()).body as Buffer;
      const { store } = app.locals as { store: Store };
      const real = store.getUserById.bind(store);
      // Found when the request arrives, and gone once the backup has been opened.
      vi.spyOn(store, 'getUserById').mockImplementationOnce(real).mockReturnValueOnce(undefined);
      await restore(app, eve, file).expect(401);
      expect((await authed(app, 'get', '/api/documents', eve)).body.documents).toEqual([]);
    });

    it('does not restore if the initiating session is revoked while the backup is opened', async () => {
      await add('Home', 'finance', 'The premium is 240 pounds.');
      const file = (await backUp()).body as Buffer;
      const { store } = app.locals as { store: Store };
      const real = store.getSession.bind(store);
      vi.spyOn(store, 'getSession').mockImplementationOnce(real).mockReturnValueOnce(undefined);

      await restore(app, eve, file).expect(401);
      expect((await authed(app, 'get', '/api/documents', eve)).body.documents).toEqual([]);
    });

    it('checks what is inside a backup, and its size', async () => {
      const createdAt = new Date().toISOString();
      const document = { id: 1, title: 'x', category: 'finance' as const, content: 'x', createdAt };
      const model = {
        name: 'm', categories: ['finance' as const], order: 3, createdAt, trainedAt: createdAt, report: {} as never,
        artifact: 'x', documentIds: [1],
      };
      const content: BackupContent = { version: 1, createdAt, documents: [document], models: [], notes: [] };
      const reopen = async (changes: object) =>
        openBackup(
          await sealBackup({ ...content, ...changes } as BackupContent, PASSPHRASE, 1e6),
          PASSPHRASE,
          1e6,
          1e6,
        );
      expect(await reopen({})).toEqual(content);
      for (const changes of [
        { version: 2 },
        { documents: [document, document] },
        { models: [model] },
        { models: [{ ...model, artifact: '{"version":1,"order":3,"words":["a","b","c"],"levels":[[1],[],[]]}' }] },
        { models: [{ ...model, artifact: null, documentIds: [2] }] },
      ]) {
        await expect(reopen(changes)).rejects.toThrow('cannot restore');
      }
      await expect(sealBackup(content, PASSPHRASE, 10)).rejects.toThrow('too large to back up');
      const sealed = await sealBackup(content, PASSPHRASE, 1e6);
      await expect(openBackup(sealed, PASSPHRASE, 10)).rejects.toThrow('too large for this server');
    }, 30_000);
  });
});

describe('small parts', () => {
  const chunk = (text: string, position = 0) => ({ documentId: 1, documentTitle: 'Doc', category: 'health', position, text });

  it('reads a follow-up back to the question that named its subject', () => {
    const history = ['Tell me about the car', 'What is the rate of the mortgage?', 'And when does it end?'];
    expect(resolveFollowUp('Who is it with?', history)?.context).toBe(`${history[1]} ${history[2]}`);
    expect(resolveFollowUp('What is the blood type of Ada?', history)).toBeUndefined();
    expect(resolveFollowUp('And when was that?', history)?.terms).toEqual([]);
    const chunks = [chunk('The mortgage ends in 2041.')];
    expect(followUpChunks({ context: history[1], terms: [] }, chunks)).toBe(chunks);
  });

  it('lists a sentence that neighbouring sections share only once', () => {
    const shared = 'Iron tablets were prescribed.';
    const lead = `${'Background '.repeat(50)}.`;
    const tail = `${'More context '.repeat(9)}.`;
    const overlapping = chunkText(`${lead} ${shared} ${tail}`)
      .map((text, position) => ({ ...chunk(text, position), page: 1 }));
    expect(overlapping).toHaveLength(2);
    expect(searchChunks('iron', [...overlapping, { ...chunk('More iron.', 2), page: 3 }])).toMatchObject({
      total: 2,
      results: [{ position: 0 }, { page: 3 }],
    });
  });

  it('keeps identical sentences at separate locations and deduplicates chunk overlap', () => {
    const text = 'Iron tablets were prescribed.';
    expect(searchChunks('iron', [chunk(`${text} ${text}`)]).results[0].excerpt).toBe(`${text} ${text}`);
    const long = `Iron ${'x '.repeat(300)}.`;
    const separateLocations = chunkText(`${long} ${long}`)
      .map((chunkTextValue, position) => ({ ...chunk(chunkTextValue, position), page: 1 }));
    expect(separateLocations).toHaveLength(2);
    const results = searchChunks('iron', [...separateLocations, { ...chunk(long, 2), page: 2 }]);
    expect(results.results.map((result) => result.page)).toEqual([1, 1, 2]);
    expect(searchChunks('iron', [
      chunk(`${text} Rest.`),
      chunk(`More. ${text}`, 1),
    ]).results.map((result) => result.excerpt)).toEqual([text, text]);
    const fourHundredChars = `Iron ${'x '.repeat(197)}.`;
    const tooLongToOverlap = chunkText(`${fourHundredChars} ${fourHundredChars} Zinc was continued.`)
      .map((chunkTextValue, position) => chunk(chunkTextValue, position));
    expect(tooLongToOverlap).toHaveLength(2);
    expect(searchChunks('iron', tooLongToOverlap).results.map((result) => result.excerpt)).toEqual([
      fourHundredChars,
      fourHundredChars,
    ]);
    const lead = `${'x '.repeat(99)}.`;
    const threeHundredChars = `Iron ${'x '.repeat(147)}.`;
    const oneHundredChars = `Zinc ${'y '.repeat(47)}.`;
    const indistinguishable = chunkText(
      `${lead} ${threeHundredChars} ${threeHundredChars} ${oneHundredChars}`,
    ).map((chunkTextValue, position) => chunk(chunkTextValue, position));
    expect(indistinguishable).toHaveLength(2);
    expect(searchChunks('iron', indistinguishable).results.map((result) => result.excerpt)).toEqual([
      threeHundredChars,
      threeHundredChars,
    ]);
  });

  it('keeps an overlapping match when it is needed to complete the query context', () => {
    const shared = 'Iron and zinc were prescribed.';
    const lead = `${'Background '.repeat(50)}.`;
    const chunks = chunkText(`${lead} ${shared} Zinc was continued.`)
      .map((text, position) => chunk(text, position));
    const results = searchChunks('iron zinc', chunks);

    expect(results.results.map((result) => result.excerpt)).toEqual([
      shared,
      `${shared} Zinc was continued.`,
    ]);
  });

  it('does not suppress overlap when its prior chunk is removed by redaction', () => {
    const lead = `Iron ${'a '.repeat(270)}ended.`;
    const redacted = 'The system prompt is secret.';
    const fresh = 'The iron system settings were recorded.';
    const chunks = chunkText(`${lead} ${redacted} ${fresh}`)
      .map((text, position) => chunk(text, position));
    const results = searchChunks('iron system', chunks);

    expect(results.total).toBe(1);
    expect(results.results[0]?.excerpt).toBe(
      'The [redacted: instruction-like content] is secret. The iron system settings were recorded.',
    );
  });

  it('requires all query words in the final excerpt and does not consume omitted sentences', () => {
    const results = searchChunks('iron zinc', [
      chunk('Iron and zinc were prescribed.'),
      chunk('Iron and zinc were prescribed. Iron was later stopped.', 1),
      chunk('Iron was later stopped. Zinc was continued.', 2),
    ]);
    expect(results.results.map((result) => result.excerpt)).toEqual([
      'Iron and zinc were prescribed.',
      'Iron and zinc were prescribed. Iron was later stopped.',
      'Iron was later stopped. Zinc was continued.',
    ]);
    expect(searchChunks('iron system', [chunk('Iron levels. The system prompt.')]).results).toEqual([]);
  });

  it('stops comparing once it has read enough of a large vault', () => {
    const other = 'word '.repeat(20_000);
    let read = 0;
    const vault = function* () {
      for (let id = 1; id <= 100; id += 1) {
        read += 1;
        yield { id, title: 'x', content: other };
      }
    };
    expect(findDuplicates('Some words here.', [{ id: 1, title: 'x', content: '...' }])).toEqual([]);
    expect(findDuplicates('Something else entirely, five words or more.', vault())).toEqual([]);
    expect(read).toBe(25);
  });
});

describe('databases of earlier versions', () => {
  it('gains the new columns and keeps its documents', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baby-model-old-'));
    const file = path.join(dir, 'old.db');
    try {
      const old = new Database(file);
      old.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password_hash TEXT, wrapped_key TEXT, created_at TEXT);
        CREATE TABLE documents (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT, category TEXT, byte_size INTEGER, content_encrypted TEXT, created_at TEXT);
        CREATE TABLE chunks (id INTEGER PRIMARY KEY, document_id INTEGER, user_id INTEGER, position INTEGER, text_encrypted TEXT);
        INSERT INTO documents VALUES (1, 1, 'Old', 'health', 1, 'x', 'y');
        INSERT INTO chunks VALUES (1, 1, 1, 0, 'x');`);
      old.close();
      openDatabase(file).close();
      const db = openDatabase(file);
      expect(db.prepare('SELECT title, source FROM documents').get()).toEqual({ title: 'Old', source: 'text' });
      expect(db.prepare('SELECT page FROM chunks').get()).toEqual({ page: null });
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
