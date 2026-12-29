import type { IndexedChunk } from './model.js';
import { SKILLS } from './skills.js';
import { stem, terms } from './text.js';

/** Most earlier questions a follow-up is read together with. */
export const MAX_HISTORY = 5;

export interface FollowUp {
  /** The earlier questions, oldest first. */
  context: string;
  /** What the follow-up itself asks about; empty for one such as “And when was that?”. */
  terms: string[];
}

/** Words that point back at something said before, or that open a follow-up. */
const REFERENCE =
  /^\s*(?:and|also|but|then|what about|how about)\b|\b(?:it|its|that|those|these|this|they|them|their|theirs|he|him|his|she|her|hers|there|same)\b/i;

/** Words that say what kind of answer is wanted rather than what it is about. */
const GENERIC = new Set(
  [
    ...SKILLS.flatMap((skill) => skill.triggers),
    'also', 'and', 'but', 'then', 'else', 'more', 'long', 'often', 'same', 'there', 'they', 'them', 'their',
    'he', 'him', 'his', 'she', 'her', 'why', 'has', 'have', 'had', 'will', 'happen', 'happened', 'say', 'said',
  ].map(stem),
);

function ownTerms(question: string): string[] {
  return [...new Set(terms(question))].filter((term) => !GENERIC.has(term));
}

function isFollowUp(question: string): boolean {
  return REFERENCE.test(question) || ownTerms(question).length === 0;
}

/**
 * Reads a question together with the ones before it when it points back at
 * them, and returns `undefined` when it stands on its own. The questions are
 * the user's own words; earlier answers are never used, so that nothing a
 * document says can steer what is asked next.
 */
export function resolveFollowUp(question: string, history: string[]): FollowUp | undefined {
  if (history.length === 0 || !isFollowUp(question)) {
    return undefined;
  }
  const context: string[] = [];
  for (const earlier of [...history].reverse()) {
    context.unshift(earlier);
    // Stop at the question that named the subject, so an older topic does not come back.
    if (!isFollowUp(earlier)) {
      break;
    }
  }
  return { context: context.join(' '), terms: ownTerms(question) };
}

/**
 * Keeps the chunks that can answer a follow-up: they must be about what it
 * asks and about the subject it points back at. Without this, a question the
 * documents do not answer would be answered with whatever answered the last
 * one, instead of being refused.
 */
export function followUpChunks(followUp: FollowUp, chunks: IndexedChunk[]): IndexedChunk[] {
  if (followUp.terms.length === 0) {
    return chunks;
  }
  const subject = ownTerms(followUp.context);
  const stems = new Map<string, string>();
  return chunks.filter((chunk) => {
    const said = new Set(terms(chunk.text, stems));
    const about = new Set([...said, ...terms(chunk.documentTitle, stems)]);
    return followUp.terms.some((term) => said.has(term)) && subject.some((term) => about.has(term));
  });
}
