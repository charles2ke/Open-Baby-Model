import { detectDelimiter, parseCsvLine, splitCsvRecords } from './integrations.js';

/** What a document was read from. Anything typed, pasted or uploaded as plain text is `text`. */
export const SOURCES = [
  'text', 'markdown', 'csv', 'transcript', 'pdf', 'docx', 'pptx', 'xlsx', 'scan',
] as const;
export type Source = (typeof SOURCES)[number];

export interface ConvertedText {
  text: string;
  source: Source;
}

/** A file that could not be read, with a message its owner can act on. */
export class FileError extends Error {}

export type FileKind = 'pdf' | 'zip' | 'image' | 'legacy-office';

/** Recognises a file by its first bytes, never by the name or type its sender claims. */
export function fileKind(data: Uint8Array): FileKind | undefined {
  const starts = (...bytes: number[]): boolean => bytes.every((byte, index) => data[index] === byte);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) {
    return 'pdf';
  }
  if (starts(0x50, 0x4b, 0x03, 0x04)) {
    return 'zip';
  }
  if (starts(0xd0, 0xcf, 0x11, 0xe0)) {
    return 'legacy-office';
  }
  const png = starts(0x89, 0x50, 0x4e, 0x47);
  const jpeg = starts(0xff, 0xd8, 0xff);
  const webp = starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45;
  return png || jpeg || webp ? 'image' : undefined;
}

/**
 * Turns table rows into one line per row, each cell named by its column, so
 * that a quoted row still says what its values mean: `Policy: Home; Premium: 240`.
 * The first row names the columns when every cell in it is a label.
 */
export function rowsToText(rows: string[][]): string {
  const filled = rows
    .map((row) => row.map((cell) => cell.replace(/\s+/g, ' ').trim()))
    .filter((row) => row.some((cell) => cell !== ''));
  const [header = [], ...body] = filled;
  const labelled = body.length > 0 && header.every((cell) => cell !== '' && !/^[-$£€]?[\d.,/: -]+%?$/.test(cell));
  return (labelled ? body : filled)
    .map((row) =>
      row
        .map((cell, index) => (cell && labelled && header[index] ? `${header[index]}: ${cell}` : cell))
        .filter((cell) => cell !== '')
        .join('; '),
    )
    .join('\n');
}

/** Reads a delimited file, or returns `undefined` when its lines do not hold columns. */
function convertCsv(text: string): string | undefined {
  const records = splitCsvRecords(text.replace(/^\uFEFF/, '')).filter((record) => record.trim() !== '');
  const [header = ''] = records;
  const delimiter = detectDelimiter(header);
  const rows = records.map((record) => parseCsvLine(record, delimiter));
  return rows.length > 1 && (rows[0] as string[]).length > 1 ? rowsToText(rows) : undefined;
}

/**
 * Removes Markdown's markup and keeps its words. Links keep their text only,
 * which is also what answers would show: they never quote a link's target.
 * Matches are bounded, so that no line can take long to read.
 */
function convertMarkdown(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/^[ \t|:-]+$/gm, (line) => (line.includes('---') ? '' : line))
    .replace(/!?\[([^\]\n]{0,500})\]\([^)\n]{0,2000}\)/g, '$1')
    .replace(/(\*\*|__|`)(?=\S)([^\n]{0,1000}?\S)\1/g, '$2')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_row, cells: string) =>
      cells.split('|').map((cell) => cell.trim()).filter(Boolean).join('; '),
    );
}

/** Keeps what was said in a WebVTT or SubRip transcript, without its cue numbers and timings. */
function convertTranscript(text: string): string {
  const lines = text.replace(/^\uFEFF?WEBVTT.*$/m, '').split(/\r?\n/);
  return lines
    .map((line) => line.trim())
    .filter((line, index) => !(/^\d+$/.test(line) && lines[index + 1]?.includes('-->')) && !line.includes('-->'))
    .map((line) => line.replace(/<v(?:\.[^\s>]{0,100})?\s([^>]{1,200})>/g, '$1: ').replace(/<[^>]{0,200}>/g, ''))
    .filter((line) => line !== '')
    .join('\n');
}

/** Converts a text file by its extension. Any other text is kept exactly as it was uploaded. */
export function convertTextFile(name: string, text: string): ConvertedText {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (extension === 'md' || extension === 'markdown') {
    return { text: convertMarkdown(text), source: 'markdown' };
  }
  if (extension === 'vtt' || extension === 'srt') {
    return { text: convertTranscript(text), source: 'transcript' };
  }
  const table = extension === 'csv' || extension === 'tsv' ? convertCsv(text) : undefined;
  return table === undefined ? { text, source: 'text' } : { text: table, source: 'csv' };
}
