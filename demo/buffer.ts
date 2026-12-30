/**
 * The parts of Node's `Buffer` that the server's text and integration modules
 * use, for the browser. The demo build injects it wherever those modules name
 * `Buffer`, so they run unchanged; its tests hold it to Node's behaviour.
 */

/** Bytes that read back as text, as a Node `Buffer` does. */
export interface Bytes extends Uint8Array<ArrayBuffer> {
  toString(encoding?: string): string;
}

const SEXTETS = new Map(
  [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((char, value) => [char, value]),
);
// Node also reads the URL-safe alphabet.
SEXTETS.set('-', 62);
SEXTETS.set('_', 63);

// Keeps a byte order mark, as Node does, rather than dropping it.
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

function encodingOf(encoding = 'utf8'): 'utf8' | 'base64' {
  const name = encoding.toLowerCase();
  if (name === 'utf8' || name === 'utf-8') {
    return 'utf8';
  }
  if (name === 'base64') {
    return 'base64';
  }
  throw new TypeError(`Unsupported encoding: ${encoding}`);
}

/** Decodes base64 as leniently as Node: either alphabet, other characters skipped, up to the first `=`. */
function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let length = 0;
  let value = 0;
  let bits = 0;
  for (const char of text) {
    if (char === '=') {
      break;
    }
    const sextet = SEXTETS.get(char);
    if (sextet !== undefined) {
      value = ((value << 6) | sextet) & 0xffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[length] = value >> bits;
        length += 1;
      }
    }
  }
  return bytes.slice(0, length);
}

function withText(bytes: Uint8Array<ArrayBuffer>): Bytes {
  return Object.defineProperty(bytes, 'toString', {
    value(encoding?: string): string {
      if (encodingOf(encoding) !== 'utf8') {
        throw new TypeError(`Unsupported encoding: ${encoding}`);
      }
      return UTF8.decode(bytes);
    },
  }) as Bytes;
}

export const Buffer = {
  /** Returns the number of bytes needed to encode text as UTF-8. */
  byteLength(value: string, encoding = 'utf8'): number {
    if (encoding.toLowerCase() !== 'utf8' && encoding.toLowerCase() !== 'utf-8') {
      throw new TypeError(`Unsupported encoding: ${encoding}`);
    }
    return UTF8_ENCODER.encode(value).byteLength;
  },

  /** Copies bytes, or encodes text as UTF-8 or decodes it from base64. */
  from(value: string | ArrayLike<number>, encoding?: string): Bytes {
    if (typeof value !== 'string') {
      return withText(Uint8Array.from(value));
    }
    return withText(encodingOf(encoding) === 'base64' ? decodeBase64(value) : new TextEncoder().encode(value));
  },
};
