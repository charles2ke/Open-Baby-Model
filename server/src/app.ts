import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { z } from 'zod';

import { registerSecurityRoutes, relyingParty } from './security-routes.js';
import { BackupError, MIN_PASSPHRASE, openBackup, sealBackup } from './lib/backup.js';
import { loadConfig, type AppConfig } from './lib/config.js';
import { MAX_HISTORY, resolveFollowUp } from './lib/conversation.js';
import { openDatabase, type Db } from './lib/db.js';
import { createExtractor, type Extract } from './lib/extraction.js';
import { convertTextFile, FileError, FileTooLargeError, fileKind, type Source } from './lib/formats.js';
import {
  CATEGORIES,
  NoteLimitError,
  Store,
  VaultNotEmptyError,
  type Category,
  type NoteEntry,
  type UserRow,
} from './lib/store.js';
import { IntegrationError, getIntegration, listIntegrations, runIntegration } from './lib/integrations.js';
import { askErgo, crossRegionOf, type Fetch } from './lib/ergo.js';
import {
  NO_ANSWER,
  NO_MODEL_ANSWER,
  NO_SCOPED_ANSWER,
  NO_SCOPED_MODEL_ANSWER,
  quoteAnswer,
  scopeChunks,
  type Answer,
  type IndexedChunk,
  type Scope,
} from './lib/model.js';
import { findReminders } from './lib/reminders.js';
import { searchChunks } from './lib/search.js';
import { listSkills } from './lib/skills.js';
import { DEFAULT_ORDER, LanguageModelError, MAX_ORDER, MIN_ORDER } from './lib/slm.js';
import { isPlainText } from './lib/text.js';
import { safeEqual } from './lib/crypto.js';
import { Security } from './lib/security.js';

const UNSUPPORTED_FILE =
  'That kind of file cannot be read. Import a PDF, a .docx, .pptx or .xlsx file, a PNG, JPEG or WebP scan, or UTF-8 text.';

export const SESSION_COOKIE = 'bm_session';

/**
 * Applies to every response, including `robots.txt`-ignoring scrapers and AI
 * crawlers: no indexing, no caching of snippets, no archive copies.
 */
export const ROBOTS_TAG =
  'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, noai, noimageai';

/**
 * Finds the `web` directory holding the portal by walking up from `startDir`,
 * so that it is served both from `server/src` under `tsx` and from the
 * compiled `dist` directory under `npm start`.
 */
export function findWebRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, 'web');
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not find the web portal (web/index.html) above ${startDir}`);
    }
    dir = parent;
  }
}

const webRoot = findWebRoot(path.dirname(fileURLToPath(import.meta.url)));

const credentialsSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12).max(200),
  /** From an authenticator app, or a recovery code, for accounts with a second step. */
  code: z.string().max(100).optional(),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(12).max(200),
});

const documentSchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(CATEGORIES),
  content: z.string().min(1),
});

/** Limits a question to these documents and the documents in these categories. */
const scopeShape = {
  documentIds: z.array(z.number().int().positive()).min(1).max(1000).optional(),
  categories: z.array(z.enum(CATEGORIES)).min(1).max(CATEGORIES.length).optional(),
};

const questionText = z.string().trim().min(3).max(500);

const askShape = {
  modelId: z.number().int().positive().optional(),
  /** The questions asked before this one, oldest first, for a question such as “And when was that?”. */
  history: z.array(questionText).max(MAX_HISTORY).default([]),
  ...scopeShape,
};

const questionSchema = z.object({ question: questionText, ...askShape });

const noteSchema = z.object({
  title: z.string().trim().min(1).max(200),
  questions: z.array(questionText).min(1).max(10),
  ...askShape,
});

const searchSchema = z.object({ query: z.string().trim().min(2).max(200), ...scopeShape });

const passphraseSchema = z.object({ passphrase: z.string().min(MIN_PASSPHRASE).max(200) });

const modelSchema = z.object({
  name: z.string().trim().min(1).max(80),
  categories: z
    .array(z.enum(CATEGORIES))
    .min(1)
    .max(CATEGORIES.length)
    .transform((chosen) => CATEGORIES.filter((category) => chosen.includes(category))),
  order: z.number().int().min(MIN_ORDER).max(MAX_ORDER).default(DEFAULT_ORDER),
});

const predictSchema = z.object({ text: z.string().max(500) });

const importSchema = z.object({
  content: z.string().min(1),
  title: z.string().trim().max(200).optional(),
  category: z.enum(CATEGORIES).optional(),
});

export interface AuthenticatedRequest extends Request {
  user?: UserRow;
  sessionToken?: string;
  csrfToken?: string;
}

/** Minimal cookie parser: avoids an extra dependency for a single cookie. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        cookies[key] = value;
      }
    }
  }
  return cookies;
}

export interface AppDeps {
  config?: AppConfig;
  db?: Db;
  /** Sends requests to Amazon Ergo; tests replace it. */
  fetch?: Fetch;
  /** Reads PDF and Office files and images; a worker thread does by default. */
  extract?: Extract;
}

export function createApp(deps: AppDeps = {}): express.Express & { locals: { store: Store; db: Db } } {
  const config = deps.config ?? loadConfig();
  const db = deps.db ?? openDatabase(config.databaseFile);
  const store = new Store(db, config.masterKey);
  const fetchImpl = deps.fetch ?? fetch;
  const extract = deps.extract ?? createExtractor(config.extractTimeoutMs, undefined, config.maxUploadBytes);
  const security = new Security(db, store);

  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') {
    app.set('trust proxy', 1);
  }
  app.locals.store = store;
  app.locals.db = db;

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'"],
          'img-src': ["'self'", 'data:'],
          'connect-src': ["'self'"],
          'form-action': ["'self'"],
          'frame-ancestors': ["'none'"],
          'object-src': ["'none'"],
          'base-uri': ["'none'"],
        },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use((_req, res, next) => {
    // User data must never be cached by proxies or the browser disk cache.
    res.setHeader('Cache-Control', 'no-store');
    // Nothing on this host may be indexed, archived, snippeted or used as
    // training data, by search engines or by AI crawlers.
    res.setHeader('X-Robots-Tag', ROBOTS_TAG);
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), interest-cohort=()');
    next();
  });

  const globalLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.GLOBAL_RATE_LIMIT ?? 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please slow down.' },
  });
  app.use(globalLimiter);

  app.use(express.json({ limit: config.maxUploadBytes }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });

  const documentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Math.max(config.maxFileBytes, config.maxUploadBytes), files: 1 },
  });

  const backupUpload = multer({
    storage: multer.memoryStorage(),
    // Text that does not compress takes a little more room in the backup than outside it.
    limits: { fileSize: Math.ceil(config.maxBackupBytes * 1.01) + 1024, files: 1 },
  });

  // Reading files and sealing backups take far more memory and time than
  // other requests, so they are limited separately.
  const fileLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.FILE_RATE_LIMIT ?? 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many files, please try again shortly.' },
    skip: (req) => req.path === '/api/documents' && !req.is('multipart/form-data'),
  });

  const askLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.ASK_RATE_LIMIT ?? 30),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many questions, please try again shortly.' },
  });

  // Training holds the server for up to a second or so, bounded by
  // MAX_TRAINING_WORDS, so it is limited separately from other requests.
  const trainLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.TRAIN_RATE_LIMIT ?? 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many training runs, please try again shortly.' },
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.AUTH_RATE_LIMIT ?? 20),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts, please try again later.' },
  });

  function setSessionCookie(res: Response, token: string, maxAgeMs: number): void {
    const attributes = [
      `${SESSION_COOKIE}=${token}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    ];
    if (config.secureCookies) {
      attributes.push('Secure');
    }
    res.setHeader('Set-Cookie', attributes.join('; '));
  }

  function clearSessionCookie(res: Response): void {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = token ? store.getSession(token) : undefined;
    const user = session ? store.getUserById(session.userId) : undefined;
    if (!session || !user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.method !== 'GET') {
      const provided = String(req.get('x-csrf-token') ?? '');
      if (!safeEqual(provided, session.csrfToken)) {
        res.status(403).json({ error: 'Invalid CSRF token' });
        return;
      }
    }
    req.user = user;
    req.sessionToken = session.token;
    req.csrfToken = session.csrfToken;
    next();
  }

  function hasCurrentAccountSession(token: string, userId: number): boolean {
    const session = store.getSession(token);
    return session?.userId === userId && store.getUserById(userId) !== undefined;
  }

  // Also checks the database, so that a load balancer or orchestrator stops
  // routing to an instance that can no longer read or write it.
  app.get('/api/health', (_req, res) => {
    try {
      db.prepare('SELECT id FROM users LIMIT 1').get();
    } catch {
      res.status(503).json({ status: 'unavailable' });
      return;
    }
    res.json({ status: 'ok' });
  });

  // Public, so that the sign-in page can say where questions are sent before
  // anyone trusts this server with a document.
  app.get('/api/ergo', (_req, res) => {
    if (!config.ergo) {
      res.json({ enabled: false });
      return;
    }
    const { model, baseUrl, location } = config.ergo;
    const crossRegion = crossRegionOf(model);
    res.json({
      enabled: true,
      model,
      host: new URL(baseUrl).host,
      ...(location ? { location } : {}),
      ...(crossRegion ? { crossRegion } : {}),
    });
  });

  // Public, so that the sign-in page knows whether to offer passkeys.
  app.get('/api/features', (req, res) => {
    res.json({ files: true, secondFactor: true, passkeys: relyingParty(req, config) !== undefined, backup: true });
  });

  app.post('/api/auth/register', authLimiter, (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Email and a password of at least 12 characters are required' });
      return;
    }
    if (store.getUserByEmail(parsed.data.email)) {
      // Equalise the work with a real sign-up and stay vague, so that probing
      // this endpoint yields as little as possible about who has a vault here.
      // The result is deliberately discarded: only the scrypt cost matters.
      void store.authenticate(parsed.data.email, parsed.data.password);
      store.audit(null, 'auth.register_conflict');
      res.status(409).json({ error: 'That account could not be created' });
      return;
    }
    const user = store.createUser(parsed.data.email, parsed.data.password);
    const session = store.createSession(user.id, config.sessionTtlMs);
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.status(201).json({ email: user.email, csrfToken: session.csrfToken });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid credentials' });
      return;
    }
    const user = store.authenticate(parsed.data.email, parsed.data.password);
    if (!user) {
      store.audit(null, 'auth.failed');
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    const secondFactor = security.secondFactor(user.id);
    if (secondFactor) {
      if (!parsed.data.code) {
        res.status(401).json({ error: 'This account needs a second step to sign in', secondFactor });
        return;
      }
      const check = security.checkCode(user, parsed.data.code);
      if (check === 'locked') {
        res.status(429).json({ error: 'Too many wrong codes. Try again in 15 minutes.' });
        return;
      }
      if (check === 'wrong') {
        res.status(401).json({ error: 'That code is not right, or has been used already', secondFactor });
        return;
      }
    }
    const session = store.createSession(user.id, config.sessionTtlMs);
    store.audit(user.id, 'auth.login');
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.json({ email: user.email, csrfToken: session.csrfToken });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthenticatedRequest, res) => {
    store.deleteSession(req.sessionToken as string);
    store.audit((req.user as UserRow).id, 'auth.logout');
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user as UserRow;
    res.json({ email: user.email, csrfToken: req.csrfToken });
  });

  registerSecurityRoutes(app, {
    config,
    store,
    security,
    requireAuth,
    authLimiter,
    startSession(res, user) {
      const session = store.createSession(user.id, config.sessionTtlMs);
      setSessionCookie(res, session.token, config.sessionTtlMs);
      return { email: user.email, csrfToken: session.csrfToken };
    },
  });

  app.get('/api/documents', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ documents: store.listDocuments((req.user as UserRow).id) });
  });

  app.post(
    '/api/documents',
    fileLimiter,
    requireAuth,
    documentUpload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      const user = req.user as UserRow;
      const body = req.body as Record<string, unknown>;
      let content = typeof body.content === 'string' ? body.content : '';
      let title = typeof body.title === 'string' ? body.title : '';
      let source: Source | undefined;
      if (req.file) {
        const { buffer, originalname } = req.file;
        if (fileKind(buffer)) {
          if (buffer.length > config.maxFileBytes) {
            res.status(413).json({ error: 'Upload too large' });
            return;
          }
          // Checked before the file is read, which can take a minute for a scan.
          if (!documentSchema.shape.category.safeParse(body.category).success) {
            res.status(400).json({ error: 'A title, a supported category and content are required' });
            return;
          }
          ({ text: content, source } = await extract(buffer));
          if (!hasCurrentAccountSession(req.sessionToken as string, user.id)) {
            res.status(401).json({ error: 'Authentication required' });
            return;
          }
        } else if (!isPlainText(buffer)) {
          res.status(415).json({ error: UNSUPPORTED_FILE });
          return;
        } else if (buffer.length > config.maxUploadBytes) {
          res.status(413).json({ error: 'Upload too large' });
          return;
        } else {
          ({ text: content, source } = convertTextFile(originalname, buffer.toString('utf8'), config.maxUploadBytes));
        }
        if (Buffer.byteLength(content, 'utf8') > config.maxUploadBytes) {
          res.status(413).json({ error: 'That file holds too much text. Split it into smaller files.' });
          return;
        }
        title = title || path.basename(originalname).slice(0, 200);
      }
      const parsed = documentSchema.safeParse({ title, category: body.category, content });
      if (!parsed.success) {
        res.status(400).json({ error: 'A title, a supported category and content are required' });
        return;
      }
      const document = store.addDocument(
        user,
        parsed.data.title,
        parsed.data.category,
        parsed.data.content,
        source,
      );
      const duplicates = store.duplicatesOf(user, document.id, parsed.data.content);
      res.status(201).json({ document, ...(duplicates.length > 0 ? { duplicates } : {}) });
    },
  );

  app.get('/api/skills', requireAuth, (_req, res) => {
    res.json({ skills: listSkills() });
  });

  app.get('/api/integrations', requireAuth, (_req, res) => {
    res.json({ integrations: listIntegrations() });
  });

  /**
   * Imports an export file from a real-world provider. The conversion happens
   * here, in this process: no credentials are held for the provider and no
   * part of the file leaves the server.
   */
  app.post(
    '/api/integrations/:id/import',
    requireAuth,
    upload.single('file'),
    (req: AuthenticatedRequest, res) => {
      const integration = getIntegration(String(req.params.id));
      if (!integration) {
        res.status(404).json({ error: 'Unknown integration' });
        return;
      }
      const body = req.body as Record<string, unknown>;
      let content = typeof body.content === 'string' ? body.content : '';
      if (req.file) {
        if (!isPlainText(req.file.buffer)) {
          res.status(415).json({ error: 'Only UTF-8 text exports are supported' });
          return;
        }
        content = req.file.buffer.toString('utf8');
      }
      const parsed = importSchema.safeParse({
        content,
        title: typeof body.title === 'string' && body.title.trim() ? body.title : undefined,
        category: typeof body.category === 'string' && body.category ? body.category : undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'An export file or its contents are required' });
        return;
      }
      let imported;
      try {
        imported = runIntegration(integration, parsed.data.content);
      } catch (error) {
        store.audit((req.user as UserRow).id, 'integration.rejected', `integration=${integration.id}`);
        res.status(422).json({ error: (error as IntegrationError).message });
        return;
      }
      const user = req.user as UserRow;
      const document = store.addDocument(
        user,
        (parsed.data.title ?? imported.title).slice(0, 200),
        (parsed.data.category ?? integration.defaultCategory) as Category,
        imported.content,
      );
      store.audit(user.id, 'integration.import', `integration=${integration.id}`);
      const duplicates = store.duplicatesOf(user, document.id, imported.content);
      res.status(201).json({
        document,
        integration: integration.id,
        ...(duplicates.length > 0 ? { duplicates } : {}),
      });
    },
  );

  app.get('/api/documents/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const document = Number.isInteger(id)
      ? store.getDocumentContent(req.user as UserRow, id)
      : undefined;
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json({ document });
  });

  app.delete('/api/documents/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const deleted = Number.isInteger(id) ? store.deleteDocument(req.user as UserRow, id) : undefined;
    if (!deleted) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json({ ok: true, ...deleted });
  });

  /** What a question may be answered from, and how it is refused when that does not hold the answer. */
  interface Sources {
    chunks: IndexedChunk[];
    refusal: string;
    model?: { id: number; name: string };
  }

  /**
   * Gathers what a question may be answered from: every document, those a
   * model learned from, or only those selected. Everything else is left out
   * here, before anything is ranked, quoted or sent to Ergo. Answers the
   * request itself and returns `undefined` when it names something the user
   * does not have.
   */
  function sourcesFor(
    res: Response,
    user: UserRow,
    { modelId, ...scope }: Scope & { modelId?: number },
  ): Sources | undefined {
    const scoped = scope.documentIds !== undefined || scope.categories !== undefined;
    if (scope.documentIds) {
      const own = new Set(store.listDocuments(user.id).map((document) => document.id));
      if (!scope.documentIds.every((id) => own.has(id))) {
        res.status(404).json({ error: 'Document not found' });
        return undefined;
      }
    }
    if (modelId === undefined) {
      const chunks = store.chunksForUser(user);
      return scoped
        ? { chunks: scopeChunks(chunks, scope), refusal: NO_SCOPED_ANSWER }
        : { chunks, refusal: NO_ANSWER };
    }
    // A model answers only from the documents it learned from, quoted and
    // cited exactly as an answer from every document would be.
    const model = store.getModel(user.id, modelId);
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return undefined;
    }
    if (model.status === 'untrained') {
      res.status(409).json({ error: 'Train this model before asking it.' });
      return undefined;
    }
    const chunks = store.chunksForModel(user, modelId);
    return {
      ...(scoped
        ? { chunks: scopeChunks(chunks, scope), refusal: NO_SCOPED_MODEL_ANSWER }
        : { chunks, refusal: NO_MODEL_ANSWER }),
      model: { id: model.id, name: model.name },
    };
  }

  /**
   * Answers a question from its sources. Amazon Ergo writes the answer when
   * it is configured; otherwise, or whenever Ergo gives no usable answer, the
   * answer is quoted from the documents. Also returns what to add to the
   * audit log, which records whether Ergo was asked but never what was sent.
   */
  async function answerFrom(
    question: string,
    history: string[],
    sources: Sources,
  ): Promise<{ answer: Answer; audit?: string }> {
    if (!config.ergo) {
      return { answer: quoteAnswer(question, history, sources.chunks, sources.refusal) };
    }
    const followUp = resolveFollowUp(question, history);
    const result = await askErgo(question, sources.chunks, config.ergo, sources.refusal, fetchImpl, followUp);
    if (result.status === 'unmatched') {
      return { answer: quoteAnswer(question, history, sources.chunks, sources.refusal) };
    }
    if (result.status === 'failed') {
      process.stderr.write(`Amazon Ergo gave no usable answer (${result.reason}); quoting the documents instead.\n`);
      return {
        answer: { ...quoteAnswer(question, history, sources.chunks, sources.refusal), ergo: { model: config.ergo.model, fallback: true } },
        audit: 'ergo=failed',
      };
    }
    return {
      answer: followUp ? { ...result.answer, followUpTo: followUp.context } : result.answer,
      audit: `ergo=${result.status}`,
    };
  }

  app.post('/api/ask', askLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    const parsed = questionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A question of at least 3 characters is required' });
      return;
    }
    const user = req.user as UserRow;
    const { question, history, ...scope } = parsed.data;
    const sources = sourcesFor(res, user, scope);
    if (!sources) {
      return;
    }
    const { answer, audit } = await answerFrom(question, history, sources);
    if (!hasCurrentAccountSession(req.sessionToken as string, user.id)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const { model } = sources;
    store.audit(user.id, 'model.ask', [model && `model=${model.id}`, audit].filter(Boolean).join(' '));
    res.json({ ...answer, ...(model ? { model } : {}) });
  });

  /** Finds the passages that hold every word of a search. A POST, so that the words stay out of URLs and logs. */
  app.post('/api/search', askLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = searchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'At least 2 characters to search for are required' });
      return;
    }
    const user = req.user as UserRow;
    const { query, ...scope } = parsed.data;
    const sources = sourcesFor(res, user, scope);
    if (!sources) {
      return;
    }
    store.audit(user.id, 'document.search');
    res.json(searchChunks(query, sources.chunks));
  });

  app.get('/api/reminders', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ reminders: findReminders(store.chunksForUser(req.user as UserRow)) });
  });

  app.get('/api/notes', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ notes: store.listNotes(req.user as UserRow) });
  });

  /**
   * Saves the answers to one or more questions. They are quoted from the
   * documents again here rather than taken from the request, so that a note
   * never says something the documents do not, and never written by Ergo.
   */
  app.post('/api/notes', askLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = noteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A title and 1 to 10 questions of at least 3 characters are required' });
      return;
    }
    const user = req.user as UserRow;
    const { title, questions, history, ...scope } = parsed.data;
    const sources = sourcesFor(res, user, scope);
    if (!sources) {
      return;
    }
    const entries: NoteEntry[] = questions.map((question) => ({
      question,
      ...quoteAnswer(question, history, sources.chunks, sources.refusal),
    }));
    if (!entries.some((entry) => entry.grounded)) {
      res.status(422).json({ error: 'Your documents do not answer any of that, so there is nothing to save.' });
      return;
    }
    res.status(201).json({ note: store.addNote(user, title, entries) });
  });

  app.delete('/api/notes/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !store.deleteNote((req.user as UserRow).id, id)) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/models', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ models: store.listModels((req.user as UserRow).id) });
  });

  app.post('/api/models', requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = modelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: `A name, at least one category and a context of ${MIN_ORDER - 1} to ${MAX_ORDER - 1} words are required`,
      });
      return;
    }
    const { name, categories, order } = parsed.data;
    res.status(201).json({ model: store.createModel((req.user as UserRow).id, name, categories, order) });
  });

  app.get('/api/models/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const userId = (req.user as UserRow).id;
    const id = Number(req.params.id);
    const model = Number.isInteger(id) ? store.getModel(userId, id) : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ model, documents: store.modelDocuments(userId, id) });
  });

  app.delete('/api/models/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !store.deleteModel((req.user as UserRow).id, id)) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ ok: true });
  });

  /**
   * Trains a model in this process on the documents in its categories. A
   * request the model cannot be trained for, such as one over the word limit,
   * is answered with 422 and an explanation by the error handler.
   */
  app.post('/api/models/:id/train', trainLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const id = Number(req.params.id);
    const model = Number.isInteger(id)
      ? store.trainModel(req.user as UserRow, id, config.maxTrainingWords)
      : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    res.json({ model });
  });

  app.post('/api/models/:id/predict', requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = predictSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Text of at most 500 characters is required' });
      return;
    }
    const user = req.user as UserRow;
    const id = Number(req.params.id);
    const model = Number.isInteger(id) ? store.getModel(user.id, id) : undefined;
    if (!model) {
      res.status(404).json({ error: 'Model not found' });
      return;
    }
    const language = store.loadModel(user, id);
    if (!language) {
      res.status(409).json({ error: 'Train this model before trying it.' });
      return;
    }
    res.json(language.predict(parsed.data.text));
  });

  app.get('/api/account/export', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json(store.exportAccount(req.user as UserRow));
  });

  const PASSPHRASE_REQUIRED = `A passphrase of at least ${MIN_PASSPHRASE} characters is required`;

  /** Sends everything the user keeps, sealed with a passphrase that is not stored anywhere. */
  app.post('/api/account/backup', fileLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    const parsed = passphraseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: PASSPHRASE_REQUIRED });
      return;
    }
    const user = req.user as UserRow;
    const backup = await sealBackup(store.backupContent(user), parsed.data.passphrase, config.maxBackupBytes);
    if (!hasCurrentAccountSession(req.sessionToken as string, user.id)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    store.audit(user.id, 'account.backup');
    res.attachment(`baby-model-${new Date().toISOString().slice(0, 10)}.bmbackup`);
    res.type('application/octet-stream').send(backup);
  });

  app.post(
    '/api/account/restore',
    fileLimiter,
    requireAuth,
    backupUpload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      const parsed = passphraseSchema.safeParse(req.body);
      if (!parsed.success || !req.file) {
        res.status(400).json({ error: req.file ? PASSPHRASE_REQUIRED : 'A backup file is required' });
        return;
      }
      const user = req.user as UserRow;
      const backup = await openBackup(
        req.file.buffer,
        parsed.data.passphrase,
        config.maxBackupBytes,
        config.maxUploadBytes,
      );
      if (!hasCurrentAccountSession(req.sessionToken as string, user.id)) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      res.status(201).json({ restored: store.restoreContent(user, backup) });
    },
  );

  /**
   * Changes the password once the current one is confirmed, so that a session
   * left open on a shared device cannot lock its owner out. Every session is
   * then signed out and this one is replaced, so a stolen session token stops
   * working along with the old password.
   */
  app.post('/api/account/password', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = passwordChangeSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'Your current password and a new password of at least 12 characters are required' });
      return;
    }
    const user = req.user as UserRow;
    const { currentPassword, newPassword } = parsed.data;
    if (!store.authenticate(user.email, currentPassword)) {
      store.audit(user.id, 'auth.password_change_failed');
      res.status(403).json({ error: 'Your current password is incorrect' });
      return;
    }
    if (newPassword.normalize('NFKC') === currentPassword.normalize('NFKC')) {
      res.status(400).json({ error: 'The new password must be different from the current one' });
      return;
    }
    const signedOutSessions = store.changePassword(user.id, newPassword, req.sessionToken as string);
    const session = store.createSession(user.id, config.sessionTtlMs);
    setSessionCookie(res, session.token, config.sessionTtlMs);
    res.json({ csrfToken: session.csrfToken, signedOutSessions });
  });

  app.get('/api/account/sessions', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ others: store.countOtherSessions((req.user as UserRow).id, req.sessionToken as string) });
  });

  app.delete('/api/account/sessions/others', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({
      signedOut: store.deleteOtherSessions((req.user as UserRow).id, req.sessionToken as string),
    });
  });

  app.delete('/api/account', requireAuth, (req: AuthenticatedRequest, res) => {
    store.deleteAccount((req.user as UserRow).id);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.use(express.static(webRoot, { index: 'index.html', maxAge: 0 }));

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof VaultNotEmptyError) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (error instanceof FileTooLargeError) {
      res.status(413).json({ error: error.message });
      return;
    }
    if (
      error instanceof LanguageModelError ||
      error instanceof FileError ||
      error instanceof BackupError ||
      error instanceof NoteLimitError
    ) {
      res.status(422).json({ error: error.message });
      return;
    }
    if (error instanceof multer.MulterError) {
      res.status(413).json({ error: 'Upload too large' });
      return;
    }
    // Errors raised while reading the request, such as malformed or oversized
    // JSON, carry a 4xx status. Anything else is a fault in this server: it
    // is logged here, and its details are never sent to the client.
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(400).json({ error: 'Request could not be processed' });
      return;
    }
    process.stderr.write(`Unexpected error: ${inspect(error)}\n`);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app as express.Express & { locals: { store: Store; db: Db } };
}
