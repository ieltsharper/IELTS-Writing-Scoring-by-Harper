import { describe, expect, it } from 'vitest';
import { ESSAY_TYPE_IDS, SEED_TOPICS, OTHER_TOPIC_LABEL } from '../../shared/constants';
import { ESSAY_TYPE_FOR, harperTopicFor } from '../../shared/promptMatch';
import { BANK_TOPICS, PROMPT_BANK } from '../../src/data/promptBank';

const TOPICS = [...SEED_TOPICS, OTHER_TOPIC_LABEL].map((label, i) => ({ id: `t${i}`, label }));
const labelOf = (id: string | null) => TOPICS.find((t) => t.id === id)?.label;

describe('Task 2 prompt bank', () => {
  it('has 654 prompts within the prompt limits', () => {
    expect(PROMPT_BANK).toHaveLength(654);
    for (const p of PROMPT_BANK) {
      expect(p.prompt.length).toBeGreaterThanOrEqual(10);
      expect(p.prompt.length).toBeLessThanOrEqual(4000);
      expect(p.topics.every((t) => BANK_TOPICS.includes(t))).toBe(true);
    }
  });

  it('has a unique number for every prompt, and no added prompt (332 onwards) repeats an earlier one', () => {
    // #117/#118 and #320/#321 in the original 331 are identical pairs from the teacher's spreadsheet.
    const plain = (t: string) =>
      t
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    expect(new Set(PROMPT_BANK.map((p) => p.n)).size).toBe(PROMPT_BANK.length);
    const seen = new Set<string>();
    for (const p of [...PROMPT_BANK].sort((a, b) => a.n - b.n)) {
      const text = plain(p.prompt);
      if (p.n > 331) expect(seen.has(text), `#${p.n} repeats an earlier prompt`).toBe(false);
      seen.add(text);
    }
  });

  it('gives every prompt one to three different topics', () => {
    for (const p of PROMPT_BANK) {
      expect(p.topics.length, `#${p.n}`).toBeGreaterThanOrEqual(1);
      expect(p.topics.length, `#${p.n}`).toBeLessThanOrEqual(3);
      expect(new Set(p.topics).size, `#${p.n}`).toBe(p.topics.length);
    }
  });

  it("maps every question type to one of Harper's essay types", () => {
    for (const p of PROMPT_BANK) expect(ESSAY_TYPE_IDS).toContain(ESSAY_TYPE_FOR[p.type]);
  });

  it('finds one of the default Harper topics (not "Other") for every bank topic', () => {
    for (const topic of BANK_TOPICS) {
      expect(labelOf(harperTopicFor([topic], TOPICS)), topic).not.toBe(OTHER_TOPIC_LABEL);
    }
    // The main topic decides: Traffic -> Transport even though Environment is also listed.
    expect(labelOf(harperTopicFor(['Traffic', 'Environment'], TOPICS))).toBe('Transport');
  });
});
