import crypto from 'node:crypto';

import { decrypt, encrypt, hashToken } from './crypto.js';
import type { Db, Statement } from './db.js';
import type { Store, UserRow } from './store.js';
import { generateTotpSecret, toBase32, verifyTotp } from './totp.js';

const RECOVERY_CODES = 10;
/** 80 random bits, so a fast hash is enough to store a code safely. */
const RECOVERY_BYTES = 10;
/** Wrong codes in a row before the second step is locked. */
export const MAX_FAILURES = 10;
export const LOCK_MS = 15 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_PASSKEYS = 20;

export interface Passkey {
  id: number;
  name: string;
  createdAt: string;
}

export interface PasskeyCredential extends Passkey {
  userId: number;
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
}

/** The second steps a sign-in can be completed with. */
export interface SecondFactor {
  totp: boolean;
  passkey: boolean;
}

export type CodeCheck = 'ok' | 'wrong' | 'locked';

interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string;
  counter: number;
  name: string;
  created_at: string;
}

const SQL = {
  selectTotp: 'SELECT secret_encrypted, enabled, last_step FROM totp WHERE user_id = ?',
  saveTotp: `INSERT INTO totp (user_id, secret_encrypted) VALUES (?, ?)
     ON CONFLICT (user_id) DO UPDATE SET secret_encrypted = excluded.secret_encrypted`,
  useTotp: 'UPDATE totp SET enabled = 1, last_step = ? WHERE user_id = ?',
  deleteTotp: 'DELETE FROM totp WHERE user_id = ? AND enabled = 1',
  countCodes: 'SELECT COUNT(*) AS count FROM recovery_codes WHERE user_id = ?',
  insertCode: 'INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)',
  useCode: 'DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?',
  deleteCodes: 'DELETE FROM recovery_codes WHERE user_id = ?',
  listPasskeys: 'SELECT * FROM passkeys WHERE user_id = ? ORDER BY id',
  selectPasskey: 'SELECT * FROM passkeys WHERE credential_id = ?',
  insertPasskey:
    `INSERT INTO passkeys (user_id, credential_id, public_key, counter, name, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) < ?`,
  updateCounter: `UPDATE passkeys SET counter = ?
    WHERE id = ? AND counter = ?
      AND (? > ? OR (? = 0 AND ? = 0))`,
  deletePasskey: 'DELETE FROM passkeys WHERE id = ? AND user_id = ?',
  insertChallenge: 'INSERT INTO passkey_challenges (challenge_hash, user_id, expires_at) VALUES (?, ?, ?)',
  useChallenge: 'DELETE FROM passkey_challenges WHERE challenge_hash = ? AND user_id IS ? AND expires_at > ?',
  purgeChallenges: 'DELETE FROM passkey_challenges WHERE expires_at <= ?',
  selectFailures: 'SELECT failures, locked_until FROM second_factor_failures WHERE user_id = ?',
  saveFailures: `INSERT INTO second_factor_failures (user_id, failures, locked_until) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`,
  clearFailures: 'DELETE FROM second_factor_failures WHERE user_id = ?',
} as const;

function toPasskey(row: PasskeyRow): PasskeyCredential {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    userId: row.user_id,
    credentialId: row.credential_id,
    publicKey: Uint8Array.from(Buffer.from(row.public_key, 'base64url')),
    counter: row.counter,
  };
}

/** Recovery codes are read off paper, so spaces, dashes and capitals do not matter. */
function hashCode(code: string): string {
  return hashToken(code.replace(/[\s-]/g, '').toUpperCase());
}

/**
 * The second step of signing in: authenticator app codes, passkeys and
 * one-time recovery codes. TOTP secrets are encrypted with the user's data
 * key; recovery codes and challenges are only stored as hashes.
 */
export class Security {
  private readonly statements: Record<keyof typeof SQL, Statement>;

  constructor(
    private readonly db: Db,
    private readonly store: Store,
  ) {
    this.statements = Object.fromEntries(
      Object.entries(SQL).map(([name, sql]) => [name, db.prepare(sql)]),
    ) as Record<keyof typeof SQL, Statement>;
  }

  private totp(userId: number): { secret_encrypted: string; enabled: number; last_step: number } | undefined {
    return this.statements.selectTotp.get(userId) as
      | { secret_encrypted: string; enabled: number; last_step: number }
      | undefined;
  }

  /** What a password must be followed by, or `undefined` when it is enough alone. */
  secondFactor(userId: number): SecondFactor | undefined {
    const totp = this.totp(userId)?.enabled === 1;
    const passkey = this.passkeys(userId).length > 0;
    return totp || passkey ? { totp, passkey } : undefined;
  }

  recoveryCodesLeft(userId: number): number {
    return (this.statements.countCodes.get(userId) as { count: number }).count;
  }

  /**
   * Starts setting up an authenticator app. Nothing is asked for until
   * {@link enableTotp} confirms it, and one that is on is never replaced.
   */
  setupTotp(user: UserRow): string | undefined {
    if (this.totp(user.id)?.enabled === 1) {
      return undefined;
    }
    const secret = generateTotpSecret();
    this.statements.saveTotp.run(user.id, encrypt(this.store.dataKeyFor(user), secret));
    return secret;
  }

  /** Turns the authenticator app on once it has shown a right code. */
  enableTotp(user: UserRow, code: string): boolean {
    const totp = this.totp(user.id);
    if (!totp || totp.enabled === 1 || !this.useTotp(user, code)) {
      return false;
    }
    this.store.audit(user.id, 'auth.totp_enable');
    return true;
  }

  private useTotp(user: UserRow, code: string): boolean {
    const totp = this.totp(user.id);
    if (!totp || !/^\d{6}$/.test(code)) {
      return false;
    }
    const step = verifyTotp(decrypt(this.store.dataKeyFor(user), totp.secret_encrypted), code, totp.last_step);
    if (step === undefined) {
      return false;
    }
    this.statements.useTotp.run(step, user.id);
    return true;
  }

  removeTotp(userId: number): boolean {
    return this.db.transaction(() => {
      const removed = this.statements.deleteTotp.run(userId).changes > 0;
      if (removed) {
        this.store.audit(userId, 'auth.totp_remove');
        this.forgetUnusedCodes(userId);
      }
      return removed;
    })();
  }

  /** Recovery codes stand in for a second step, so they go when the last one does. */
  private forgetUnusedCodes(userId: number): void {
    if (!this.secondFactor(userId)) {
      this.statements.deleteCodes.run(userId);
    }
  }

  /** Replaces the user's recovery codes. They are returned once and cannot be read again. */
  createRecoveryCodes(userId: number): string[] {
    const codes = Array.from({ length: RECOVERY_CODES }, () =>
      (toBase32(crypto.randomBytes(RECOVERY_BYTES)).match(/.{4}/g) as string[]).join('-'),
    );
    this.db.transaction(() => {
      this.statements.deleteCodes.run(userId);
      codes.forEach((code) => this.statements.insertCode.run(userId, hashCode(code)));
    })();
    this.store.audit(userId, 'auth.recovery_codes');
    return codes;
  }

  /**
   * Checks the code given after a right password: one from the authenticator
   * app, or a recovery code, which then stops working. Too many wrong ones
   * lock this step for a while, whatever address they come from.
   */
  checkCode(user: UserRow, code: string): CodeCheck {
    return this.db.transaction((): CodeCheck => {
      const row = this.statements.selectFailures.get(user.id) as
        | { failures: number; locked_until: number }
        | undefined;
      if (row && row.locked_until > Date.now()) {
        return 'locked';
      }
      const enabled = this.totp(user.id)?.enabled === 1;
      if (enabled && this.useTotp(user, code.replace(/\s/g, ''))) {
        this.statements.clearFailures.run(user.id);
        return 'ok';
      }
      if (this.statements.useCode.run(user.id, hashCode(code)).changes > 0) {
        this.statements.clearFailures.run(user.id);
        this.store.audit(user.id, 'auth.recovery_code_used', `left=${this.recoveryCodesLeft(user.id)}`);
        return 'ok';
      }
      const failures = (row?.failures ?? 0) + 1;
      const locked = failures >= MAX_FAILURES;
      this.statements.saveFailures.run(user.id, locked ? 0 : failures, locked ? Date.now() + LOCK_MS : 0);
      this.store.audit(user.id, locked ? 'auth.second_factor_locked' : 'auth.second_factor_failed');
      return 'wrong';
    })();
  }

  passkeys(userId: number): PasskeyCredential[] {
    return (this.statements.listPasskeys.all(userId) as PasskeyRow[]).map(toPasskey);
  }

  findPasskey(credentialId: string): PasskeyCredential | undefined {
    const row = this.statements.selectPasskey.get(credentialId) as PasskeyRow | undefined;
    return row && toPasskey(row);
  }

  addPasskey(
    userId: number,
    name: string,
    credential: { id: string; publicKey: Uint8Array; counter: number },
  ): Passkey | undefined {
    const createdAt = new Date().toISOString();
    const info = this.statements.insertPasskey.run(
      userId,
      credential.id,
      Buffer.from(credential.publicKey).toString('base64url'),
      credential.counter,
      name,
      createdAt,
      userId,
      MAX_PASSKEYS,
    );
    if (info.changes === 0) {
      return undefined;
    }
    const id = Number(info.lastInsertRowid);
    this.store.audit(userId, 'auth.passkey_add', `passkey=${id}`);
    return { id, name, createdAt };
  }

  updateCounter(passkeyId: number, previousCounter: number, counter: number): boolean {
    return this.statements.updateCounter.run(
      counter,
      passkeyId,
      previousCounter,
      counter,
      previousCounter,
      previousCounter,
      counter,
    ).changes > 0;
  }

  removePasskey(userId: number, passkeyId: number): boolean {
    return this.db.transaction(() => {
      const removed = this.statements.deletePasskey.run(passkeyId, userId).changes > 0;
      if (removed) {
        this.store.audit(userId, 'auth.passkey_remove', `passkey=${passkeyId}`);
        this.forgetUnusedCodes(userId);
      }
      return removed;
    })();
  }

  /** Remembers a challenge: for adding a passkey to this user, or for signing in when there is none. */
  saveChallenge(challenge: string, userId: number | null): void {
    this.statements.purgeChallenges.run(Date.now());
    this.statements.insertChallenge.run(hashToken(challenge), userId, Date.now() + CHALLENGE_TTL_MS);
  }

  /** Accepts a challenge once, and only for what it was made for. */
  useChallenge(challenge: string, userId: number | null): boolean {
    return this.statements.useChallenge.run(hashToken(challenge), userId, Date.now()).changes > 0;
  }
}
