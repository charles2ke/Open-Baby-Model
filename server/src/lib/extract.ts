import { createRequire } from 'node:module';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { strFromU8, unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import { createWorker, type Worker as OcrWorker } from 'tesseract.js';

import { BoundedText, FileError, FileTooLargeError, fileKind, type ConvertedText } from './formats.js';

/**
 * Reads the text of PDF and Office files and scans. Everything runs on this
 * machine: the fonts, character maps and OCR language data come from installed
 * packages, and nothing is downloaded. The files are untrusted, so this module
 * is run in a worker thread that is stopped when it takes too long; see
 * `extraction.ts`.
 */

/** Ends each page of a PDF's text, as `pdftotext` does, so citations can name the page. */
const PAGE_END = '\f';

const MAX_PDF_PAGES = 500;
/** OCR takes seconds a page, so a scanned PDF may have far fewer pages. */
const MAX_OCR_PAGES = 30;
/** Largest page rendered for OCR: an A4 page at 200 dots per inch is under 4 million pixels. */
const MAX_PAGE_PIXELS = 8_000_000;
const OCR_SCALE = 200 / 72;
/** Largest picture on a page that is decoded: an A4 page scanned at 600 dots per inch is 35 million pixels. */
const MAX_IMAGE_PIXELS = 64_000_000;
/** Image headers are parsed without decoding and within a small, fixed amount of input. */
const MAX_IMAGE_HEADER_BYTES = 1024 * 1024;
const MAX_IMAGE_HEADER_CHUNKS = 4096;
/** A page with less text than this is treated as a scan, such as one holding only a page number. */
const MIN_PAGE_TEXT = 16;
/** Most a file may unpack to, so that a small archive cannot fill the memory. */
const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;

const require = createRequire(import.meta.url);

/**
 * Rejoins sentences that were only split to fit the width of the page, which
 * would otherwise be quoted in halves. A line is joined to the next when that
 * one goes on in lower case, or when it ends in a word no sentence ends with.
 */
export function reflow(text: string): string {
  return text
    .replace(/([a-z])-\n(?=[a-z])/g, '$1')
    .replace(/([^\n.!?:;])\n(?=[a-z])/g, '$1 ')
    .replace(/(,|\b(?:an?|the|of|to|in|on|for|and|or|is|was|are|were|by|with|at|from))\n(?=\S)/g, '$1 ');
}

/* ------------------------------------------------------------------ OCR */

/** Starts Tesseract with the English data installed beside it, so nothing is fetched or cached. */
async function startOcr(): Promise<OcrWorker> {
  const data = path.dirname(require.resolve('@tesseract.js-data/eng/package.json'));
  return createWorker('eng', 1, {
    langPath: path.join(data, '4.0.0_best_int'),
    cacheMethod: 'none',
    gzip: true,
    // Without a handler, tesseract.js throws outside any promise and ends the process.
    errorHandler: () => undefined,
  });
}

async function recognise(ocr: OcrWorker, image: Buffer): Promise<string> {
  const { data } = await ocr.recognize(image);
  return reflow(data.text.replace(/\n{2,}/g, '\n').trim());
}

type ImageDimensions = { width: number; height: number };

function pngDimensions(data: Uint8Array): ImageDimensions | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    return undefined;
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function jpegDimensions(data: Uint8Array): ImageDimensions | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  for (let chunks = 0; chunks < MAX_IMAGE_HEADER_CHUNKS && offset < Math.min(bytes.length, MAX_IMAGE_HEADER_BYTES); chunks += 1) {
    if (bytes[offset] !== 0xff) return undefined;
    while (bytes[offset] === 0xff && offset < Math.min(bytes.length, MAX_IMAGE_HEADER_BYTES)) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined || marker === 0x00 || marker === 0xda || marker === 0xd9) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length || offset + 2 > MAX_IMAGE_HEADER_BYTES) return undefined;
    const length = bytes.readUInt16BE(offset);
    if (
      length < 2 ||
      offset + length > bytes.length ||
      offset + length > MAX_IMAGE_HEADER_BYTES
    ) {
      return undefined;
    }
    const isStartOfFrame =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isStartOfFrame) {
      if (length < 8) return undefined;
      const components = bytes[offset + 7] as number;
      if (components === 0 || length < 8 + components * 3) return undefined;
      return {
        height: bytes.readUInt16BE(offset + 3),
        width: bytes.readUInt16BE(offset + 5),
      };
    }
    offset += length;
  }
  return undefined;
}

function webpDimensions(data: Uint8Array): ImageDimensions | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return undefined;
  }
  const riffEnd = bytes.readUInt32LE(4) + 8;
  if (riffEnd > bytes.length || riffEnd < 12) return undefined;
  let offset = 12;
  let extended = false;
  let canvas: ImageDimensions | undefined;
  let codec: ImageDimensions | undefined;
  for (let chunks = 0; chunks < MAX_IMAGE_HEADER_CHUNKS && offset + 8 <= riffEnd; chunks += 1) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > riffEnd || end > bytes.length || end + (length & 1) > riffEnd) return undefined;
    if (type === 'VP8X') {
      if (offset !== 12 || extended || length !== 10) return undefined;
      const flags = bytes[start] as number;
      if ((flags & 0xc1) !== 0 || (flags & 0x02) !== 0 || bytes[start + 1] !== 0 || bytes[start + 2] !== 0 || bytes[start + 3] !== 0) {
        return undefined;
      }
      extended = true;
      canvas = {
        width: 1 + bytes[start + 4]! + (bytes[start + 5]! << 8) + (bytes[start + 6]! << 16),
        height: 1 + bytes[start + 7]! + (bytes[start + 8]! << 8) + (bytes[start + 9]! << 16),
      };
    } else if (type === 'VP8 ' && length >= 10 && (bytes[start]! & 1) === 0 && bytes[start + 3] === 0x9d && bytes[start + 4] === 0x01 && bytes[start + 5] === 0x2a) {
      if (codec) return undefined;
      codec = {
        width: bytes.readUInt16LE(start + 6) & 0x3fff,
        height: bytes.readUInt16LE(start + 8) & 0x3fff,
      };
    } else if (type === 'VP8L' && length >= 5 && bytes[start] === 0x2f && (bytes[start + 4]! >> 5) === 0) {
      if (codec) return undefined;
      codec = {
        width: 1 + bytes[start + 1]! + ((bytes[start + 2]! & 0x3f) << 8),
        height: 1 + (bytes[start + 2]! >> 6) + (bytes[start + 3]! << 2) + ((bytes[start + 4]! & 0x0f) << 10),
      };
    } else if (
      type === 'ANMF' ||
      type === 'ANIM' ||
      (!extended && type !== 'VP8 ' && type !== 'VP8L') ||
      (extended && type !== 'ICCP' && type !== 'ALPH' && type !== 'EXIF' && type !== 'XMP ')
    ) {
      return undefined;
    }
    offset = end + (length & 1);
  }
  if (offset !== riffEnd || !codec) return undefined;
  if (extended) {
    if (!canvas || canvas.width !== codec.width || canvas.height !== codec.height) return undefined;
    return canvas;
  }
  return codec;
}

function imageDimensions(data: Uint8Array): ImageDimensions | undefined {
  if (data[0] === 0x89) return pngDimensions(data);
  if (data[0] === 0xff) return jpegDimensions(data);
  return webpDimensions(data);
}

async function readImage(data: Uint8Array, maxOutputBytes: number): Promise<ConvertedText> {
  const dimensions = imageDimensions(data);
  if (
    !dimensions ||
    dimensions.width === 0 ||
    dimensions.height === 0
  ) {
    throw new FileError('That image could not be read');
  }
  if (dimensions.width > Math.floor(MAX_IMAGE_PIXELS / dimensions.height)) {
    throw new FileError(`An image can have at most ${MAX_IMAGE_PIXELS} pixels`);
  }
  const ocr = await startOcr();
  try {
    const output = new BoundedText(maxOutputBytes);
    output.append(await recognise(ocr, Buffer.from(data)));
    return { text: output.toString(), source: 'scan' };
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError('That image could not be read');
  } finally {
    await ocr.terminate();
  }
}

/* ------------------------------------------------------------------ PDF */

type PdfPage = Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>['promise']>['getPage']>>;

async function pageText(page: PdfPage): Promise<string> {
  const { items } = await page.getTextContent();
  return reflow(
    (items as TextItem[])
      .map((item) => `${item.str}${item.hasEOL ? '\n' : ''}`)
      .join('')
      .replaceAll(PAGE_END, ' ')
      .trim(),
  );
}

async function renderPage(page: PdfPage): Promise<Buffer> {
  const size = page.getViewport({ scale: 1 });
  const scale = Math.min(OCR_SCALE, Math.sqrt(MAX_PAGE_PIXELS / (size.width * size.height)));
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
  return canvas.toBuffer('image/png');
}

async function readPdf(data: Uint8Array, maxOutputBytes: number): Promise<ConvertedText> {
  const assets = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const loading = getDocument({
    // pdf.js takes ownership of the bytes it is given, and refuses a Node Buffer.
    data: Uint8Array.from(data),
    cMapUrl: `${assets}/cmaps/`,
    standardFontDataUrl: `${assets}/standard_fonts/`,
    wasmUrl: `${assets}/wasm/`,
    iccUrl: `${assets}/iccs/`,
    maxImageSize: MAX_IMAGE_PIXELS,
    verbosity: 0,
  });
  let ocr: OcrWorker | undefined;
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new FileError(`A PDF can have at most ${MAX_PDF_PAGES} pages`);
    }
    const pages: string[] = [];
    const scanned: number[] = [];
    let pageBytes = 0;
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const text = await pageText(page);
      if (text.length < MIN_PAGE_TEXT) {
        scanned.push(number);
      }
      pages.push(text);
      pageBytes += Buffer.byteLength(text, 'utf8') + Buffer.byteLength(`\n${PAGE_END}`, 'utf8');
      if (pageBytes > maxOutputBytes) throw new FileTooLargeError();
      page.cleanup();
    }
    if (scanned.length > MAX_OCR_PAGES) {
      throw new FileError(
        `${scanned.length} pages of that PDF have no text and would need OCR, which is limited to ${MAX_OCR_PAGES} pages. Split it into smaller files.`,
      );
    }
    let recognised = false;
    for (const number of scanned) {
      ocr ??= await startOcr();
      const page = await pdf.getPage(number);
      const text = await recognise(ocr, await renderPage(page));
      // The page's own few characters are kept when OCR finds nothing more.
      if (text) {
        pageBytes += Buffer.byteLength(text, 'utf8') - Buffer.byteLength(pages[number - 1] as string, 'utf8');
        if (pageBytes > maxOutputBytes) throw new FileTooLargeError();
        pages[number - 1] = text;
        recognised = true;
      }
      page.cleanup();
    }
    const output = new BoundedText(maxOutputBytes);
    for (const text of pages) output.append(`${text}\n${PAGE_END}`);
    return {
      text: output.toString(),
      source: recognised ? 'scan' : 'pdf',
    };
  } catch (error) {
    if (error instanceof FileError) {
      throw error;
    }
    throw new FileError(
      (error as Error).name === 'PasswordException'
        ? 'That PDF is protected with a password. Save a copy without one and import that.'
        : 'That PDF could not be read',
    );
  } finally {
    await ocr?.terminate();
    await loading.destroy();
  }
}

/* --------------------------------------------------------------- Office */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (entity, hex, decimal, name) => {
    if (name) {
      return ENTITIES[name] ?? entity;
    }
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

interface XmlToken {
  /** An element's name without its namespace, or `undefined` for text. */
  name?: string;
  kind: 'open' | 'close' | 'empty' | 'text';
  /** The text, or the element's attributes as written. */
  value: string;
}

/**
 * Walks through XML once from start to end. Office files only need their
 * elements in order, and never resolving declared entities or DTDs means an
 * untrusted file cannot use them to expand or to reach other files.
 */
function* xmlTokens(xml: string): Generator<XmlToken> {
  let cursor = 0;
  while (cursor < xml.length) {
    const open = xml.indexOf('<', cursor);
    const textEnd = open < 0 ? xml.length : open;
    if (textEnd > cursor) {
      yield { kind: 'text', value: decodeEntities(xml.slice(cursor, textEnd)) };
    }
    const close = open < 0 ? -1 : xml.indexOf('>', open);
    if (close < 0) {
      return;
    }
    const tag = xml.slice(open + 1, close);
    const name = /^\/?(?:[\w.-]+:)?([\w.-]+)/.exec(tag);
    if (name) {
      yield {
        name: name[1],
        kind: tag.startsWith('/') ? 'close' : tag.endsWith('/') ? 'empty' : 'open',
        value: tag.slice(name[0].length),
      };
    }
    cursor = close + 1;
  }
}

function attribute(attributes: string, name: string): string | undefined {
  const found = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes);
  return found ? decodeEntities(found[1] as string) : undefined;
}

function relationshipAttribute(attributes: string, name: string): string | undefined {
  const found = new RegExp(`(?:^|\\s)${name}=(["'])([\\s\\S]*?)\\1`).exec(attributes);
  return found ? decodeEntities(found[2] as string) : undefined;
}

/**
 * The paragraphs of a Word document or a slide, one per line. A table row
 * becomes a single line, so that a value stays with the label beside it.
 */
function paragraphs(xml: string, maxOutputBytes: number): string {
  const output = new BoundedText(maxOutputBytes);
  let line: string[] = [];
  let cell: string[] = [];
  let inText = false;
  let tables = 0;
  let emitted = false;
  const endLine = (row = false): void => {
    const text = [...line, ...cell].join('');
    let end = text.length;
    if (row) {
      while (end > 0 && (text[end - 1] === ';' || /\s/.test(text[end - 1] as string))) end -= 1;
    }
    const trimmed = text.slice(0, end).trim();
    if (trimmed) {
      if (emitted) output.append('\n');
      output.append(trimmed);
      emitted = true;
    }
    line = [];
    cell = [];
  };
  for (const { name, kind, value } of xmlTokens(xml)) {
    if (kind === 'text') {
      if (inText) cell.push(value);
    } else if (name === 't') {
      inText = kind === 'open';
    } else if (name === 'tbl') {
      if (kind === 'open') tables += 1;
      else if (kind === 'close') tables -= 1;
    } else if (name === 'tab' || name === 'br' || name === 'cr') {
      if (name === 'tab' || tables > 0) cell.push(' ');
      else endLine();
    } else if (kind === 'close' && name === 'p') {
      if (tables > 0) cell.push(' ');
      else endLine();
    } else if (kind !== 'open' && name === 'tc') {
      line.push(cell.join('').trimEnd(), '; ');
      cell = [];
    } else if (kind === 'open' && name === 'tr' && tables > 1 && (line.length || cell.length)) {
      endLine(true);
    } else if (kind !== 'open' && name === 'tr') {
      endLine(true);
    }
  }
  endLine();
  return output.toString();
}

type ExcelStyle = { kind: 'date' | 'time' | 'duration'; format: string } | undefined;

const BUILT_IN_FORMATS: Record<number, ExcelStyle> = {
  14: { kind: 'date', format: 'm/d/yy' },
  15: { kind: 'date', format: 'd-mmm-yy' },
  16: { kind: 'date', format: 'd-mmm' },
  17: { kind: 'date', format: 'mmm-yy' },
  18: { kind: 'time', format: 'h:mm' },
  19: { kind: 'time', format: 'h:mm:ss' },
  20: { kind: 'time', format: 'h:mm' },
  21: { kind: 'time', format: 'h:mm:ss' },
  22: { kind: 'date', format: 'm/d/yy h:mm' },
  45: { kind: 'time', format: 'mm:ss' },
  46: { kind: 'duration', format: '[h]:mm:ss' },
  47: { kind: 'time', format: 'mmss.0' },
};

function customExcelStyle(format: string): ExcelStyle {
  const visible = format.replace(/"[^"]*"|\\.|_.|\*./g, '');
  const elapsed = /\[(h+|m+|s+)\]/i.test(visible);
  const tokens = visible.replace(/\[[^\]]*\]/g, '');
  const hasTime = /[hs]/i.test(tokens) || elapsed;
  const hasDate = /[yd]/i.test(tokens) || (/m/i.test(tokens) && !hasTime);
  if (elapsed) return { kind: 'duration', format: visible };
  if (hasDate) return { kind: 'date', format: visible };
  if (hasTime) return { kind: 'time', format: visible };
  return undefined;
}

/** Which cell styles of a workbook display dates, times, or elapsed durations. */
function dateStyles(xml: string): ExcelStyle[] {
  const custom = new Map<number, ExcelStyle>();
  const styles: ExcelStyle[] = [];
  let inCellStyles = false;
  for (const { name, kind, value } of xmlTokens(xml)) {
    if (name === 'numFmt') {
      custom.set(Number(attribute(value, 'numFmtId')), customExcelStyle(attribute(value, 'formatCode') ?? ''));
    } else if (name === 'cellXfs') {
      inCellStyles = kind === 'open';
    } else if (name === 'xf' && kind !== 'close' && inCellStyles) {
      const id = Number(attribute(value, 'numFmtId'));
      styles.push(custom.get(id) ?? BUILT_IN_FORMATS[id]);
    }
  }
  return styles;
}

/** Excel counts days from 1899-12-30, or from 1904-01-01 in some older Mac workbooks. */
function excelDate(serial: number, from1904: boolean): string {
  const date = new Date(Math.round((serial - (from1904 ? 24107 : 25569)) * 86_400_000));
  if (Number.isNaN(date.getTime())) {
    return String(serial);
  }
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
}

function excelTime(serial: number, format: string, duration: boolean): string {
  if (!Number.isFinite(serial)) return String(serial);
  const fractionDigits = /\.(0+|#+|\?+)/.exec(format)?.[1].length ?? 0;
  const scale = 10 ** fractionDigits;
  const units = Math.round(Math.abs(serial) * 86_400 * scale);
  if (!Number.isFinite(units) || units > Number.MAX_SAFE_INTEGER) return String(serial);
  const totalSeconds = Math.floor(units / scale);
  const remainder = units % scale;
  const displayedSeconds = duration ? totalSeconds : totalSeconds % 86_400;
  const hourToken = /\[h+\]|h+/i.exec(format)?.[0];
  const minuteToken = /m+/i.exec(format)?.[0];
  const secondToken = /s+/i.exec(format)?.[0];
  const hasHours = Boolean(hourToken);
  const hasMinutes = Boolean(minuteToken);
  const hasSeconds = Boolean(secondToken);
  const hours = Math.floor(displayedSeconds / 3600);
  const minutes = duration && !hasHours
    ? Math.floor(displayedSeconds / 60)
    : Math.floor(displayedSeconds / 60) % 60;
  const seconds = displayedSeconds % 60;
  const pad = (value: number, token: string): string => {
    const width = token.replace(/^\[|\]$/g, '').length;
    return width > 1 ? String(value).padStart(width, '0') : String(value);
  };
  const values: string[] = [];
  if (hasHours) values.push(pad(hours, hourToken as string));
  if (hasMinutes) values.push(pad(minutes, minuteToken as string));
  if (hasSeconds) {
    let value = pad(seconds, secondToken as string);
    if (fractionDigits > 0) value += `.${String(remainder).padStart(fractionDigits, '0').slice(0, fractionDigits)}`;
    values.push(value);
  }
  const rendered = values.join(format.includes(':') ? ':' : '');
  return `${serial < 0 ? '-' : ''}${rendered}`;
}

function sharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let current = '';
  let inText = false;
  for (const { name, kind, value } of xmlTokens(xml)) {
    if (kind === 'text') {
      current += inText ? value : '';
    } else if (name === 't') {
      inText = kind === 'open';
    } else if (name === 'si' && kind !== 'open') {
      strings.push(current);
      current = '';
    }
  }
  return strings;
}

/** The column of a cell reference such as `AB12`, counted from 0. */
function columnOf(reference: string): number {
  const letters = /^[A-Z]{1,3}/.exec(reference)?.[0] ?? 'A';
  return [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

interface SheetRow {
  cells: Map<number, string>;
  length: number;
}

function* sheetRows(xml: string, strings: string[], dates: ExcelStyle[], from1904: boolean): Generator<SheetRow> {
  let row: SheetRow = { cells: new Map(), length: 0 };
  let cell: { column: number; type: string; style: ExcelStyle } = { column: 0, type: '', style: undefined };
  let current = '';
  let inValue = false;
  for (const { name, kind, value } of xmlTokens(xml)) {
    if (kind === 'text') {
      current += inValue ? value : '';
    } else if (name === 'v' || name === 't') {
      inValue = kind === 'open';
    } else if (name === 'c' && kind === 'open') {
      const reference = relationshipAttribute(value, 'r');
      cell = {
        column: reference === undefined ? row.length : columnOf(reference),
        type: relationshipAttribute(value, 't') ?? '',
        style: dates[Number(relationshipAttribute(value, 's') ?? 0)],
      };
      current = '';
    } else if (name === 'c' && kind === 'close') {
      if (cell.type === 's') {
        current = strings[Number(current)] ?? '';
      } else if (cell.type === 'b') {
        current = current === '1' ? 'yes' : 'no';
      } else if ((cell.type === '' || cell.type === 'n') && cell.style && current !== '') {
        current = cell.style.kind === 'date'
          ? excelDate(Number(current), from1904)
          : excelTime(Number(current), cell.style.format, cell.style.kind === 'duration');
      }
      row.cells.set(cell.column, current);
      row.length = Math.max(row.length, cell.column + 1);
    } else if (name === 'row' && kind === 'close') {
      yield row;
      row = { cells: new Map(), length: 0 };
    }
  }
}

/** Orders `slide2.xml` before `slide10.xml`. */
function byNumber(a: string, b: string): number {
  return Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1]);
}

function readWorkbook(xml: (name: string) => string, sheets: string[], maxOutputBytes: number): string {
  const strings = sharedStrings(xml('xl/sharedStrings.xml'));
  const dates = dateStyles(xml('xl/styles.xml'));
  const workbook = xml('xl/workbook.xml');
  const from1904 = /<(?:\w+:)?workbookPr\b[^>]*\bdate1904=(["'])(?:1|true)\1/.test(workbook);
  const targets = new Map<string, string>();
  for (const { name, value } of xmlTokens(xml('xl/_rels/workbook.xml.rels'))) {
    if (name === 'Relationship') {
      targets.set(`xl/${(attribute(value, 'Target') ?? '').replace(/^\/?xl\//, '')}`, attribute(value, 'Id') ?? '');
    }
  }
  const names = new Map<string, string>();
  for (const { name, value } of xmlTokens(workbook)) {
    if (name === 'sheet') {
      names.set(attribute(value, 'r:id') ?? '', attribute(value, 'name') ?? '');
    }
  }
  const output = new BoundedText(maxOutputBytes);
  let hasSheet = false;
  sheets.forEach((file, index) => {
    let started = false;
    let emitted = false;
    const start = (): void => {
      if (hasSheet) output.append('\n');
      const title = names.get(targets.get(file) ?? '') || String(index + 1);
      output.append(`Sheet ${title}\n`);
      hasSheet = true;
      started = true;
    };
    const emit = (row: SheetRow): void => {
      if (emitted) output.append('\n');
      let first = true;
      let previousColumn = -1;
      for (const [column, raw] of [...row.cells].sort(([a], [b]) => a - b)) {
        const cell = raw.replace(/\s+/g, ' ').trim();
        if (!cell) continue;
        if (!first) output.append('; ');
        first = false;
        if (column > previousColumn + 1) {
          output.append(`[column ${column + 1}] `);
        }
        output.append(cell);
        previousColumn = column;
      }
      emitted = true;
    };
    for (const row of sheetRows(xml(file), strings, dates, from1904)) {
      let filled = false;
      for (const cell of row.cells.values()) {
        if (/\S/.test(cell)) {
          filled = true;
          break;
        }
      }
      if (!filled) continue;
      if (!started) {
        start();
      }
      emit(row);
    }
  });
  return output.toString();
}

/** Reads only Word headers and footers referenced through internal relationships. */
function referencedWordParts(document: string, relationships: string): string[] {
  const targets = new Map<string, string>();
  for (const { name, value } of xmlTokens(relationships)) {
    if (name !== 'Relationship') continue;
    const type = relationshipAttribute(value, 'Type') ?? '';
    const id = relationshipAttribute(value, 'Id');
    const target = relationshipAttribute(value, 'Target');
    if (
      !id ||
      !target ||
      (!type.endsWith('/header') && !type.endsWith('/footer')) ||
      (relationshipAttribute(value, 'TargetMode') ?? '').toLowerCase() === 'external'
    ) {
      continue;
    }
    if (target.includes('\\') || target.includes('?')) continue;
    let decodedTarget: string;
    try {
      decodedTarget = decodeURIComponent(target.split('#', 1)[0] as string);
    } catch {
      continue;
    }
    if (
      !decodedTarget ||
      decodedTarget.includes('\\') ||
      decodedTarget.includes('\0') ||
      decodedTarget.startsWith('//')
    ) {
      continue;
    }
    const part = path.posix.normalize(
      decodedTarget.startsWith('/') ? decodedTarget.slice(1) : path.posix.join('word', decodedTarget),
    );
    if (part === '..' || part.startsWith('../') || !part.endsWith('.xml')) continue;
    targets.set(id, part);
  }

  const parts: string[] = [];
  const seen = new Set<string>();
  for (const { name, kind, value } of xmlTokens(document)) {
    if ((name !== 'headerReference' && name !== 'footerReference') || kind === 'close') continue;
    const part = targets.get(relationshipAttribute(value, 'r:id') ?? '');
    if (part && !seen.has(part)) {
      parts.push(part);
      seen.add(part);
    }
  }
  return parts;
}

/** Follows a presentation's slide list instead of inferring slide order from filenames. */
function referencedPresentationSlides(
  presentation: string,
  relationships: string,
): { slides: string[]; listed: number; valid: boolean } {
  const targets = new Map<string, string>();
  const relationshipIds = new Set<string>();
  let validRelationships = true;
  for (const { name, kind, value } of xmlTokens(relationships)) {
    if (name !== 'Relationship' || kind === 'close') continue;
    const type = relationshipAttribute(value, 'Type') ?? '';
    const id = relationshipAttribute(value, 'Id');
    const target = relationshipAttribute(value, 'Target');
    if (!type.endsWith('/slide')) continue;
    if (
      !id ||
      !target ||
      (relationshipAttribute(value, 'TargetMode') ?? '').toLowerCase() === 'external'
    ) {
      validRelationships = false;
      continue;
    }
    if (relationshipIds.has(id)) {
      validRelationships = false;
      continue;
    }
    relationshipIds.add(id);
    if (target.includes('\\') || target.includes('?')) {
      validRelationships = false;
      continue;
    }
    let decodedTarget: string;
    try {
      decodedTarget = decodeURIComponent(target.split('#', 1)[0] as string);
    } catch {
      validRelationships = false;
      continue;
    }
    if (
      !decodedTarget ||
      decodedTarget.includes('\\') ||
      decodedTarget.includes('?') ||
      decodedTarget.includes('\0') ||
      decodedTarget.startsWith('//')
    ) {
      validRelationships = false;
      continue;
    }
    const part = path.posix.normalize(
      decodedTarget.startsWith('/')
        ? decodedTarget.slice(1)
        : path.posix.join('ppt', decodedTarget),
    );
    if (
      part === '..' ||
      part.startsWith('../') ||
      !/^ppt\/slides\/[^/]+\.xml$/.test(part)
    ) {
      validRelationships = false;
      continue;
    }
    targets.set(id, part);
  }

  const slides: string[] = [];
  const seen = new Set<string>();
  let listed = 0;
  for (const { name, kind, value } of xmlTokens(presentation)) {
    if (name !== 'sldId' || kind === 'close') continue;
    listed += 1;
    const id = relationshipAttribute(value, 'r:id');
    if (!id) return { slides, listed, valid: false };
    const part = targets.get(id);
    if (!part || seen.has(part)) return { slides, listed, valid: false };
    slides.push(part);
    seen.add(part);
  }
  return { slides, listed, valid: validRelationships && listed > 0 && slides.length === listed };
}

/** The parts of an Office file that hold its text. */
const OFFICE_PART =
  /^(?:word\/(?:document|footnotes|endnotes)|ppt\/(?:slides\/[^/]+|notesSlides\/notesSlide\d+)|xl\/(?:workbook|sharedStrings|styles|worksheets\/sheet\d+))\.xml$|^(?:word\/_rels\/document\.xml\.rels|ppt\/presentation\.xml|ppt\/_rels\/presentation\.xml\.rels|xl\/_rels\/workbook\.xml\.rels)$/;

function readOffice(data: Uint8Array, maxOutputBytes: number): ConvertedText {
  let unzipped = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, {
      filter: ({ name, originalSize }) => {
        if (!OFFICE_PART.test(name)) {
          return false;
        }
        unzipped += originalSize;
        if (unzipped > MAX_UNZIPPED_BYTES) {
          throw new FileError('That file is too large once it is unpacked');
        }
        return true;
      },
    });
  } catch (error) {
    throw error instanceof FileError ? error : new FileError('That file could not be read');
  }
  const xml = (name: string): string => (files[name] ? strFromU8(files[name]) : '');
  const output = new BoundedText(maxOutputBytes);
  let outputBytes = 0;
  let hasOutput = false;
  const append = (text: string): void => {
    output.append(text);
    outputBytes += Buffer.byteLength(text, 'utf8');
  };
  const appendParagraphs = (part: string): void => {
    const reserveSeparator = hasOutput ? 1 : 0;
    const text = paragraphs(part, maxOutputBytes - outputBytes - reserveSeparator);
    if (!text) return;
    if (hasOutput) append('\n');
    append(text);
    hasOutput = true;
  };
  const parts = (prefix: string): string[] =>
    Object.keys(files).filter((name) => name.startsWith(prefix)).sort(byNumber);
  if (files['word/document.xml']) {
    const document = xml('word/document.xml');
    const relatedParts = referencedWordParts(document, xml('word/_rels/document.xml.rels'));
    const missingParts = new Set(relatedParts.filter((part) => !files[part]));
    if (missingParts.size > 0) {
      try {
        const relatedFiles = unzipSync(data, {
          filter: ({ name, originalSize }) => {
            if (!missingParts.has(name)) return false;
            unzipped += originalSize;
            if (unzipped > MAX_UNZIPPED_BYTES) {
              throw new FileError('That file is too large once it is unpacked');
            }
            return true;
          },
        });
        Object.assign(files, relatedFiles);
      } catch (error) {
        throw error instanceof FileError ? error : new FileError('That file could not be read');
      }
    }
    for (const part of [
      document,
      ...relatedParts.map(xml),
      xml('word/footnotes.xml'),
      xml('word/endnotes.xml'),
    ]) {
      appendParagraphs(part);
    }
    return { text: output.toString(), source: 'docx' };
  }
  const fallbackSlides = parts('ppt/slides/');
  const hasPresentation = files['ppt/presentation.xml'] !== undefined;
  const hasRelationships = files['ppt/_rels/presentation.xml.rels'] !== undefined;
  let slides = fallbackSlides;
  if (hasPresentation || hasRelationships) {
    if (!hasPresentation || !hasRelationships) {
      throw new FileError('That presentation could not be read');
    }
    const related = referencedPresentationSlides(
      xml('ppt/presentation.xml'),
      xml('ppt/_rels/presentation.xml.rels'),
    );
    const relatedSlides = related.slides.filter((name) => files[name]);
    if (
      !related.valid ||
      relatedSlides.length !== related.listed ||
      relatedSlides.length !== related.slides.length
    ) {
      throw new FileError('That presentation could not be read');
    }
    slides = relatedSlides;
  }
  if (slides.length > 0) {
    slides.forEach((name, index) => {
      if (hasOutput) append('\n');
      append(`Slide ${index + 1}\n`);
      hasOutput = true;
      const body = paragraphs(xml(name), maxOutputBytes - outputBytes);
      if (body) append(body);
    });
    for (const name of parts('ppt/notesSlides/')) appendParagraphs(xml(name));
    return { text: output.toString(), source: 'pptx' };
  }
  const sheets = parts('xl/worksheets/');
  if (sheets.length > 0) {
    return { text: readWorkbook(xml, sheets, maxOutputBytes), source: 'xlsx' };
  }
  throw new FileError('That archive is not a Word, PowerPoint or Excel file');
}

/** Reads a file whose first bytes {@link fileKind} recognises. */
export async function extractText(
  data: Uint8Array,
  maxOutputBytes = Number.POSITIVE_INFINITY,
): Promise<ConvertedText> {
  const kind = fileKind(data);
  let converted: ConvertedText;
  if (kind === 'pdf') {
    converted = await readPdf(data, maxOutputBytes);
  } else if (kind === 'image') {
    converted = await readImage(data, maxOutputBytes);
  } else if (kind === 'zip') {
    converted = readOffice(data, maxOutputBytes);
  } else {
    throw new FileError(
      'Older .doc, .xls and .ppt files cannot be read. Save the file as .docx, .xlsx, .pptx or PDF and import that.',
    );
  }
  if (converted.text.trim() === '') {
    throw new FileError('No text could be found in that file');
  }
  return converted;
}
