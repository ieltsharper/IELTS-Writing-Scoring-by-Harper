// "Export feedback" button on the scoring page: downloads the saved score and feedback of a
// scored essay as a Word file the teacher can send or print.
import { diagramTypeLabel, essayTypeLabel } from '../../../shared/constants';
import { h, replace } from '../../dom';
import { busy, errorBox, toast } from '../../ui/components';
import { downloadFile } from '../../ui/clipboard';
import { buildFeedbackDocx, feedbackFileName, type FeedbackDocInput } from '../../ui/feedbackDocx';
import type { AdminEssayResponse } from './types';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** "2026-11-05" in the browser's time zone; '' when there is no date. */
function dayOf(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** What the document contains: the saved score and errors, not unsaved edits in the form. */
export function feedbackDocInput(data: AdminEssayResponse): FeedbackDocInput | null {
  const { essay, student } = data;
  const score = essay.score;
  if (!score) return null;
  const categoryLine =
    essay.taskType === 'task1_academic'
      ? `Diagram type: ${diagramTypeLabel(essay.diagramType) || essay.topic}`
      : [
          essay.topicName ? `Topic: ${essay.topicName}` : '',
          essayTypeLabel(essay.essayType) ? `Essay type: ${essayTypeLabel(essay.essayType)}` : '',
        ]
          .filter(Boolean)
          .join(' · ') || `Topic: ${essay.topic}`;
  return {
    studentName: student?.name ?? 'Student',
    className: student?.className ?? '',
    taskType: essay.taskType,
    categoryLine,
    wordCount: essay.wordCount,
    submitted: dayOf(essay.submittedAt),
    scored: dayOf(essay.scoredAt ?? score.updatedAt),
    prompt: essay.prompt,
    criteria: score.criteria,
    overall: score.overall,
    generalComment: score.generalComment,
    feedback: score.feedback,
    body: essay.body,
    errors: essay.errors.map((e) => ({
      category: e.category,
      criterion: e.criterion,
      excerpt: e.excerpt,
      start: e.start,
      end: e.end,
      correction: e.correction,
      note: e.note,
    })),
  };
}

/** Button (and a place for its error message). Returns nothing to show when the essay is not scored. */
export function exportFeedbackButton(
  data: AdminEssayResponse,
): { button: HTMLElement; status: HTMLElement } | null {
  if (!feedbackDocInput(data)) return null;
  const button = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-small',
    },
    'Export feedback (.docx)',
  );
  const status = h('span', { 'aria-live': 'polite' });
  button.addEventListener('click', () => {
    void busy(button as HTMLButtonElement, 'Preparing…', async () => {
      try {
        const input = feedbackDocInput(data)!;
        const bytes = buildFeedbackDocx(input);
        downloadFile(
          feedbackFileName(input.studentName, input.taskType),
          bytes as BlobPart,
          DOCX_TYPE,
        );
        replace(status);
        toast('Feedback exported.');
      } catch (err) {
        replace(status, errorBox(err));
      }
    });
  });
  return { button, status };
}
