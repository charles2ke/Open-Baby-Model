/** Words per shingle: long enough that unrelated documents hardly share any. */
const SHINGLE = 5;
/** Words compared, which bounds the work for very long documents. */
const MAX_WORDS = 20_000;
/** Words read from other documents in one search, so that a large vault does not hold up the server. */
const MAX_TOTAL_WORDS = 500_000;
/** How much of the shorter document the other must repeat to be reported. */
export const SIMILAR = 0.8;

function wordsOf(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MAX_WORDS);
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
 * in the order given until {@link MAX_TOTAL_WORDS} words have been read.
 */
export function findDuplicates(
  content: string,
  others: Iterable<{ id: number; title: string; content: string }>,
): Duplicate[] {
  const own = shingles(wordsOf(content));
  const duplicates: Duplicate[] = [];
  let budget = MAX_TOTAL_WORDS;
  for (const { id, title, content: other } of others) {
    const words = wordsOf(other);
    const theirs = shingles(words);
    const [small, large] = own.size < theirs.size ? [own, theirs] : [theirs, own];
    const shared = [...small].filter((shingle) => large.has(shingle)).length;
    const identical = content.trim() === other.trim();
    if (identical || shared / small.size >= SIMILAR) {
      duplicates.push({ id, title, identical });
    }
    budget -= words.length;
    if (budget <= 0) {
      break;
    }
  }
  return duplicates;
}
