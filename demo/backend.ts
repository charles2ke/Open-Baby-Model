/**
 * The demo website's stand-in for the server. It answers the portal's `/api`
 * requests inside the browser tab with the server's own retrieval, skills,
 * integrations and language models, so `web/app.js` runs unchanged and
 * nothing is sent anywhere. Each account's vault is encrypted with
 * AES-256-GCM under a random data key, which is wrapped with a key derived
 * from the account's password, and kept only in the tab's storage.
 *
 * Its routes, validation, limits and messages mirror `server/src/app.ts` and
 * `server/src/lib/store.ts`; change them together.
 */
// A namespace import, unlike the server's `{ z }`, lets the bundler leave out zod's locales.
import * as z from 'zod';
import { MAX_HISTORY } from '../server/src/lib/conversation.js';
import { convertTextFile, FileTooLargeError, fileKind, type Source } from '../server/src/lib/formats.js';
import { getIntegration, listIntegrations, runIntegration } from '../server/src/lib/integrations.js';
import {
  NO_ANSWER,
  NO_MODEL_ANSWER,
  NO_SCOPED_ANSWER,
  NO_SCOPED_MODEL_ANSWER,
  quoteAnswer,
  scopeChunks,
  type IndexedChunk,
  type Scope,
} from '../server/src/lib/model.js';
import { findReminders } from '../server/src/lib/reminders.js';
import { searchChunks } from '../server/src/lib/search.js';
import { findDuplicates, type Duplicate } from '../server/src/lib/similarity.js';
import { listSkills } from '../server/src/lib/skills.js';
import {
  DEFAULT_ORDER,
  LanguageModel,
  LanguageModelError,
  MAX_ORDER,
  MIN_ORDER,
  trainLanguageModel,
  type TrainingReport,
} from '../server/src/lib/slm.js';
import type { Category, DocumentSummary, ModelSummary, Note, StoredDocument } from '../server/src/lib/store.js';
import { isPlainText, sectionsOf } from '../server/src/lib/text.js';

// Zod would otherwise try to compile its checks with `new Function`, which the page's CSP forbids.
z.config({ jitless: true });

/** The server's categories and limits, which live in modules a browser cannot load. */
export const CATEGORIES = ['health', 'finance', 'professional', 'education', 'other'] as const satisfies readonly Category[];
export const MAX_MODELS = 10;
export const MAX_NOTES = 200;
const MAX_TRAINING_WORDS = 100_000;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The size at which multer refuses a text field of a form on the server: fields must stay under it. */
const MAX_FIELD_BYTES = 1024 * 1024;

/** PBKDF2-SHA-256 iterations for new passwords, as OWASP recommends. */
export const ITERATIONS = 600_000;

export const STORAGE_KEY = 'baby-model-demo';

/** The sample vault's account. Its password is public, like everything in it. */
export const SAMPLE_EMAIL = 'sample@example.com';
export const SAMPLE_PASSWORD = 'baby-model-demo';

const SAMPLE_DOCUMENTS: Array<[title: string, category: Category, content: string]> = [
  [
    'Annual blood panel 2024',
    'health',
    'Annual blood panel taken on 12 March 2024. HDL cholesterol was 62 mg/dL and LDL cholesterol was 98 mg/dL. Blood pressure measured 118 over 76.',
  ],
  [
    'Vaccination record',
    'health',
    'Tetanus booster given in 2021. Tetanus vaccination first given in 2011. Tetanus booster due again in 2031.',
  ],
  [
    'Mortgage notes',
    'finance',
    [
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
      'Home insurance is required by the mortgage terms.',
    ].join(' '),
  ],
  ['Payslip March', 'finance', 'Net pay for March was 4200 EUR. The bonus was paid in June.'],
  [
    'MSc transcript',
    'education',
    'Completed an MSc in Statistics at Trinity College in 2019 with first class honours.',
  ],
];

const credentialsSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12).max(200),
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

const scopeShape = {
  documentIds: z.array(z.number().int().positive()).min(1).max(1000).optional(),
  categories: z.array(z.enum(CATEGORIES)).min(1).max(CATEGORIES.length).optional(),
};

const questionText = z.string().trim().min(3).max(500);

const askShape = {
  modelId: z.number().int().positive().optional(),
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

interface VaultDocument extends StoredDocument {
  /** The id of the document's first chunk; the rest follow in order, as the server numbers them. */
  firstChunkId: number;
}

interface VaultModel {
  id: number;
  name: string;
  categories: Category[];
  order: number;
  createdAt: string;
  trainedAt: string | null;
  report: TrainingReport | null;
  /** The trained model, or `null` until it is trained. */
  artifact: string | null;
  /** The documents it learned from, by id. */
  documentIds: number[];
}

/** Everything an account holds, oldest first, with the ids the next additions get. */
interface Vault {
  documents: VaultDocument[];
  models: VaultModel[];
  notes: Note[];
  nextDocumentId: number;
  nextChunkId: number;
  nextModelId: number;
  nextNoteId: number;
}

interface Account {
  email: string;
  createdAt: string;
  salt: string;
  iterations: number;
  /** The data key, encrypted with the key derived from the password. */
  wrappedKey: string;
  /** The vault, encrypted with the data key. */
  vault: string;
}

interface Saved {
  version: 1;
  accounts: Account[];
}

interface Session {
  email: string;
  csrfToken: string;
  /** The account's data key, unwrapped at sign-in and never saved. */
  key: CryptoKey;
}

interface DemoRequest {
  method: string;
  headers: Headers;
  /** A JSON body, as `express.json()` reads it. */
  body: Record<string, unknown>;
  /** A multipart body, which only the upload routes read, as only they use multer. */
  form?: FormData;
  params: string[];
}

/** A signed-in request's session and decrypted vault. */
interface Visitor {
  token: string;
  session: Session;
  account: Account;
  vault: Vault;
}

interface Reply {
  status?: number;
  body: unknown;
}

/** A request the server would refuse, with the status and message it would give. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function refuse(status: number, message: string): never {
  throw new Refusal(status, message);
}

/** The server features that a page without a server cannot offer, and that the portal hides here. */
function unavailable(): never {
  return refuse(501, 'The demo does not offer this. Run your own baby-model to use it.');
}

/** Where the demo keeps its encrypted accounts: the tab's session storage, or memory. */
export interface DemoStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Storage that lasts as long as the page, for when the browser blocks the tab's own. */
export function memoryStorage(): DemoStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

export interface DemoBackend {
  /** Answers an `/api` request as the server would, without any network. */
  handle(path: string, init?: RequestInit): Promise<Response>;
  /** Creates the sample account and vault, unless they exist already. */
  ensureSample(): Promise<void>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function randomToken(): string {
  return toBase64(randomBytes(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Derives the key that wraps a data key from a password, normalised as the server does. */
async function passwordKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function dataKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Encrypts with AES-256-GCM under a random nonce, as `nonce.ciphertext` in base64. */
async function seal(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = randomBytes(12);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

/** Decrypts what `seal` produced, or rejects when the key is wrong or the data was altered. */
async function open(key: CryptoKey, sealed: string): Promise<Uint8Array<ArrayBuffer>> {
  const [iv = '', data = ''] = sealed.split('.');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(data)));
}

function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

function emptyVault(): Vault {
  return {
    documents: [],
    models: [],
    notes: [],
    nextDocumentId: 1,
    nextChunkId: 1,
    nextModelId: 1,
    nextNoteId: 1,
  };
}

function summary({ id, title, category, byteSize, createdAt, source }: DocumentSummary): DocumentSummary {
  return { id, title, category, byteSize, createdAt, ...(source ? { source } : {}) };
}

function stored(document: StoredDocument): StoredDocument {
  return { ...summary(document), content: document.content };
}

function addDocument(
  vault: Vault,
  title: string,
  category: Category,
  content: string,
  source: Source = 'text',
): DocumentSummary {
  const document: VaultDocument = {
    id: vault.nextDocumentId,
    title,
    category,
    byteSize: encoder.encode(content).byteLength,
    createdAt: new Date().toISOString(),
    ...(source === 'text' ? {} : { source }),
    content,
    firstChunkId: vault.nextChunkId,
  };
  vault.documents.push(document);
  vault.nextDocumentId += 1;
  vault.nextChunkId += sectionsOf(content).length;
  return summary(document);
}

/** The chunks of these documents, numbered and ordered as the server's. */
function chunksOf(documents: VaultDocument[]): IndexedChunk[] {
  return documents.flatMap((document) =>
    sectionsOf(document.content).map((section, position) => ({
      chunkId: document.firstChunkId + position,
      documentId: document.id,
      documentTitle: document.title,
      category: document.category,
      position,
      ...section,
    })),
  );
}

/** The other documents that hold the same text as this one, or most of it, newest first. */
function duplicatesOf(vault: Vault, { id }: DocumentSummary, content: string): { duplicates?: Duplicate[] } {
  const others = vault.documents.filter((document) => document.id !== id).reverse();
  const duplicates = findDuplicates(content, others);
  return duplicates.length > 0 ? { duplicates } : {};
}

function findById<T extends { id: number }>(items: T[], param: string): T | undefined {
  const id = Number(param);
  return Number.isInteger(id) ? items.find((item) => item.id === id) : undefined;
}

function inCategories(vault: Vault, model: VaultModel): VaultDocument[] {
  return vault.documents.filter((document) => (model.categories as string[]).includes(document.category));
}

function learnedFrom(vault: Vault, model: VaultModel): VaultDocument[] {
  return vault.documents.filter((document) => model.documentIds.includes(document.id));
}

function modelSummary(vault: Vault, model: VaultModel): ModelSummary {
  const newDocuments = inCategories(vault, model).filter(
    (document) => !model.documentIds.includes(document.id),
  ).length;
  let status: ModelSummary['status'] = 'untrained';
  if (model.artifact !== null) {
    status = newDocuments > 0 ? 'stale' : 'trained';
  }
  return {
    id: model.id,
    name: model.name,
    categories: model.categories,
    order: model.order,
    status,
    createdAt: model.createdAt,
    trainedAt: model.trainedAt,
    trainedDocuments: model.documentIds.length,
    newDocuments,
    report: model.report,
  };
}

function createModel(vault: Vault, name: string, categories: Category[], order: number): VaultModel {
  if (vault.models.length >= MAX_MODELS) {
    throw new LanguageModelError(`You can have up to ${MAX_MODELS} models. Delete one before creating another.`);
  }
  const model: VaultModel = {
    id: vault.nextModelId,
    name,
    categories,
    order,
    createdAt: new Date().toISOString(),
    trainedAt: null,
    report: null,
    artifact: null,
    documentIds: [],
  };
  vault.models.push(model);
  vault.nextModelId += 1;
  return model;
}

/** Trains a model on every document now in its categories, replacing what it learned before. */
function trainModel(vault: Vault, model: VaultModel): void {
  const documents = inCategories(vault, model);
  if (documents.length === 0) {
    throw new LanguageModelError('There are no documents in these categories yet. Add some, then train the model.');
  }
  const { artifact, report } = trainLanguageModel(
    documents.map((document) => document.content),
    model.order,
    MAX_TRAINING_WORDS,
  );
  model.artifact = artifact;
  model.report = report;
  model.trainedAt = new Date().toISOString();
  model.documentIds = documents.map((document) => document.id);
}

/** A file's bytes as a `Buffer`: Node's in tests, and `demo/buffer.ts` in the browser bundle. */
async function bytesOf(file: File): Promise<Buffer> {
  return Buffer.from(new Uint8Array(await file.arrayBuffer()));
}

/** Reads a JSON body as `express.json()` does, with the same limit. */
function readJson(body: RequestInit['body']): Record<string, unknown> {
  if (typeof body !== 'string') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = encoder.encode(body).byteLength <= MAX_UPLOAD_BYTES ? JSON.parse(body) : undefined;
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Refusal(400, 'Request could not be processed');
  }
  return parsed as Record<string, unknown>;
}

/** Reads an upload's text fields and its one file, with the limits multer has on the server. */
function upload(
  { body, form }: DemoRequest,
  maxBytes = MAX_UPLOAD_BYTES,
): { fields: Record<string, unknown>; file?: File } {
  if (!form) {
    return { fields: body };
  }
  const fields: Record<string, unknown> = {};
  let file: File | undefined;
  for (const [name, value] of form) {
    if (typeof value === 'string') {
      // Browsers send a form's text with CRLF line breaks, so that is what the server stores.
      const text = value.replace(/\r?\n|\r/g, '\r\n');
      if (encoder.encode(text).byteLength >= MAX_FIELD_BYTES) {
        throw new Refusal(413, 'Upload too large');
      }
      fields[name] = text;
    } else if (name !== 'file' || file || value.size > maxBytes) {
      // Multer refuses a file under another name, a second file and one over the limit alike.
      throw new Refusal(413, 'Upload too large');
    } else {
      file = value;
    }
  }
  return { fields, file };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function createDemoBackend({
  storage = memoryStorage(),
  iterations = ITERATIONS,
}: { storage?: DemoStorage; iterations?: number } = {}): DemoBackend {
  /** Signed-in sessions by token. As on the server they last until signed out, but only as long as the page. */
  const sessions = new Map<string, Session>();
  /** The token of the session this tab is signed in with, as the server's session cookie would hold. */
  let cookie: string | undefined;
  /** Requests are answered one at a time, so no change to a vault can overwrite another. */
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  }

  function load(): Saved {
    try {
      const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? '') as Saved;
      if (saved.version === 1 && Array.isArray(saved.accounts)) {
        return saved;
      }
    } catch {
      // Nothing has been saved in this tab yet.
    }
    return { version: 1, accounts: [] };
  }

  function persist(saved: Saved): void {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      throw new Refusal(507, "This tab's storage is full. Delete a document or a model, then try again.");
    }
  }

  function findAccount(email: string): Account | undefined {
    return load().accounts.find((account) => account.email === email);
  }

  function saveAccount(account: Account): void {
    const saved = load();
    persist({ ...saved, accounts: [...saved.accounts.filter((other) => other.email !== account.email), account] });
  }

  /** Creates an account that holds `vault`, and returns its data key. */
  async function createAccount(email: string, password: string, vault: Vault): Promise<CryptoKey> {
    const salt = randomBytes(16);
    const raw = randomBytes(32);
    const key = await dataKey(raw);
    saveAccount({
      email,
      createdAt: new Date().toISOString(),
      salt: toBase64(salt),
      iterations,
      wrappedKey: await seal(await passwordKey(password, salt, iterations), raw),
      vault: await seal(key, encoder.encode(JSON.stringify(vault))),
    });
    return key;
  }

  /**
   * The account's data key when the password is right. A wrong password fails
   * to decrypt it, and an unknown account takes as long as a known one.
   */
  async function unlock(
    account: Account | undefined,
    password: string,
  ): Promise<{ raw: Uint8Array<ArrayBuffer>; key: CryptoKey } | undefined> {
    const wrapping = await passwordKey(
      password,
      account ? fromBase64(account.salt) : randomBytes(16),
      account?.iterations ?? iterations,
    );
    if (!account) {
      return undefined;
    }
    try {
      const raw = await open(wrapping, account.wrappedKey);
      return { raw, key: await dataKey(raw) };
    } catch {
      return undefined;
    }
  }

  function signIn(email: string, key: CryptoKey): Session {
    const session = { email, csrfToken: randomToken(), key };
    cookie = randomToken();
    sessions.set(cookie, session);
    return session;
  }

  /** The tokens of the account's sessions other than the visitor's own. */
  function otherSessions({ account, token }: Visitor): string[] {
    return [...sessions]
      .filter(([other, session]) => session.email === account.email && other !== token)
      .map(([other]) => other);
  }

  async function authenticate(request: DemoRequest): Promise<Visitor> {
    const token = cookie ?? '';
    const session = sessions.get(token);
    const account = session && findAccount(session.email);
    if (!session || !account) {
      throw new Refusal(401, 'Authentication required');
    }
    if (request.method !== 'GET' && request.headers.get('x-csrf-token') !== session.csrfToken) {
      throw new Refusal(403, 'Invalid CSRF token');
    }
    const saved = JSON.parse(decoder.decode(await open(session.key, account.vault))) as Partial<Vault>;
    // A vault saved before notes existed has none.
    const vault = { ...emptyVault(), ...saved };
    return { token, session, account, vault };
  }

  /** Encrypts the visitor's vault and saves it. Nothing changes when the tab's storage is full. */
  async function save({ session, account, vault }: Visitor): Promise<void> {
    saveAccount({ ...account, vault: await seal(session.key, encoder.encode(JSON.stringify(vault))) });
  }

  function signedIn(handler: (request: DemoRequest, visitor: Visitor) => Reply | Promise<Reply>) {
    return async (request: DemoRequest): Promise<Reply> => handler(request, await authenticate(request));
  }

  async function register({ body }: DemoRequest): Promise<Reply> {
    const parsed = credentialsSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'Email and a password of at least 12 characters are required');
    }
    const email = normaliseEmail(parsed.data.email);
    if (email === SAMPLE_EMAIL) {
      throw new Refusal(409, 'This email is reserved for the sample vault');
    }
    const existing = findAccount(email);
    if (existing) {
      // As on the server: as much work as a sign-up, and as vague about who has a vault here.
      await unlock(existing, parsed.data.password);
      throw new Refusal(409, 'That account could not be created');
    }
    const key = await createAccount(email, parsed.data.password, emptyVault());
    return { status: 201, body: { email, csrfToken: signIn(email, key).csrfToken } };
  }

  async function login({ body }: DemoRequest): Promise<Reply> {
    const parsed = credentialsSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'Invalid credentials');
    }
    const email = normaliseEmail(parsed.data.email);
    const unlocked = await unlock(findAccount(email), parsed.data.password);
    if (!unlocked) {
      throw new Refusal(401, 'Invalid credentials');
    }
    return { body: { email, csrfToken: signIn(email, unlocked.key).csrfToken } };
  }

  async function createDocument(request: DemoRequest, visitor: Visitor): Promise<Reply> {
    const { fields: body, file } = upload(request, MAX_FILE_BYTES);
    let source: Source | undefined;
    let content = typeof body.content === 'string' ? body.content : '';
    let title = typeof body.title === 'string' ? body.title : '';
    if (file) {
      const bytes = await bytesOf(file);
      if (fileKind(bytes)) {
        throw new Refusal(415, 'This demo only reads text files. Your own baby-model also reads PDF and Office files and scans.');
      }
      if (!isPlainText(bytes)) {
        throw new Refusal(
          415,
          'That kind of file cannot be read. Import a PDF, a .docx, .pptx or .xlsx file, a PNG, JPEG or WebP scan, or UTF-8 text.',
        );
      }
      if (bytes.length > MAX_UPLOAD_BYTES) {
        throw new Refusal(413, 'Upload too large');
      }
      try {
        ({ text: content, source } = convertTextFile(file.name, bytes.toString('utf8'), MAX_UPLOAD_BYTES));
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          throw new Refusal(413, error.message);
        }
        throw error;
      }
      if (encoder.encode(content).byteLength > MAX_UPLOAD_BYTES) {
        throw new Refusal(413, 'That file holds too much text. Split it into smaller files.');
      }
      // Browsers give a file's name without its path.
      title = title || file.name.slice(0, 200);
    }
    const parsed = documentSchema.safeParse({ title, category: body.category, content });
    if (!parsed.success) {
      throw new Refusal(400, 'A title, a supported category and content are required');
    }
    const { vault } = visitor;
    const document = addDocument(vault, parsed.data.title, parsed.data.category, parsed.data.content, source);
    await save(visitor);
    return { status: 201, body: { document, ...duplicatesOf(vault, document, parsed.data.content) } };
  }

  async function importDocument(request: DemoRequest, visitor: Visitor): Promise<Reply> {
    const { fields: body, file } = upload(request);
    const integration = getIntegration(request.params[0]);
    if (!integration) {
      throw new Refusal(404, 'Unknown integration');
    }
    let content = typeof body.content === 'string' ? body.content : '';
    if (file) {
      const bytes = await bytesOf(file);
      if (!isPlainText(bytes)) {
        throw new Refusal(415, 'Only UTF-8 text exports are supported');
      }
      content = bytes.toString('utf8');
    }
    const parsed = importSchema.safeParse({
      content,
      title: typeof body.title === 'string' && body.title.trim() ? body.title : undefined,
      category: typeof body.category === 'string' && body.category ? body.category : undefined,
    });
    if (!parsed.success) {
      throw new Refusal(400, 'An export file or its contents are required');
    }
    let imported;
    try {
      imported = runIntegration(integration, parsed.data.content);
    } catch (error) {
      throw new Refusal(422, (error as Error).message);
    }
    const document = addDocument(
      visitor.vault,
      (parsed.data.title ?? imported.title).slice(0, 200),
      parsed.data.category ?? integration.defaultCategory,
      imported.content,
    );
    await save(visitor);
    return {
      status: 201,
      body: {
        document,
        integration: integration.id,
        ...duplicatesOf(visitor.vault, document, imported.content),
      },
    };
  }

  async function deleteDocument({ params: [id] }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const { vault } = visitor;
    const document = findById(vault.documents, id);
    if (!document) {
      throw new Refusal(404, 'Document not found');
    }
    vault.documents = vault.documents.filter((other) => other !== document);
    // Nothing derived from the document may outlive it, so every model that learned from it is cleared.
    const cleared = vault.models.filter((model) => model.documentIds.includes(document.id));
    for (const model of cleared) {
      model.artifact = null;
      model.report = null;
      model.trainedAt = null;
      model.documentIds = [];
    }
    const kept = vault.notes.filter(
      (note) => !note.entries.some(({ citations }) => citations.some((citation) => citation.documentId === document.id)),
    );
    const deletedNotes = vault.notes.length - kept.length;
    vault.notes = kept;
    await save(visitor);
    return { body: { ok: true, clearedModels: cleared.length, deletedNotes } };
  }

  /** What a question may be answered from, as the server's `sourcesFor` gathers it. */
  function sourcesFor(
    vault: Vault,
    { modelId, ...scope }: Scope & { modelId?: number },
  ): { chunks: IndexedChunk[]; refusal: string; model?: { id: number; name: string } } {
    const scoped = scope.documentIds !== undefined || scope.categories !== undefined;
    if (!(scope.documentIds ?? []).every((id) => vault.documents.some((document) => document.id === id))) {
      throw new Refusal(404, 'Document not found');
    }
    if (modelId === undefined) {
      const chunks = chunksOf(vault.documents);
      return scoped
        ? { chunks: scopeChunks(chunks, scope), refusal: NO_SCOPED_ANSWER }
        : { chunks, refusal: NO_ANSWER };
    }
    const model = vault.models.find((candidate) => candidate.id === modelId);
    if (!model) {
      throw new Refusal(404, 'Model not found');
    }
    if (model.artifact === null) {
      throw new Refusal(409, 'Train this model before asking it.');
    }
    const chunks = chunksOf(learnedFrom(vault, model));
    return {
      ...(scoped
        ? { chunks: scopeChunks(chunks, scope), refusal: NO_SCOPED_MODEL_ANSWER }
        : { chunks, refusal: NO_MODEL_ANSWER }),
      model: { id: model.id, name: model.name },
    };
  }

  function ask({ body }: DemoRequest, { vault }: Visitor): Reply {
    const parsed = questionSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'A question of at least 3 characters is required');
    }
    const { question, history, ...scope } = parsed.data;
    const { chunks, refusal, model } = sourcesFor(vault, scope);
    return { body: { ...quoteAnswer(question, history, chunks, refusal), ...(model ? { model } : {}) } };
  }

  function search({ body }: DemoRequest, { vault }: Visitor): Reply {
    const parsed = searchSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'At least 2 characters to search for are required');
    }
    const { query, ...scope } = parsed.data;
    return { body: searchChunks(query, sourcesFor(vault, scope).chunks) };
  }

  async function createNote({ body }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const parsed = noteSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'A title and 1 to 10 questions of at least 3 characters are required');
    }
    const { vault } = visitor;
    const { title, questions, history, ...scope } = parsed.data;
    const { chunks, refusal } = sourcesFor(vault, scope);
    const entries = questions.map((question) => ({
      question,
      ...quoteAnswer(question, history, chunks, refusal),
    }));
    if (!entries.some((entry) => entry.grounded)) {
      throw new Refusal(422, 'Your documents do not answer any of that, so there is nothing to save.');
    }
    if (vault.notes.length >= MAX_NOTES) {
      throw new Refusal(422, `You can have up to ${MAX_NOTES} notes. Delete one before saving another.`);
    }
    const note: Note = { id: vault.nextNoteId, title, createdAt: new Date().toISOString(), entries };
    vault.notes.push(note);
    vault.nextNoteId += 1;
    await save(visitor);
    return { status: 201, body: { note } };
  }

  async function deleteNote({ params: [id] }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const note = findById(visitor.vault.notes, id);
    if (!note) {
      throw new Refusal(404, 'Note not found');
    }
    visitor.vault.notes = visitor.vault.notes.filter((other) => other !== note);
    await save(visitor);
    return { body: { ok: true } };
  }

  async function newModel({ body }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const parsed = modelSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(
        400,
        `A name, at least one category and a context of ${MIN_ORDER - 1} to ${MAX_ORDER - 1} words are required`,
      );
    }
    const { name, categories, order } = parsed.data;
    const model = createModel(visitor.vault, name, categories, order);
    await save(visitor);
    return { status: 201, body: { model: modelSummary(visitor.vault, model) } };
  }

  function getModel({ params: [id] }: DemoRequest, { vault }: Visitor): Reply {
    const model = findById(vault.models, id);
    if (!model) {
      throw new Refusal(404, 'Model not found');
    }
    return { body: { model: modelSummary(vault, model), documents: learnedFrom(vault, model).reverse().map(summary) } };
  }

  async function deleteModel({ params: [id] }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const model = findById(visitor.vault.models, id);
    if (!model) {
      throw new Refusal(404, 'Model not found');
    }
    visitor.vault.models = visitor.vault.models.filter((other) => other !== model);
    await save(visitor);
    return { body: { ok: true } };
  }

  async function train({ params: [id] }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const model = findById(visitor.vault.models, id);
    if (!model) {
      throw new Refusal(404, 'Model not found');
    }
    trainModel(visitor.vault, model);
    await save(visitor);
    return { body: { model: modelSummary(visitor.vault, model) } };
  }

  function predict({ body, params: [id] }: DemoRequest, { vault }: Visitor): Reply {
    const parsed = predictSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'Text of at most 500 characters is required');
    }
    const model = findById(vault.models, id);
    if (!model) {
      throw new Refusal(404, 'Model not found');
    }
    if (model.artifact === null) {
      throw new Refusal(409, 'Train this model before trying it.');
    }
    return { body: LanguageModel.fromArtifact(model.artifact).predict(parsed.data.text) };
  }

  function exportAccount(_request: DemoRequest, { account, vault }: Visitor): Reply {
    return {
      body: {
        email: account.email,
        createdAt: account.createdAt,
        documents: vault.documents.map(stored),
        models: [...vault.models]
          .reverse()
          .map((model) => ({ ...modelSummary(vault, model), documentIds: model.documentIds })),
        notes: [...vault.notes].reverse(),
      },
    };
  }

  async function changePassword({ body }: DemoRequest, visitor: Visitor): Promise<Reply> {
    const parsed = passwordChangeSchema.safeParse(body);
    if (!parsed.success) {
      throw new Refusal(400, 'Your current password and a new password of at least 12 characters are required');
    }
    const { currentPassword, newPassword } = parsed.data;
    const unlocked = await unlock(visitor.account, currentPassword);
    if (!unlocked) {
      throw new Refusal(403, 'Your current password is incorrect');
    }
    if (visitor.account.email === SAMPLE_EMAIL) {
      throw new Refusal(403, 'The sample vault password cannot be changed');
    }
    if (newPassword.normalize('NFKC') === currentPassword.normalize('NFKC')) {
      throw new Refusal(400, 'The new password must be different from the current one');
    }
    // Only the data key is wrapped again: the vault stays encrypted with it.
    const salt = randomBytes(16);
    saveAccount({
      ...visitor.account,
      salt: toBase64(salt),
      iterations,
      wrappedKey: await seal(await passwordKey(newPassword, salt, iterations), unlocked.raw),
    });
    const others = otherSessions(visitor);
    [...others, visitor.token].forEach((token) => sessions.delete(token));
    const session = signIn(visitor.account.email, unlocked.key);
    return { body: { csrfToken: session.csrfToken, signedOutSessions: others.length } };
  }

  function signOutOthers(_request: DemoRequest, visitor: Visitor): Reply {
    const others = otherSessions(visitor);
    others.forEach((token) => sessions.delete(token));
    return { body: { signedOut: others.length } };
  }

  function deleteAccount(_request: DemoRequest, { account }: Visitor): Reply {
    const saved = load();
    persist({ ...saved, accounts: saved.accounts.filter((other) => other.email !== account.email) });
    for (const [token, session] of sessions) {
      if (session.email === account.email) {
        sessions.delete(token);
      }
    }
    cookie = undefined;
    return { body: { ok: true } };
  }

  const routes: Array<[method: string, path: string, handler: (request: DemoRequest) => Reply | Promise<Reply>]> = [
    ['GET', '/api/health', () => ({ body: { status: 'ok' } })],
    // Questions are never sent to Amazon Ergo, or anywhere else, from the demo.
    ['GET', '/api/ergo', () => ({ body: { enabled: false } })],
    [
      'GET',
      '/api/features',
      () => ({ body: { files: false, secondFactor: false, passkeys: false, backup: false } }),
    ],
    ['POST', '/api/auth/register', register],
    ['POST', '/api/auth/login', login],
    [
      'POST',
      '/api/auth/logout',
      signedIn((_request, { token }) => {
        sessions.delete(token);
        cookie = undefined;
        return { body: { ok: true } };
      }),
    ],
    [
      'GET',
      '/api/auth/me',
      signedIn((_request, { account, session }) => ({ body: { email: account.email, csrfToken: session.csrfToken } })),
    ],
    [
      'GET',
      '/api/documents',
      signedIn((_request, { vault }) => ({ body: { documents: [...vault.documents].reverse().map(summary) } })),
    ],
    ['POST', '/api/documents', signedIn(createDocument)],
    ['GET', '/api/skills', signedIn(() => ({ body: { skills: listSkills() } }))],
    ['GET', '/api/integrations', signedIn(() => ({ body: { integrations: listIntegrations() } }))],
    ['POST', '/api/integrations/:id/import', signedIn(importDocument)],
    [
      'GET',
      '/api/documents/:id',
      signedIn(({ params: [id] }, { vault }) => {
        const document = findById(vault.documents, id);
        if (!document) {
          throw new Refusal(404, 'Document not found');
        }
        return { body: { document: stored(document) } };
      }),
    ],
    ['DELETE', '/api/documents/:id', signedIn(deleteDocument)],
    ['POST', '/api/ask', signedIn(ask)],
    ['POST', '/api/search', signedIn(search)],
    [
      'GET',
      '/api/reminders',
      signedIn((_request, { vault }) => ({ body: { reminders: findReminders(chunksOf(vault.documents)) } })),
    ],
    ['GET', '/api/notes', signedIn((_request, { vault }) => ({ body: { notes: [...vault.notes].reverse() } }))],
    ['POST', '/api/notes', signedIn(createNote)],
    ['DELETE', '/api/notes/:id', signedIn(deleteNote)],
    [
      'GET',
      '/api/models',
      signedIn((_request, { vault }) => ({
        body: { models: [...vault.models].reverse().map((model) => modelSummary(vault, model)) },
      })),
    ],
    ['POST', '/api/models', signedIn(newModel)],
    ['GET', '/api/models/:id', signedIn(getModel)],
    ['DELETE', '/api/models/:id', signedIn(deleteModel)],
    ['POST', '/api/models/:id/train', signedIn(train)],
    ['POST', '/api/models/:id/predict', signedIn(predict)],
    ['GET', '/api/account/export', signedIn(exportAccount)],
    ['POST', '/api/account/password', signedIn(changePassword)],
    [
      'GET',
      '/api/account/sessions',
      signedIn((_request, visitor) => ({ body: { others: otherSessions(visitor).length } })),
    ],
    ['DELETE', '/api/account/sessions/others', signedIn(signOutOthers)],
    ['DELETE', '/api/account', signedIn(deleteAccount)],
    [
      'GET',
      '/api/account/security',
      signedIn(() => ({ body: { totp: false, passkeys: [], recoveryCodesLeft: 0 } })),
    ],
    ...(
      [
        ['POST', '/api/account/totp/setup'],
        ['POST', '/api/account/totp/enable'],
        ['DELETE', '/api/account/totp'],
        ['POST', '/api/account/recovery-codes'],
        ['POST', '/api/account/passkeys/options'],
        ['POST', '/api/account/passkeys'],
        ['DELETE', '/api/account/passkeys/:id'],
        ['POST', '/api/account/backup'],
        ['POST', '/api/account/restore'],
      ] as const
    ).map(([method, path]) => [method, path, signedIn(unavailable)] as [string, string, ReturnType<typeof signedIn>]),
    [
      'POST',
      '/api/auth/passkey/options',
      () => refuse(409, 'Passkeys need the portal to be opened at a host name rather than an IP address'),
    ],
    ['POST', '/api/auth/passkey', () => refuse(401, 'That passkey could not be used to sign in')],
  ];
  // Matched as Express matches them: case-insensitively, with or without a trailing slash.
  const patterns = routes.map(
    ([method, path, handler]) => [method, new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}/?$`, 'i'), handler] as const,
  );

  async function respond(path: string, init: RequestInit): Promise<Response> {
    try {
      const method = (init.method ?? 'GET').toUpperCase();
      const { pathname } = new URL(path, 'http://demo.invalid');
      const body = readJson(init.body);
      for (const [routeMethod, pattern, handler] of patterns) {
        const match = routeMethod === method ? pattern.exec(pathname) : null;
        if (match) {
          const reply = await handler({
            method,
            headers: new Headers(init.headers),
            body,
            form: init.body instanceof FormData ? init.body : undefined,
            params: match.slice(1).map((param) => decodeURIComponent(param)),
          });
          return json(reply.status ?? 200, reply.body);
        }
      }
      return json(404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof Refusal) {
        return json(error.status, { error: error.message });
      }
      if (error instanceof LanguageModelError) {
        return json(422, { error: error.message });
      }
      console.error(error);
      return json(400, { error: 'Request could not be processed' });
    }
  }

  return {
    handle: (path, init = {}) => enqueue(() => respond(path, init)),
    ensureSample: () =>
      enqueue(async () => {
        const existing = findAccount(SAMPLE_EMAIL);
        if (existing) {
          if (!await unlock(existing, SAMPLE_PASSWORD)) {
            throw new Error('The sample email belongs to an existing account. Sign in with its password, export any documents you want to keep, and delete the account before opening the sample vault.');
          }
          return;
        }
        const vault = emptyVault();
        for (const [title, category, content] of SAMPLE_DOCUMENTS) {
          addDocument(vault, title, category, content);
        }
        trainModel(vault, createModel(vault, 'Money', ['finance'], DEFAULT_ORDER));
        await createAccount(SAMPLE_EMAIL, SAMPLE_PASSWORD, vault);
      }),
  };
}
