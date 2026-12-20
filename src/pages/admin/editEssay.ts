// "Edit essay": the teacher corrects the text of a student's essay (e.g. a typing mistake in an
// essay that was entered from paper). Tagged errors are re-placed by the server.
import { api } from '../../api';
import { h, replace } from '../../dom';
import { busy, confirmDialog, errorBox, toast } from '../../ui/components';
import { LIMITS } from '../../../shared/constants';
import { countWords } from '../../../shared/wordCount';

interface EditResult {
  changed: boolean;
  wordCount: number;
  unplaced: number;
  driveStatus: 'ok' | 'failed' | null;
}

/**
 * A button that opens a panel with the essay text in a box. `isDirty` stops the edit while the
 * scoring form has unsaved changes, because the page reloads afterwards.
 */
export function editEssayControl(
  essay: { id: string; body: string; scored: boolean },
  isDirty: () => boolean,
  onChanged: () => void,
): { button: HTMLElement; panel: HTMLElement } {
  const button = h('button', { type: 'button', class: 'btn btn-small' }, 'Edit essay');
  const panel = h('div', { class: 'notice notice-info', hidden: true });

  const open = () => {
    if (!panel.hidden) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    if (isDirty()) {
      replace(
        panel,
        h(
          'p',
          null,
          'You have unsaved changes in the scoring form. Save the draft or submit the score first, then edit the essay.',
        ),
      );
      return;
    }
    const text = h('textarea', {
      name: 'editBody',
      rows: '14',
      maxlength: String(LIMITS.body),
      'aria-label': 'Essay text',
    });
    text.value = essay.body;
    const words = h('p', { class: 'hint', 'aria-live': 'polite' });
    const showWords = () => {
      words.textContent = `${countWords(text.value)} words`;
    };
    showWords();
    text.addEventListener('input', showWords);
    const status = h('span', { 'aria-live': 'polite' });
    const save = h('button', { type: 'button', class: 'btn btn-small btn-primary' }, 'Save essay');
    const cancel = h('button', { type: 'button', class: 'btn btn-small' }, 'Cancel');
    cancel.addEventListener('click', () => (panel.hidden = true));
    save.addEventListener('click', async () => {
      if (text.value === essay.body) {
        replace(status, h('span', { class: 'hint' }, 'Nothing was changed.'));
        return;
      }
      if (countWords(text.value) === 0) {
        replace(status, h('span', { class: 'field-error' }, 'The essay cannot be empty.'));
        return;
      }
      const ok = await confirmDialog({
        title: 'Save the corrected essay?',
        message: `The essay text and word count are replaced.${
          essay.scored
            ? ' This essay is already scored: the student will see the corrected text, and no email is sent.'
            : ''
        } Tagged errors stay where the same words still stand; the others become “Unplaced” for you to place or delete. The original Drive document is kept and the corrected text is added next to it.`,
        confirmLabel: 'Save essay',
      });
      if (!ok) return;
      await busy(save, 'Saving…', async () => {
        try {
          const res = await api<EditResult>('admin.essays.editText', {
            essayId: essay.id,
            body: text.value,
          });
          toast(
            `Essay saved (${res.wordCount} words).${
              res.unplaced ? ` ${res.unplaced} tagged error(s) need placing again.` : ''
            }${res.driveStatus === 'failed' ? ' The Drive copy could not be updated.' : ''}`,
          );
          onChanged();
        } catch (err) {
          replace(status, errorBox(err));
        }
      });
    });
    replace(
      panel,
      h('p', null, 'Correct the student’s essay text. Their original words stay in Drive.'),
      text,
      words,
      h('p', null, save, ' ', cancel, ' ', status),
    );
    text.focus();
  };
  button.addEventListener('click', open);
  return { button, panel };
}
