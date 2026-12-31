import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { z } from 'zod';

import { SOURCES } from './formats.js';
import { MAX_ORDER, MIN_ORDER, type TrainingReport } from './slm.js';
import { CATEGORIES, MAX_MODELS, MAX_NOTES } from './store.js';

/**
 * Backups are sealed with a passphrase rather than with keys of this server:
 * the point of one is to be restored when the server and its MASTER_KEY are
 * gone. A file is the header, the salt, the IV and the tag, then gzipped JSON
 * encrypted with AES-256-GCM, with the header authenticated along with it.
 */

/** A backup that cannot be made or restored, with a message its owner can act on. */
export class BackupError extends Error {}

export const MIN_PASSPHRASE = 12;

const HEADER = Buffer.from('baby-model-backup-1\n');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Costs about 128 MB and a fraction of a second, because a stolen backup can be guessed at offline. */
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

const scryptAsync = promisify(crypto.scrypt) as (
  passphrase: string,
  salt: Buffer,
  length: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip) as (data: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;

const text = z.string().max(500);
const id = z.number().int().positive();
const timestamp = z.iso.datetime();

/** The shape `LanguageModel.fromArtifact` reads, so that a damaged model is refused here and not when asked. */
const artifactSchema = z
  .object({
    version: z.literal(1),
    order: z.number().int().min(MIN_ORDER).max(MAX_ORDER),
    words: z.array(z.string()).min(3),
    levels: z.array(z.array(z.number().int().nonnegative())),
  })
  .refine(({ order, levels }) => levels.length === order && levels.every((rows, index) => rows.length % (index + 2) === 0));

function isArtifact(value: string): boolean {
  try {
    return artifactSchema.safeParse(JSON.parse(value)).success;
  } catch {
    return false;
  }
}

const citationSchema = z.object({
  documentId: id,
  documentTitle: z.string(),
  category: text,
  position: z.number().int().nonnegative(),
  page: id.optional(),
  excerpt: z.string(),
  score: z.number(),
});

const contentSchema = z
  .object({
    version: z.literal(1),
    createdAt: timestamp,
    documents: z.array(
      z.object({
        id,
        title: z.string().min(1).max(200),
        category: z.enum(CATEGORIES),
        content: z.string().min(1),
        createdAt: timestamp,
        source: z.enum(SOURCES).optional(),
      }),
    ),
    models: z
      .array(
        z.object({
          name: z.string().min(1).max(80),
          categories: z.array(z.enum(CATEGORIES)).min(1).max(CATEGORIES.length),
          order: z.number().int().min(MIN_ORDER).max(MAX_ORDER),
          createdAt: timestamp,
          trainedAt: timestamp.nullable(),
          report: z.looseObject({}).transform((report) => report as unknown as TrainingReport).nullable(),
          artifact: z.string().refine(isArtifact).nullable(),
          documentIds: z.array(id),
        }),
      )
      .max(MAX_MODELS),
    notes: z
      .array(
        z.object({
          title: z.string().min(1).max(200),
          createdAt: timestamp,
          entries: z.array(
            z.object({
              question: text,
              answer: z.string(),
              skill: z.object({ id: text, name: text }).optional(),
              grounded: z.boolean(),
              followUpTo: z.string().optional(),
              citations: z.array(citationSchema),
            }),
          ),
        }),
      )
      .max(MAX_NOTES),
  })
  .refine(({ documents, models, notes }) => {
    const ids = new Set(documents.map((document) => document.id));
    const cited = notes.flatMap(({ entries }) =>
      entries.flatMap(({ citations }) => citations.map(({ documentId }) => documentId)),
    );
    return ids.size === documents.length && [...models.flatMap((model) => model.documentIds), ...cited].every((used) => ids.has(used));
  });

export type BackupContent = z.infer<typeof contentSchema>;

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return scryptAsync(passphrase.normalize('NFKC'), salt, 32, SCRYPT);
}

/** Seals a backup of at most `maxBytes` before compression, which is also the most that can be restored. */
export async function sealBackup(content: BackupContent, passphrase: string, maxBytes: number): Promise<Buffer> {
  const json = Buffer.from(JSON.stringify(content));
  if (json.length > maxBytes) {
    throw new BackupError(
      'This vault is too large to back up from here. Ask whoever runs the server to raise MAX_BACKUP_BYTES.',
    );
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv);
  cipher.setAAD(HEADER);
  const sealed = Buffer.concat([cipher.update(await gzipAsync(json)), cipher.final()]);
  return Buffer.concat([HEADER, salt, iv, cipher.getAuthTag(), sealed]);
}

/** Opens a sealed backup and checks everything in it, or throws a {@link BackupError}. */
export async function openBackup(
  file: Buffer,
  passphrase: string,
  maxBytes: number,
  maxDocumentBytes: number,
): Promise<BackupContent> {
  const start = HEADER.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (file.length < start || !file.subarray(0, HEADER.length).equals(HEADER)) {
    throw new BackupError('That file is not a baby-model backup');
  }
  const salt = file.subarray(HEADER.length, HEADER.length + SALT_BYTES);
  const iv = file.subarray(HEADER.length + SALT_BYTES, start - TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv);
  decipher.setAAD(HEADER);
  decipher.setAuthTag(file.subarray(start - TAG_BYTES, start));
  let compressed: Buffer;
  try {
    compressed = Buffer.concat([decipher.update(file.subarray(start)), decipher.final()]);
  } catch {
    throw new BackupError('The passphrase is wrong, or the backup has been changed or damaged');
  }
  let content: unknown;
  try {
    content = JSON.parse((await gunzipAsync(compressed, { maxOutputLength: maxBytes })).toString('utf8'));
  } catch {
    throw new BackupError('That backup is too large for this server, or damaged');
  }
  const parsed = contentSchema.safeParse(content);
  if (!parsed.success) {
    throw new BackupError('That backup holds something this version cannot restore');
  }
  if (parsed.data.documents.some(({ content }) => Buffer.byteLength(content, 'utf8') > maxDocumentBytes)) {
    throw new BackupError('That backup contains a document too large for this server');
  }
  return parsed.data;
}
