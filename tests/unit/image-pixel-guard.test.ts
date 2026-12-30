import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';

const ocr = vi.hoisted(() => ({
  recognize: vi.fn(async () => ({ data: { text: 'OCR reached' } })),
  terminate: vi.fn(async () => undefined),
}));

vi.mock('tesseract.js', () => ({
  createWorker: vi.fn(async () => ocr),
}));

import { extractText } from '../../server/src/lib/extract.js';
import { sampleImage } from '../sample-files.js';

const MAX_IMAGE_PIXELS = 64_000_000;

function png(width: number, height: number): Buffer {
  const image = Buffer.alloc(33);
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  image.writeUInt32BE(13, 8);
  image.write('IHDR', 12);
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return image;
}

function jpeg(width: number, height: number): Buffer {
  const image = Buffer.alloc(21);
  image.set([0xff, 0xd8, 0xff, 0xc0]);
  image.writeUInt16BE(17, 4);
  image[6] = 8;
  image.writeUInt16BE(height, 7);
  image.writeUInt16BE(width, 9);
  image[11] = 3;
  return image;
}

function jpegFile(...parts: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts]);
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const segment = Buffer.alloc(4 + payload.length);
  segment.set([0xff, marker]);
  segment.writeUInt16BE(payload.length + 2, 2);
  payload.copy(segment, 4);
  return segment;
}

function webp(type: 'VP8 ' | 'VP8L', width: number, height: number): Buffer {
  const payload = Buffer.alloc(type === 'VP8 ' ? 10 : 5);
  if (type === 'VP8 ') {
    payload.set([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a]);
    payload.writeUInt16LE(width, 6);
    payload.writeUInt16LE(height, 8);
  } else {
    const w = width - 1;
    const h = height - 1;
    payload[0] = 0x2f;
    payload[1] = w & 0xff;
    payload[2] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
    payload[3] = (h >> 2) & 0xff;
    payload[4] = (h >> 10) & 0x0f;
  }
  return webpContainer([[type, payload]]);
}

function webpPayload(type: 'VP8 ' | 'VP8L', width: number, height: number): Buffer {
  const image = webp(type, width, height);
  return image.subarray(20, 20 + image.readUInt32LE(16));
}

function webpChunk(type: string, payload: Buffer): Buffer {
  const chunk = Buffer.alloc(8 + payload.length + (payload.length & 1));
  chunk.write(type, 0);
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function webpContainer(chunks: Array<[string, Buffer]>): Buffer {
  const body = Buffer.concat([
    Buffer.from('WEBP'),
    ...chunks.map(([type, payload]) => webpChunk(type, payload)),
  ]);
  const image = Buffer.alloc(8 + body.length);
  image.write('RIFF', 0);
  image.writeUInt32LE(body.length, 4);
  body.copy(image, 8);
  return image;
}

function extendedWebp(
  canvasWidth: number,
  canvasHeight: number,
  codecType: 'VP8 ' | 'VP8L',
  codecWidth: number,
  codecHeight: number,
  animated = false,
): Buffer {
  const extendedHeader = Buffer.alloc(10);
  if (animated) extendedHeader[0] = 0x02;
  for (const [dimension, value] of [[4, canvasWidth - 1], [7, canvasHeight - 1]] as const) {
    extendedHeader[dimension] = value & 0xff;
    extendedHeader[dimension + 1] = (value >> 8) & 0xff;
    extendedHeader[dimension + 2] = (value >> 16) & 0xff;
  }
  const encoded = webp(codecType, codecWidth, codecHeight);
  const codecData = encoded.subarray(20, 20 + encoded.readUInt32LE(16));
  if (!animated) {
    return webpContainer([['VP8X', extendedHeader], [codecType, codecData]]);
  }
  const frameHeader = Buffer.alloc(16);
  frameHeader.writeUIntLE(codecWidth - 1, 6, 3);
  frameHeader.writeUIntLE(codecHeight - 1, 9, 3);
  frameHeader.writeUIntLE(100, 12, 3);
  const frame = Buffer.concat([frameHeader, webpChunk(codecType, codecData)]);
  return webpContainer([['VP8X', extendedHeader], ['ANMF', frame]]);
}

function sampleWebp(): Buffer {
  const canvas = createCanvas(100, 50);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#111111';
  context.fillRect(10, 10, 80, 30);
  return canvas.toBuffer('image/webp');
}

describe('decoded image pixel guard', () => {
  beforeEach(() => {
    ocr.recognize.mockClear();
    ocr.terminate.mockClear();
  });

  it('passes real JPEG and WebP fixtures to OCR', async () => {
    const jpegResult = await extractText(sampleImage(['JPEG OCR path'], 'image/jpeg'));
    expect(jpegResult).toEqual({ text: 'OCR reached', source: 'scan' });
    expect(ocr.recognize).toHaveBeenCalledOnce();

    ocr.recognize.mockClear();
    const webpResult = await extractText(sampleWebp());
    expect(webpResult).toEqual({ text: 'OCR reached', source: 'scan' });
    expect(ocr.recognize).toHaveBeenCalledOnce();
  });

  it('allows an image exactly at the pixel budget through to OCR', async () => {
    const result = await extractText(extendedWebp(8000, 8000, 'VP8 ', 8000, 8000));
    expect(result).toEqual({ text: 'OCR reached', source: 'scan' });
    expect(ocr.recognize).toHaveBeenCalledOnce();
  });

  it('rejects empty or incomplete JPEG marker and frame headers', async () => {
    const invalid = [
      Buffer.from([0xff, 0xd8, 0xff]),
      jpegFile(Buffer.from([0xff, 0x00])),
      jpegFile(Buffer.from([0xff, 0xda, 0x00, 0x02])),
      jpegFile(Buffer.from([0xff, 0xd9, 0x00, 0x02])),
      jpegFile(Buffer.from([0xff, 0xe0])),
      jpegFile(Buffer.from([0xff, 0xe0, 0x00, 0x01])),
      jpegFile(Buffer.from([0xff, 0xe0, 0x00, 0x04])),
      jpegFile(Buffer.from([0xff, 0xc0, 0x00, 0x07, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03])),
      jpegFile(Buffer.from([0xff, 0xc0, 0x00, 0x08, 0x08, 0x00, 0x01, 0x00, 0x01, 0x00])),
      jpegFile(Buffer.from([0xff, 0xc0, 0x00, 0x08, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01])),
      jpegFile(jpegSegment(0xe0, Buffer.alloc(0))),
      jpegFile(jpegSegment(0xe0, Buffer.alloc(0)), Buffer.from([0x11])),
    ];
    for (const image of invalid) {
      await expect(extractText(image)).rejects.toThrow('That image could not be read');
    }
  });

  it('continues past standalone JPEG markers before reading dimensions', async () => {
    const frame = jpeg(10, 10).subarray(2);
    const image = jpegFile(Buffer.from([0xff, 0x01, 0xff, 0xd0]), frame);
    await expect(extractText(image)).resolves.toEqual({ text: 'OCR reached', source: 'scan' });
  });

  it('rejects PNG, JPEG, and every supported WebP bitstream above the decode budget', async () => {
    const excessive = [
      png(8001, 8000),
      jpeg(8001, 8000),
      extendedWebp(8001, 8000, 'VP8 ', 8001, 8000),
      webp('VP8 ', 8001, 8000),
      webp('VP8L', 8001, 8000),
    ];
    for (const image of excessive) {
      await expect(extractText(image)).rejects.toThrow(`at most ${MAX_IMAGE_PIXELS} pixels`);
    }
  });

  it('rejects VP8X images whose embedded codec dimensions disagree with the canvas', async () => {
    for (const codecType of ['VP8 ', 'VP8L'] as const) {
      const mismatched = extendedWebp(100, 100, codecType, 8001, 8000);
      await expect(extractText(mismatched)).rejects.toThrow('That image could not be read');
    }
  });

  it('fails closed on animated WebP instead of trusting only the canvas size', async () => {
    const animated = extendedWebp(100, 100, 'VP8 ', 8001, 8000, true);
    await expect(extractText(animated)).rejects.toThrow('That image could not be read');
  });

  it('rejects invalid WebP signatures, RIFF sizes, chunks, and extended headers', async () => {
    const header = Buffer.alloc(10);
    header[4] = 0;
    header[7] = 0;
    const malformedChunk = webpContainer([['JUNK', Buffer.from([1, 2])]]);
    malformedChunk.writeUInt32LE(100, 16);
    const paddedChunk = webpContainer([['JUNK', Buffer.from([1])]]);
    const missingPadding = Buffer.from(paddedChunk.subarray(0, paddedChunk.length - 1));
    missingPadding.writeUInt32LE(missingPadding.length - 8, 4);
    const duplicateHeader = webpContainer([
      ['VP8X', header],
      ['VP8X', header],
      ['VP8 ', webpPayload('VP8 ', 1, 1)],
    ]);
    const invalidFlags = Buffer.from(extendedWebp(1, 1, 'VP8 ', 1, 1));
    invalidFlags[20] = 0x40;
    const nonzeroReserved = Buffer.from(extendedWebp(1, 1, 'VP8 ', 1, 1));
    nonzeroReserved[21] = 1;
    const invalidExtendedType = webpContainer([['VP8X', Buffer.alloc(9)]]);
    const invalidAnimationChunk = webpContainer([
      ['VP8X', header],
      ['ANIM', Buffer.alloc(6)],
    ]);
    const unknownExtendedChunk = webpContainer([
      ['VP8X', header],
      ['JUNK', Buffer.from([1])],
      ['VP8 ', webpPayload('VP8 ', 1, 1)],
    ]);
    const imageWithTrailingByte = webpContainer([['VP8 ', webpPayload('VP8 ', 1, 1)]]);
    const trailingByte = Buffer.concat([imageWithTrailingByte, Buffer.from([0])]);
    trailingByte.writeUInt32LE(trailingByte.length - 8, 4);

    const invalid = [
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45]),
      Buffer.from('RIFF0000WEXX'),
      Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBP'),
      webpContainer([['JUNK', Buffer.from([1, 2])]]),
      malformedChunk,
      missingPadding,
      duplicateHeader,
      invalidFlags,
      nonzeroReserved,
      invalidExtendedType,
      invalidAnimationChunk,
      unknownExtendedChunk,
      trailingByte,
    ];
    for (const image of invalid) {
      await expect(extractText(image)).rejects.toThrow('That image could not be read');
    }
  });

  it('passes allowed WebP metadata chunks to OCR', async () => {
    const header = Buffer.alloc(10);
    header[4] = 0;
    header[7] = 0;
    const image = webpContainer([
      ['VP8X', header],
      ['ICCP', Buffer.from([1])],
      ['VP8 ', webpPayload('VP8 ', 1, 1)],
    ]);
    await expect(extractText(image)).resolves.toEqual({ text: 'OCR reached', source: 'scan' });
  });

  it('rejects duplicate WebP codecs', async () => {
    for (const type of ['VP8 ', 'VP8L'] as const) {
      const payload = webpPayload(type, 1, 1);
      const image = webpContainer([[type, payload], [type, payload]]);
      await expect(extractText(image)).rejects.toThrow('That image could not be read');
    }
  });

  it('rejects zero-width or zero-height PNG dimensions', async () => {
    await expect(extractText(png(0, 1))).rejects.toThrow('That image could not be read');
    await expect(extractText(png(1, 0))).rejects.toThrow('That image could not be read');
  });

  it('rejects incomplete or inconsistent image headers before attempting OCR', async () => {
    const truncatedPng = png(8001, 8000).subarray(0, 24);
    const truncatedJpeg = jpeg(8001, 8000).subarray(0, 8);
    const truncatedWebp = extendedWebp(8001, 8000, 'VP8 ', 8001, 8000).subarray(0, 24);
    for (const image of [truncatedPng, truncatedJpeg, truncatedWebp]) {
      await expect(extractText(image)).rejects.toThrow('That image could not be read');
    }
  });
});
