import type { IndexedChunk } from './model.js';
import { redactPromptInjection, splitSentences, stem } from './text.js';

export interface SearchResult {
  documentId: number;
  documentTitle: string;
  category: string;
  position: number;
  page?: number;
  /** Untrusted text quoted from the document. */
  excerpt: string;
  /** Where the search words are in `excerpt`, as start and end offsets. */
  matches: Array<[number, number]>;
}

export interface SearchResults {
  results: SearchResult[];
  /** How many passages matched, of which only the first {@link MAX_RESULTS} are returned. */
  total: number;
}

export const MAX_RESULTS = 50;

/** Stands in an excerpt for sentences left out between two that matched. */
const SKIPPED = ' [...] ';

const WORD = /[\p{L}\p{N}]+/gu;

function normaliseWord(word: string): string {
  return stem(word.toLowerCase());
}

/** The places in `text` where any of the words is, in any of its forms. */
function findMatches(text: string, words: Set<string>): { matches: Array<[number, number]>; found: Set<string> } {
  const matches: Array<[number, number]> = [];
  const found = new Set<string>();
  for (const match of text.matchAll(WORD)) {
    const word = normaliseWord(match[0]);
    if (words.has(word)) {
      found.add(word);
      matches.push([match.index, match.index + match[0].length]);
    }
  }
  return { matches, found };
}

/**
 * Finds the passages that hold every word of a search, in any form of the
 * word. Only the sentences with a match are returned, redacted like any quote.
 * The chunks are scoped to one owner by the caller.
 */
export function searchChunks(query: string, chunks: IndexedChunk[]): SearchResults {
  const words = new Set([...query.normalize('NFKC').matchAll(WORD)].map(([word]) => normaliseWord(word)));
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const chunk of words.size > 0 ? chunks : []) {
    const text = chunk.text.normalize('NFKC');
    if (findMatches(text, words).found.size < words.size) {
      continue;
    }
    // Neighbouring chunks repeat a sentence, which is only listed once.
    let quoted = '';
    let previous = -1;
    const included = new Set<string>();
    splitSentences(text).forEach((sentence, index) => {
      const key = JSON.stringify([chunk.documentId, chunk.page ?? null, sentence]);
      if (seen.has(key) || included.has(key) || findMatches(sentence, words).matches.length === 0) {
        return;
      }
      included.add(key);
      // A gap is marked, so that sentences apart do not read as if one followed the other.
      const separator = previous === index - 1 ? ' ' : SKIPPED;
      quoted += quoted === '' ? sentence : `${separator}${sentence}`;
      previous = index;
    });
    const excerpt = redactPromptInjection(quoted);
    const { matches, found } = findMatches(excerpt, words);
    if (found.size === words.size) {
      included.forEach((key) => seen.add(key));
      results.push({
        documentId: chunk.documentId,
        documentTitle: redactPromptInjection(chunk.documentTitle),
        category: chunk.category,
        position: chunk.position,
        ...(chunk.page === undefined ? {} : { page: chunk.page }),
        excerpt,
        matches,
      });
    }
  }
  return { results: results.slice(0, MAX_RESULTS), total: results.length };
}
