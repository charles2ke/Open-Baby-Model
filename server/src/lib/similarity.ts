/** Words per shingle: long enough that unrelated documents hardly share any. */
const SHINGLE = 5;
/** Words compared, which bounds the work for very long documents. */
const MAX_WORDS = 20_000;
/** Words read from other documents in one search, so that a large vault does not hold up the server. */
const MAX_TOTAL_WORDS = 500_000;
/** Bounds documents decrypted and text examined even when they contain few words. */
const MAX_DOCUMENTS = 100;
const MAX_TOTAL_CHARS = 5 * 1024 * 1024;
/** How much of the shorter document the other must repeat to be reported. */
export const SIMILAR = 0.8;

function wordsOf(text: string): string[] {
  const words: string[] = [];
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    words.push(match[0]);
    if (words.length === MAX_WORDS) break;
  }
  return words;
}

function shingles(words: string[]): Set<string> {
  const count = Math.min(words.length, Math.max(1, words.length - SHINGLE + 1));
  return new Set(Array.from({ length: count }, (_, index) => words.slice(index, index + SHINGLE).join(' ')));
}

export interface Duplicate {
  id: number;
  title: string;
  /** Whether the text is exactly the same, rather than an earlier or later version of it. */
  identical: boolean;
}

/**
 * Finds documents that hold the same text, or most of it: a statement
 * exported again a month later repeats the earlier one and adds to it, so the
 * overlap is measured against the shorter of the two. Documents are compared
 * in the order given, within word, document and text-size budgets.
 */
export function findDuplicates(
  content: string,
  others: Iterable<{ id: number; title: string; content: string }>,
): Duplicate[] {
  if (content.length > MAX_TOTAL_CHARS) {
    return [];
  }
  const own = shingles(wordsOf(content));
  const duplicates: Duplicate[] = [];
  let budget = MAX_TOTAL_WORDS;
  let remainingChars = MAX_TOTAL_CHARS;
  let documents = 0;
  for (const { id, title, content: other } of others) {
    if (other.length > remainingChars) {
      break;
    }
    remainingChars -= other.length;
    documents += 1;
    const words = wordsOf(other);
    const theirs = shingles(words);
    const [small, large] = own.size < theirs.size ? [own, theirs] : [theirs, own];
    const shared = [...small].filter((shingle) => large.has(shingle)).length;
    const identical = content.trim() === other.trim();
    if (identical || shared / small.size >= SIMILAR) {
      duplicates.push({ id, title, identical });
    }
    budget -= words.length;
    if (budget <= 0 || remainingChars === 0 || documents >= MAX_DOCUMENTS) {
      break;
    }
  }
  return duplicates;
}
