import { describe, expect, it } from 'vitest';
import { findExcerpt, placeExcerpts, relocateErrors } from '../../shared/excerpt';

describe('excerpt to offset matching', () => {
  const body = 'He go to school. He go to work. They goes home.';

  it('finds an exact excerpt', () => {
    expect(findExcerpt(body, 'They goes')).toEqual({ start: 32, end: 41 });
  });

  it('trims outer whitespace but is otherwise exact', () => {
    expect(findExcerpt(body, '  They goes ')).toEqual({ start: 32, end: 41 });
    expect(findExcerpt(body, 'they goes')).toBeNull();
    expect(findExcerpt(body, 'They  goes')).toBeNull();
    expect(findExcerpt(body, '')).toBeNull();
  });

  it('uses the next occurrence for repeated excerpts', () => {
    const spans = placeExcerpts(body, ['He go', 'He go', 'He go']);
    expect(spans[0]).toEqual({ start: 0, end: 5 });
    expect(spans[1]).toEqual({ start: 17, end: 22 });
    // Only two occurrences exist; the third falls back to the first.
    expect(spans[2]).toEqual({ start: 0, end: 5 });
  });

  it('allows overlapping errors on different text', () => {
    const spans = placeExcerpts(body, ['He go to school', 'go']);
    expect(spans[0]).toEqual({ start: 0, end: 15 });
    expect(spans[1]).toEqual({ start: 3, end: 5 });
  });

  it('returns null for missing excerpts', () => {
    expect(placeExcerpts(body, ['missing'])).toEqual([null]);
  });
});

describe('relocateErrors', () => {
  const err = (excerpt: string, start: number | null, end: number | null) => ({
    excerpt,
    start,
    end,
  });

  it('keeps an error whose words did not move', () => {
    expect(relocateErrors('I goed home', [err('goed', 2, 6)])).toEqual([{ start: 2, end: 6 }]);
  });

  it('finds the words again after text was added before them', () => {
    expect(relocateErrors('Yesterday I goed home', [err('goed', 2, 6)])).toEqual([
      { start: 12, end: 16 },
    ]);
  });

  it('leaves an error unplaced when its words are gone', () => {
    expect(relocateErrors('I went home', [err('goed', 2, 6)])).toEqual([null]);
  });

  it('keeps repeated words on their own occurrences', () => {
    const body = 'He go. She go.';
    expect(relocateErrors(body, [err('go', 11, 13), err('go', 3, 5)])).toEqual([
      { start: 11, end: 13 },
      { start: 3, end: 5 },
    ]);
  });
});
