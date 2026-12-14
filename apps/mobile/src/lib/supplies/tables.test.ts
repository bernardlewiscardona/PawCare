import { describe, expect, it } from 'vitest';
import { readAllPages } from './tables';

describe('readAllPages', () => {
  it('follows cursors until there are none', async () => {
    const pages: Record<string, { data: number[]; nextCursor: string | null }> = {
      start: { data: [1, 2], nextCursor: 'b' },
      b: { data: [3], nextCursor: 'c' },
      c: { data: [], nextCursor: null },
    };
    const asked: (string | undefined)[] = [];
    const all = await readAllPages(async (cursor) => {
      asked.push(cursor);
      return pages[cursor ?? 'start']!;
    });
    expect(all).toEqual([1, 2, 3]);
    expect(asked).toEqual([undefined, 'b', 'c']);
  });
});
