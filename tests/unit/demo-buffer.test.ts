import { describe, expect, it } from 'vitest';
import { Buffer as Shim } from '../../demo/buffer.js';

const TEXT = [
  '',
  'plain ASCII',
  'café, naïve, 中文, emoji 😀',
  '\uFEFFstarts with a byte order mark',
  'lone surrogates \ud83d and \ude00',
];

const BASE64 = [
  '',
  'QUJD',
  'QUI=',
  'QQ==',
  'QUI',
  'Q',
  'QUJD\r\nREVG',
  ' Q U J D ',
  'QUJD!REVG',
  '-_-_',
  '+/+/',
  'QQ==QQ==',
  '=QUJD',
  'QUJD=RA',
  Buffer.from('café, 中文, 😀').toString('base64'),
  Buffer.from([0, 255, 128, 64, 1]).toString('base64url'),
];

const BYTES = [
  [],
  [0x68, 0x69],
  [0xef, 0xbb, 0xbf, 0x68, 0x69],
  [0xc3, 0xa9],
  [0xc3],
  [0x80, 0x68],
  [0xc0, 0xaf],
  [0xed, 0xa0, 0x80],
  [0xf4, 0x90, 0x80, 0x80],
  [0xf0, 0x9f, 0x98],
  [0xff, 0xfe, 0x68],
  [0x00, 0x01, 0x1f],
];

/** Random strings drawn from base64's alphabets, padding, whitespace and stray characters. */
function* randomBase64(count: number): Generator<string> {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_= \r\n!.é';
  let seed = 42;
  for (let index = 0; index < count; index += 1) {
    let text = '';
    for (let length = index % 23; length > 0; length -= 1) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      text += alphabet[seed % alphabet.length];
    }
    yield text;
  }
}

describe('demo buffer', () => {
  it('encodes text as UTF-8 as Node does', () => {
    for (const text of TEXT) {
      expect([...Shim.from(text)]).toEqual([...Buffer.from(text)]);
      expect([...Shim.from(text, 'utf8')]).toEqual([...Buffer.from(text, 'utf8')]);
      expect([...Shim.from(text, 'UTF-8')]).toEqual([...Buffer.from(text, 'utf-8')]);
      expect(Shim.byteLength(text, 'utf8')).toBe(Buffer.byteLength(text, 'utf8'));
    }
  });

  it('decodes base64 as leniently as Node does', () => {
    for (const text of [...BASE64, ...randomBase64(500)]) {
      expect([...Shim.from(text, 'base64')], JSON.stringify(text)).toEqual([...Buffer.from(text, 'base64')]);
    }
  });

  it('copies bytes and reads them back as UTF-8 as Node does', () => {
    for (const bytes of BYTES) {
      const source = Uint8Array.from(bytes);
      const copy = Shim.from(source);
      source.fill(0x41);
      expect(copy).toBeInstanceOf(Uint8Array);
      expect(copy.length).toBe(bytes.length);
      expect(copy.toString('utf8')).toBe(Buffer.from(bytes).toString('utf8'));
      expect(Shim.from(bytes).toString()).toBe(Buffer.from(bytes).toString());
    }
    expect([...Shim.from([256, -1])]).toEqual([...Buffer.from([256, -1])]);
  });

  it('refuses encodings the server modules do not use', () => {
    expect(() => Shim.from('6869', 'hex')).toThrow(TypeError);
    expect(() => Shim.from('hi').toString('latin1')).toThrow(TypeError);
  });

  it('keeps toString out of the bytes it enumerates', () => {
    expect(Object.keys(Shim.from('hi'))).toEqual(['0', '1']);
  });
});
