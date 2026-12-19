// "Change student" for an essay that was filed under the wrong student.
import { api } from '../../api';
import { h, replace } from '../../dom';
import { busy, confirmDialog, errorBox, selectEl, toast } from '../../ui/components';

interface StudentOption {
  id: string;
  name: string;
  email: string;
  className: string;
}

interface ChangeResult {
  studentId: string;
  studentName: string;
  email: 'sent' | 'duplicate' | 'queued' | 'failed' | 'no_email' | 'none';
}

/**
 * A button that opens a small panel: pick the right student, optionally send the result
 * email to them, and move the essay with its score and errors. `isDirty` stops the move
 * while the scoring form has unsaved edits, because the page reloads afterwards.
 */
export function changeStudentControl(
  essay: { id: string; scored: boolean },
  current: { id: string; name: string } | null,
  isDirty: () => boolean,
  onChanged: () => void,
): { button: HTMLElement; panel: HTMLElement } {
  const button = h('button', { type: 'button', class: 'btn btn-small' }, 'Change student');
  const panel = h('div', { class: 'notice notice-info', hidden: true });
  let loaded = false;

  const open = async () => {
    if (!panel.hidden) {
      panel.hidden = true;
      return;
    }
    if (isDirty()) {
      panel.hidden = false;
      replace(
        panel,
        h(
          'p',
          null,
          'You have unsaved changes in the scoring form. Save the draft or submit the score first, then change the student.',
        ),
      );
      loaded = false;
      return;
    }
    panel.hidden = false;
    if (loaded) return;
    replace(panel, h('p', null, 'Loading students…'));
    try {
      const students = (await api<StudentOption[]>('admin.students')).filter(
        (s) => s.id !== current?.id,
      );
      students.sort((a, b) => a.name.localeCompare(b.name));
      const select = selectEl(
        'studentId',
        students.map((s) => ({
          value: s.id,
          label: `${s.name}${s.className ? ` (${s.className})` : ''}${s.email ? '' : ' – no email'}`,
        })),
        '',
        'Choose the correct student',
      );
      select.setAttribute('aria-label', 'Correct student');
      const notify = h('input', { type: 'checkbox', id: 'change-student-notify' });
      (notify as HTMLInputElement).checked = essay.scored;
      const status = h('span', { 'aria-live': 'polite' });
      const move = h('button', { type: 'button', class: 'btn btn-small' }, 'Move essay');
      move.addEventListener('click', async () => {
        const target = students.find((s) => s.id === (select as HTMLSelectElement).value);
        if (!target) {
          replace(status, h('span', { class: 'field-error' }, 'Choose a student first.'));
          return;
        }
        const sendEmail = (notify as HTMLInputElement).checked;
        const ok = await confirmDialog({
          title: 'Move this essay?',
          message: `The essay, its score and its error log move from ${current?.name ?? 'the current student'} to ${target.name}.${
            sendEmail && essay.scored
              ? ` The result email will be sent to ${target.email || 'them (no email address on file, so nothing will be sent)'}.`
              : ''
          } The email already sent to the previous student cannot be taken back.`,
          confirmLabel: 'Move essay',
        });
        if (!ok) return;
        await busy(move, 'Moving…', async () => {
          try {
            const res = await api<ChangeResult>('admin.essays.changeStudent', {
              essayId: essay.id,
              studentId: target.id,
              notify: sendEmail,
            });
            const mail: Record<ChangeResult['email'], string> = {
              sent: ' The result email was sent.',
              duplicate: ' The result email had already been sent.',
              queued: ' The result email is queued until the Gmail quota allows it.',
              failed: ' The result email failed to send; use “Resend email”.',
              no_email: ' This student has no email address, so no email was sent.',
              none: '',
            };
            toast(`Moved to ${res.studentName}.${mail[res.email]}`);
            onChanged();
          } catch (err) {
            replace(status, errorBox(err));
          }
        });
      });
      replace(
        panel,
        h('p', null, `This essay is filed under ${current?.name ?? 'a student'}. Move it to:`),
        h('p', null, select),
        essay.scored
          ? h(
              'p',
              null,
              notify,
              ' ',
              h(
                'label',
                { for: 'change-student-notify' },
                'Send the result email to the new student',
              ),
            )
          : null,
        h('p', null, move, ' ', status),
      );
      loaded = true;
    } catch (err) {
      replace(panel, errorBox(err));
    }
  };
  button.addEventListener('click', open);
  return { button, panel };
}
