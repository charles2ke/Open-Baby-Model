import { describe, expect, it } from 'vitest';
import { findDuplicates } from '../../server/src/lib/similarity.js';

describe('duplicate scan budgets', () => {
  it('limits the number of documents even when they have no words', () => {
    let read = 0;
    function* documents() {
      for (let id = 0; id < 200; id += 1) {
        read += 1;
        yield { id, title: 'Punctuation', content: '...' };
      }
    }
    expect(findDuplicates('other words', documents())).toEqual([]);
    expect(read).toBe(100);
  });

  it('stops before processing a document beyond the remaining character budget', () => {
    let read = 0;
    function* documents() {
      for (let id = 0; id < 10; id += 1) {
        read += 1;
        yield { id, title: 'Long token', content: 'a'.repeat(2 * 1024 * 1024) };
      }
    }
    expect(findDuplicates('other words', documents())).toEqual([]);
    expect(read).toBe(3);
  });

  it('stops exactly at the character budget and refuses an oversized input', () => {
    let read = 0;
    function* documents() {
      read += 1;
      yield { id: 1, title: 'Long token', content: 'a'.repeat(5 * 1024 * 1024) };
      read += 1;
      yield { id: 2, title: 'Other', content: 'other words' };
    }
    expect(findDuplicates('other words', documents())).toEqual([]);
    expect(read).toBe(1);
    expect(findDuplicates('a'.repeat(5 * 1024 * 1024 + 1), documents())).toEqual([]);
    expect(read).toBe(1);
  });

  it('limits word extraction to the first 20,000 words', () => {
    const text = `${'word '.repeat(20_000)}tail`;
    expect(findDuplicates(text, [{ id: 1, title: 'Version', content: `${'word '.repeat(20_000)}other` }]))
      .toEqual([{ id: 1, title: 'Version', identical: false }]);
  });
});
