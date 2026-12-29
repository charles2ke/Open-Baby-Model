import crypto from 'node:crypto';

/** Time-based one-time passwords (RFC 6238) as every authenticator app makes them: SHA-1, 6 digits, 30 seconds. */
const STEP_SECONDS = 30;
const DIGITS = 6;
const SECRET_BYTES = 20;
/** Codes accepted either side of the current one, for clocks that are slightly off. */
const DRIFT_STEPS = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase32(data: Uint8Array): string {
  const bits = [...data].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) ?? []).map((group) => BASE32[Number.parseInt(group.padEnd(5, '0'), 2)]).join('');
}

function fromBase32(text: string): Buffer {
  const bits = [...text].map((letter) => BASE32.indexOf(letter).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) as string[]).map((byte) => Number.parseInt(byte, 2)));
}

export function generateTotpSecret(): string {
  return toBase32(crypto.randomBytes(SECRET_BYTES));
}

function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const offset = (digest[digest.length - 1] as number) & 0x0f;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, '0');
}

/** The code an authenticator app shows for the secret at a moment. */
export function totpCode(secret: string, now = Date.now()): string {
  return codeAt(secret, Math.floor(now / 1000 / STEP_SECONDS));
}

/**
 * Checks a code and returns the time step it belongs to, or `undefined`. Only
 * steps after `lastStep` count, so that a code someone saw cannot be used again.
 */
export function verifyTotp(secret: string, code: string, lastStep: number, now = Date.now()): number | undefined {
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  for (let step = Math.max(current - DRIFT_STEPS, lastStep + 1); step <= current + DRIFT_STEPS; step += 1) {
    if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) {
      return step;
    }
  }
  return undefined;
}

/** The address an authenticator app reads from the QR code. */
export function totpUri(secret: string, email: string): string {
  return `otpauth://totp/baby-model:${encodeURIComponent(email)}?secret=${secret}&issuer=baby-model`;
}
