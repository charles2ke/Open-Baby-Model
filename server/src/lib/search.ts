import type { IndexedChunk } from './model.js';
import { MAX_CHUNK_CHARS, redactPromptInjection, splitSentences, stem } from './text.js';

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
  const chunksByLocation = new Map(
    chunks.map((chunk) => [JSON.stringify([chunk.documentId, chunk.page ?? null, chunk.position]), chunk]),
  );
  const emittedChunkEnds = new Set<string>();
  const results: SearchResult[] = [];
  for (const chunk of words.size > 0 ? chunks : []) {
    const text = chunk.text.normalize('NFKC');
    if (findMatches(text, words).found.size < words.size) {
      continue;
    }
    const sentences = splitSentences(text);
    const sourceSentences = splitSentences(chunk.text);
    const previousChunk = chunksByLocation.get(
      JSON.stringify([chunk.documentId, chunk.page ?? null, chunk.position - 1]),
    );
    const previousSourceSentences = previousChunk
      ? splitSentences(previousChunk.text)
      : [];
    const previousLast = previousSourceSentences.at(-1);
    const nextSentence = sourceSentences[1];
    const overlapsPrevious =
      previousChunk !== undefined &&
      previousLast !== undefined &&
      nextSentence !== undefined &&
      previousLast === sourceSentences[0] &&
      // If two copies cannot fit together, separate identical sentences are ambiguous.
      previousLast.length * 2 + 1 <= MAX_CHUNK_CHARS &&
      previousLast.length + nextSentence.length + 1 <= MAX_CHUNK_CHARS &&
      previousChunk.text.length + nextSentence.length + 1 > MAX_CHUNK_CHARS;
    const previousLocation = JSON.stringify([chunk.documentId, chunk.page ?? null, chunk.position - 1]);
    const suppressOverlap = overlapsPrevious && emittedChunkEnds.has(previousLocation);
    const matched = sentences.flatMap((sentence, index) =>
      findMatches(sentence, words).matches.length > 0 ? [{ sentence, index }] : [],
    );
    const fresh = matched.filter(({ index }) => !suppressOverlap || index !== 0);
    if (fresh.length === 0) {
      continue;
    }
    // Keep an overlapping sentence only when it supplies words missing from
    // the new matches, so each returned passage still holds the full query.
    const freshFound = new Set(fresh.flatMap(({ sentence }) => [...findMatches(sentence, words).found]));
    const included = freshFound.size === words.size ? fresh : matched;
    const quoted = included.reduce((excerpt, { sentence, index }, includedIndex) => {
      if (includedIndex === 0) {
        return sentence;
      }
      const previousIndex = included[includedIndex - 1]!.index;
      // A gap is marked, so that sentences apart do not read as if one followed the other.
      return `${excerpt}${previousIndex === index - 1 ? ' ' : SKIPPED}${sentence}`;
    }, '');
    const excerpt = redactPromptInjection(quoted);
    const { matches, found } = findMatches(excerpt, words);
    if (found.size === words.size) {
      results.push({
        documentId: chunk.documentId,
        documentTitle: redactPromptInjection(chunk.documentTitle),
        category: chunk.category,
        position: chunk.position,
        ...(chunk.page === undefined ? {} : { page: chunk.page }),
        excerpt,
        matches,
      });
      const lastIndex = sentences.length - 1;
      const lastSentence = sentences[lastIndex];
      if (
        included.some(({ index }) => index === lastIndex) &&
        lastSentence !== undefined &&
        findMatches(redactPromptInjection(lastSentence), words).found.size > 0
      ) {
        emittedChunkEnds.add(JSON.stringify([chunk.documentId, chunk.page ?? null, chunk.position]));
      }
    }
  }
  return { results: results.slice(0, MAX_RESULTS), total: results.length };
}
