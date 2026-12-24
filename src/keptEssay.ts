// Where this browser keeps the text of an essay until the server has it (see draftCopy.ts).
import { dropCopy, unsentText } from './draftCopy';
import type { EssayDetail } from './types';

interface Owner {
  id: string;
  parentEssayId: string | null;
}

/** A rewrite goes by its original: its own draft may not exist yet, and there is only one. */
export const essayKey = (e: Owner) =>
  e.parentEssayId ? `rewrite-${e.parentEssayId}` : `essay-${e.id}`;

/** A practice essay as the form shows it; the essay itself comes first. */
export function practiceTexts(e: {
  body: string;
  prompt: string;
  taskType: string;
  topicId?: string;
  diagramType?: string;
  essayType?: string;
  testDate?: string;
}): string[] {
  const task1 = e.taskType === 'task1_academic';
  return [
    e.body,
    e.prompt,
    e.taskType,
    (!task1 && e.topicId) || '',
    (task1 && e.diagramType) || '',
    (!task1 && e.essayType) || '',
    e.testDate || '',
  ];
}

const isTimed = (mode: string) => mode !== 'practice';

/** For a submitted essay: the text kept here that never reached the server, or null. */
export function unsentEssay(essay: EssayDetail): string | null {
  const key = essayKey(essay);
  const kept = unsentText(key, isTimed(essay.mode) ? [essay.body] : practiceTexts(essay));
  if (!kept) return null;
  if (kept[0].trim() && !essay.body.includes(kept[0].trim())) return kept[0];
  dropCopy(key); // only a detail such as the test date differs
  return null;
}
