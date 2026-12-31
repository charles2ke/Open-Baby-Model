import type { IndexedChunk } from './model.js';
import { MONTHS } from './skills.js';
import { redactPromptInjection, splitSentences } from './text.js';

export interface Reminder {
  documentId: number;
  documentTitle: string;
  category: string;
  position: number;
  page?: number;
  /** Untrusted text quoted from the document. */
  excerpt: string;
  /** The date the sentence gives, as `YYYY-MM-DD` or `YYYY-MM` for month-only dates. */
  date: string;
}

/** Words that say a date is one to act on rather than one when something happened. */
const DEADLINE =
  /\b(?:expir(?:y|es?|ed|ing|ation)|valid (?:until|till|to|through)|renew(?:al|als|ed|s)?|due|best before|use by|(?:keep|retain|review) (?:until|by)|ends? on|deadline)\b/i;

const MONTH = `(${MONTHS.map((month) => `${month.slice(0, 3)}(?:${month.slice(3)})?`).join('|')})\\.?`;
const DATE = new RegExp(
  [
    '\\b(\\d{4})-(\\d{2})-(\\d{2})\\b',
    '\\b(\\d{1,2})/(\\d{1,2})/(\\d{4})\\b',
    `\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?)?${MONTH}\\s+(\\d{4})\\b`,
    `\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`,
  ].join('|'),
  'gi',
);

/** A real calendar date as `YYYY-MM-DD`, or `undefined` for one such as 31 February. */
function isoDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year >= 1000
    ? date.toISOString().slice(0, 10)
    : undefined;
}

function monthNumber(name: string): number {
  return MONTHS.findIndex((month) => month.startsWith(name.slice(0, 3).toLowerCase())) + 1;
}

/**
 * The dates in a sentence, with where they are. As on a timeline, `5/6/2027`
 * is read as month/day/year unless its first number cannot be a month.
 * Month-only dates remain month precision instead of becoming a fabricated day.
 */
function datesIn(sentence: string): Array<{ index: number; date: string }> {
  return [...sentence.matchAll(DATE)].flatMap((match) => {
    const [, y1, m1, d1, a, b, y2, d3, name3, y3, name4, d4, y4] = match;
    let date: string | undefined;
    if (y1) {
      date = isoDate(Number(y1), Number(m1), Number(d1));
    } else if (y2) {
      date = Number(a) > 12
        ? isoDate(Number(y2), Number(b), Number(a))
        : isoDate(Number(y2), Number(a), Number(b));
    } else if (name3) {
      const month = monthNumber(name3);
      date = d3
        ? isoDate(Number(y3), month, Number(d3))
        : Number(y3) >= 1000
          ? `${String(Number(y3)).padStart(4, '0')}-${String(month).padStart(2, '0')}`
          : undefined;
    } else {
      date = isoDate(Number(y4), monthNumber(name4 as string), Number(d4));
    }
    return date ? [{ index: match.index, date }] : [];
  });
}

/**
 * Lists the expiry, renewal and due dates the documents state, earliest
 * first, each with the sentence it comes from. Like a skill, it only
 * reorganises what the documents say.
 */
export function findReminders(chunks: IndexedChunk[]): Reminder[] {
  const seen = new Set<string>();
  const reminders: Reminder[] = [];
  for (const chunk of chunks) {
    for (const sentence of splitSentences(chunk.text)) {
      const deadline = DEADLINE.exec(sentence);
      const dates = deadline ? datesIn(sentence) : [];
      const key = `${chunk.documentId} ${sentence}`;
      if (!deadline || dates.length === 0 || seen.has(key)) {
        continue;
      }
      seen.add(key);
      // “Issued 1 May 2020, expires 1 May 2030”: the date after the word is the one it speaks of.
      const { date } = (dates.find(({ index }) => index > deadline.index) ?? dates.at(-1)) as { date: string };
      reminders.push({
        documentId: chunk.documentId,
        documentTitle: redactPromptInjection(chunk.documentTitle),
        category: chunk.category,
        position: chunk.position,
        ...(chunk.page === undefined ? {} : { page: chunk.page }),
        excerpt: redactPromptInjection(sentence),
        date,
      });
    }
  }
  return reminders.sort((a, b) => a.date.localeCompare(b.date));
}
