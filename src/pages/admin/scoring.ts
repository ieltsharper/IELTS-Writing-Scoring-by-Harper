// Admin scoring page: the essay on the left half, the scoring stages (Claude, other tools,
// reconcile, scores, errors, finish) on the right half with a fixed footer for save/submit.
import { formatBand, formatComponentBand, overallBand, parseBandInput } from '../../../shared/band';
import {
  buildClaudePrompt,
  buildReconcilePrompt,
  buildSamplePrompt,
  type ClaudeDraft,
  matchClaudeErrors,
  matchTopic,
  parseClaudeReply,
  parseReconcileReply,
  parseSampleReply,
} from '../../../shared/claude';
import {
  CRITERIA,
  criterionLabel,
  type Criterion,
  CRITERION_SHORT,
  diagramTypeLabel,
  essayTypeLabel,
  LIMITS,
} from '../../../shared/constants';
import { findExcerpt } from '../../../shared/excerpt';
import { countWords } from '../../../shared/wordCount';
import { api, ApiClientError } from '../../api';
import { type Child, h, replace } from '../../dom';
import { navigate, onLeave, type RouteContext, setUnsavedCheck } from '../../router';
import {
  async,
  badge,
  busy,
  confirmDialog,
  errorBox,
  errorMessage,
  field,
  link,
  notice,
  page,
  table,
  toast,
} from '../../ui/components';
import { type CategoryValues, categoryFields } from '../../ui/categoryFields';
import { copyText } from '../../ui/clipboard';
import { changeStudentControl } from './changeStudent';
import { editEssayControl } from './editEssay';
import { deleteEssayButton } from './deleteEssay';
import { queuePath } from './queue';
import { exportFeedbackButton } from './exportFeedback';
import { precheckPanel } from './precheckPanel';
import { openResultPreview, type ServerPreview } from './resultPreview';
import { essayText, highlightLegend, selectionOffsets } from '../../ui/essayText';
import { formatDateTime, modeLabel, signed, taskLabel } from '../../ui/format';
import { remoteImage } from '../../ui/image';
import { plainText } from '../../ui/markdown';
import { tabs } from '../../ui/tabs';
import { scoreTable } from '../student/essayDetail';
import type { AdminEssayResponse, CategoryRow, SourceFeedbackView } from './types';

interface FormError {
  key: string;
  categoryId: string | null;
  unknownLabel?: string;
  excerpt: string;
  start: number | null;
  end: number | null;
  correction: string;
  note: string;
}

interface FormState {
  scores: Record<Criterion, number | null>;
  feedback: Record<Criterion, string>;
  generalComment: string;
  category: CategoryValues;
  errors: FormError[];
  rewrite: { required: boolean; dueDate: string; note: string };
  sample: { text: string; band: number | null; analysis: Record<Criterion, string> };
  notifyAgain: boolean;
}

/**
 * A text box for a band score. Type 7, 6.5 or 7- (a half band below 7); when you leave the box
 * it is tidied to the exam style: 6.5 shows as 7.0-. Empty means "no score". The stored value
 * stays a plain number (6.5). `kind: 'overall'` keeps .5 as .5, for the bands that can end in .5.
 */
function bandInput(opts: {
  name: string;
  value: number | null;
  kind?: 'component' | 'overall';
  placeholder?: string;
  onChange: (value: number | null) => void;
}): HTMLInputElement {
  const fmt = opts.kind === 'overall' ? formatBand : formatComponentBand;
  const input = h('input', {
    type: 'text',
    name: opts.name,
    class: 'band-input',
    inputmode: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: '6',
    placeholder: opts.placeholder ?? '7.0 or 7.0-',
    value: opts.value === null ? '' : fmt(opts.value),
  });
  const read = () => {
    const parsed = parseBandInput(input.value);
    if (parsed.ok) input.removeAttribute('aria-invalid');
    else input.setAttribute('aria-invalid', 'true');
    opts.onChange(parsed.ok ? parsed.value : null);
    return parsed;
  };
  input.addEventListener('input', read);
  input.addEventListener('blur', () => {
    const parsed = read();
    if (parsed.ok && parsed.value !== null) input.value = fmt(parsed.value);
  });
  return input;
}

/** True when a band box in this container holds text that is not a valid score. */
function hasInvalidBand(root: ParentNode): boolean {
  return root.querySelector('input.band-input[aria-invalid="true"]') !== null;
}

function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

let keySeq = 0;
const newKey = () => `new-${++keySeq}`;

function newRequestId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function scoringPage(ctx: RouteContext): Node {
  return async(
    () => api<AdminEssayResponse>('admin.essay', { id: ctx.params.id }),
    (data, reload) => buildScoring(data, reload),
    'Loading essay…',
  );
}

function categoryOptions(categories: CategoryRow[], current: string | null): HTMLSelectElement {
  const sel = h('select', { name: 'categoryId' }, h('option', { value: '' }, 'Choose a category…'));
  for (const c of CRITERIA) {
    const group = h('optgroup', { label: criterionLabel(c) });
    for (const cat of categories.filter(
      (x) => x.criterion === c && (x.active || x.id === current),
    )) {
      group.appendChild(
        h(
          'option',
          { value: cat.id, selected: cat.id === current },
          cat.active ? cat.label : `${cat.label} (inactive)`,
        ),
      );
    }
    sel.appendChild(group);
  }
  return sel;
}

function buildScoring(data: AdminEssayResponse, reload: () => void): Child {
  const essay = data.essay;
  const taskType = essay.taskType;
  const activeCats = data.categories.filter((c) => c.active);
  let requestId = newRequestId();
  let dirty = false;
  let lastDraft: ClaudeDraft | null = data.claudeDraft?.parsed ?? null;
  // Stage navigation lives in the right half; these are wired up once the stepper is built.
  let reconcileSaved = Boolean(data.reconcile?.rawText);
  let stageIndex = 0;
  let refreshSteps: () => void = () => {};
  let goStage: (i: number) => void = () => {};
  const sourceValues = new Map<string, SourceFeedbackView>(
    data.sourceFeedback.map((s) => [s.sourceId, s]),
  );

  const defaultDue = localDate(new Date(Date.now() + 7 * 86400000));
  const rw = essay.rewrite;
  const state: FormState = {
    scores: Object.fromEntries(
      CRITERIA.map((c) => [c, essay.score?.criteria[c] ?? null]),
    ) as Record<Criterion, number | null>,
    feedback: Object.fromEntries(
      CRITERIA.map((c) => [c, essay.score?.feedback[c] ?? '']),
    ) as Record<Criterion, string>,
    generalComment: essay.score?.generalComment ?? '',
    category: {
      topicId: essay.topicId,
      diagramType: essay.diagramType ?? '',
      essayType: essay.essayType ?? '',
    },
    errors: essay.errors.map((e) => ({
      key: e.id,
      categoryId: e.categoryId,
      excerpt: e.excerpt,
      start: e.start,
      end: e.end,
      correction: e.correction,
      note: e.note,
    })),
    rewrite: {
      required: Boolean(rw && rw.status !== 'waived'),
      dueDate: rw ? localDate(new Date(rw.dueAt)) : defaultDue,
      note: rw?.note ?? '',
    },
    sample: {
      text: essay.score?.sample?.text ?? '',
      band: essay.score?.sample?.band ?? null,
      analysis: Object.fromEntries(
        CRITERIA.map((c) => [c, essay.score?.sample?.analysis[c] ?? '']),
      ) as Record<Criterion, string>,
    },
    notifyAgain: false,
  };
  // Pasted text that has its own Save button also counts as unsaved work.
  const pastes: Array<() => boolean> = [];
  const unsaved = () => dirty || pastes.some((pending) => pending());
  setUnsavedCheck(unsaved);
  onLeave(() => setUnsavedCheck(null));

  // ---------- Essay panel ----------
  let activeKey = '';
  let selection: { start: number; end: number; text: string } | null = null;
  const textHolder = h('div');
  const selectionInfo = h(
    'p',
    { class: 'hint', 'aria-live': 'polite' },
    'Select text in the essay to tag an error.',
  );

  // With text selected while another stage is open, offer a shortcut to the tagger (stage 5).
  const tagJump = h(
    'button',
    { type: 'button', class: 'btn btn-small', hidden: true },
    'Tag it in stage 5',
  );
  tagJump.addEventListener('click', () => goStage(STAGE_ERRORS));
  const updateTagJump = () => {
    tagJump.hidden = !selection || stageIndex === STAGE_ERRORS;
  };

  const renderText = () => {
    const el = essayText(
      essay.body,
      state.errors.map((e) => ({
        id: e.key,
        start: e.start,
        end: e.end,
        label:
          data.categories.find((c) => c.id === e.categoryId)?.label ??
          e.unknownLabel ??
          'Uncategorised',
        correction: e.correction,
        note: e.note,
        active: e.key === activeKey,
        criterion: data.categories.find((c) => c.id === e.categoryId)?.criterion ?? null,
      })),
      (id) => {
        activeKey = id;
        goStage(STAGE_ERRORS);
        renderText();
        document
          .getElementById(`row-${id}`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      },
    );
    const track = () => {
      const off = selectionOffsets(el);
      selection = off ? { ...off, text: essay.body.slice(off.start, off.end) } : null;
      selectionInfo.textContent = selection
        ? `Selected: “${selection.text.slice(0, 120)}” (characters ${selection.start}–${selection.end})`
        : 'Select text in the essay to tag an error.';
      errorsBox
        .querySelectorAll<HTMLButtonElement>('[data-place]')
        .forEach((b) => (b.disabled = !selection));
      updateTagJump();
    };
    el.addEventListener('mouseup', track);
    el.addEventListener('keyup', track);
    el.addEventListener('touchend', track);
    replace(textHolder, el);
  };

  const essayPanel = h(
    'section',
    { class: 'split-left', 'aria-labelledby': 'essay-heading' },
    h('h2', { id: 'essay-heading' }, 'Essay'),
    h(
      'p',
      { class: 'meta' },
      data.student ? `${data.student.name} (${data.student.className || 'no class'}) · ` : '',
      `${taskLabel(taskType)} · ${modeLabel(essay.mode)} · ${essay.wordCount} words`,
      data.assignment ? [' · ', badge(data.assignment.title, 'info')] : null,
      essay.parentEssayId ? [' · ', badge('Rewrite', 'info')] : null,
    ),
    h(
      'p',
      { class: 'hint' },
      `Submitted ${formatDateTime(essay.submittedAt)}`,
      essay.timeUsedSeconds !== null
        ? essay.timeLimitMinutes
          ? ` · Time used ${Math.round(essay.timeUsedSeconds / 60)} of ${essay.timeLimitMinutes} min`
          : ` · Time spent ${Math.round(essay.timeUsedSeconds / 60)} min (practice)`
        : '',
      essay.overTime ? [' ', badge('Over time', 'warning')] : null,
      essay.autoSubmitted ? [' ', badge('Auto-submitted')] : null,
      essay.mode !== 'practice'
        ? [
            ' ',
            badge(`${essay.pasteAttempts} paste attempt(s)`, essay.pasteAttempts ? 'warning' : ''),
          ]
        : null,
    ),
    driveStatusBox(data, reload, unsaved),
    h('h3', null, 'Prompt'),
    h('p', { class: 'prompt-text' }, essay.prompt),
    essay.hasImage
      ? remoteImage('admin.essayImage', { essayId: essay.id }, 'Chart or diagram for this task')
      : null,
    h('h3', null, 'Essay text'),
    h('p', { class: 'selection-row' }, selectionInfo, ' ', tagJump),
    highlightLegend(),
    textHolder,
    essay.precheck ? precheckPanel(essay.precheck, essay.body) : null,
    data.parent
      ? h(
          'details',
          { class: 'card', open: true },
          h('summary', null, h('strong', null, 'Original essay and its final score')),
          data.parent.score
            ? scoreTable(data.parent.score, taskType)
            : notice('info', 'The original has no final score.'),
          essayText(
            data.parent.body,
            data.parent.errors.map((e) => ({
              id: e.id,
              start: e.start,
              end: e.end,
              label: e.category,
              correction: e.correction,
              note: e.note,
              criterion: e.criterion,
            })),
          ),
          link(`/admin/score/${data.parent.id}`, 'Open the original'),
        )
      : null,
  );

  // ---------- Score form ----------
  const formStatus = h('div', { 'aria-live': 'polite' });
  const overallOut = h('output', { class: 'overall', 'aria-live': 'polite' });
  const updateOverall = () => {
    const vals = CRITERIA.map((c) => state.scores[c]);
    overallOut.textContent = vals.every((v) => v !== null)
      ? `Overall band ${formatBand(overallBand(vals as number[]))}`
      : 'Overall band: enter all four scores';
    refreshSteps();
  };

  const scoreBox = h('div', { class: 'score-inputs' });
  const feedbackBox = h('div');
  const generalBox = h('div');
  const topicBox = h('div');
  const errorsBox = h('div');
  const rewriteBox = h('div');
  const sampleEssayBox = h('div');

  const renderScores = () => {
    replace(
      scoreBox,
      ...CRITERIA.map((c) => {
        const box = bandInput({
          name: `score-${c}`,
          value: state.scores[c],
          onChange: (v) => {
            state.scores[c] = v;
            dirty = true;
            updateOverall();
          },
        });
        return field({ label: criterionLabel(c, taskType), control: box, name: `scores.${c}` });
      }),
    );
    updateOverall();
  };

  const renderFeedback = () => {
    replace(
      feedbackBox,
      ...CRITERIA.map((c) => {
        const ta = h('textarea', { name: `feedback-${c}`, rows: '4', maxlength: '10000' });
        ta.value = state.feedback[c];
        ta.addEventListener('input', () => {
          state.feedback[c] = ta.value;
          dirty = true;
        });
        return field({
          label: `Feedback: ${criterionLabel(c, taskType)} (Markdown)`,
          control: ta,
          name: `feedback.${c}`,
        });
      }),
    );
    const general = h('textarea', { name: 'generalComment', rows: '3', maxlength: '10000' });
    general.value = state.generalComment;
    general.addEventListener('input', () => {
      state.generalComment = general.value;
      dirty = true;
    });
    replace(
      generalBox,
      field({ label: 'General comment (Markdown)', control: general, name: 'generalComment' }),
    );
  };

  const renderTopic = () => {
    const fields = categoryFields(
      data.topics.filter((t) => t.active || t.id === state.category.topicId),
      state.category,
    );
    fields.setTaskType(taskType);
    fields.onChange(() => {
      state.category = { ...state.category, ...fields.values() };
      dirty = true;
    });
    replace(
      topicBox,
      h('div', { class: 'grid-2' }, ...fields.fields),
      h(
        'p',
        { class: 'hint' },
        taskType === 'task1_academic'
          ? 'Changing the diagram type renames the Drive folder.'
          : 'Changing the topic renames the Drive folder.',
      ),
    );
  };

  // Error tagger: add from selection.
  const newCat = categoryOptions(data.categories, null);
  const newCorrection = h('input', { name: 'newCorrection', maxlength: '1000' });
  const newNote = h('input', { name: 'newNote', maxlength: '1000' });
  // Keyboard alternative to selecting with the mouse: type the exact text instead.
  const typedExcerpt = h('input', { name: 'typedExcerpt', maxlength: '1000' });
  const addBtn = h('button', { type: 'button', class: 'btn' }, 'Tag selected text');
  addBtn.addEventListener('click', () => {
    let target = selection;
    if (!target && typedExcerpt.value.trim()) {
      const span = findExcerpt(
        essay.body,
        typedExcerpt.value,
        state.errors.filter((e) => e.start !== null).map((e) => ({ start: e.start!, end: e.end! })),
      );
      if (!span) {
        typedExcerpt.focus();
        toast('That text was not found exactly in the essay.', 'error');
        return;
      }
      target = { ...span, text: essay.body.slice(span.start, span.end) };
    }
    if (!target) {
      toast('Select text in the essay, or type the exact text to tag.', 'error');
      return;
    }
    if (!newCat.value) {
      newCat.focus();
      toast('Choose a category for the error.', 'error');
      return;
    }
    state.errors.push({
      key: newKey(),
      categoryId: newCat.value,
      excerpt: target.text,
      start: target.start,
      end: target.end,
      correction: newCorrection.value,
      note: newNote.value,
    });
    newCorrection.value = '';
    newNote.value = '';
    typedExcerpt.value = '';
    selection = null;
    window.getSelection()?.removeAllRanges();
    dirty = true;
    renderErrors();
    renderText();
    selectionInfo.textContent = 'Error added. Select more text to tag another.';
  });
  const tagger = h(
    'fieldset',
    { class: 'card' },
    h('legend', null, 'Error tagger'),
    h(
      'p',
      { class: 'hint' },
      'Select text in the essay (or type it exactly below), choose a category, type the correction and press “Tag selected text”.',
    ),
    field({ label: 'Or type the exact text from the essay', control: typedExcerpt }),
    h(
      'div',
      { class: 'grid-2' },
      field({ label: 'Category', control: newCat }),
      field({ label: 'Correction', control: newCorrection }),
    ),
    field({ label: 'Note (optional)', control: newNote }),
    addBtn,
  );

  const renderErrors = () => {
    refreshSteps();
    const sorted = [...state.errors].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
    if (sorted.length === 0) {
      replace(errorsBox, h('p', { class: 'hint' }, 'No errors tagged yet.'));
      return;
    }
    replace(
      errorsBox,
      h(
        'ol',
        { class: 'error-list' },
        ...sorted.map((e) => {
          const cat = categoryOptions(data.categories, e.categoryId);
          cat.setAttribute('aria-label', 'Category');
          cat.addEventListener('change', () => {
            e.categoryId = cat.value || null;
            dirty = true;
            renderErrors();
            renderText();
          });
          const corr = h('input', {
            value: e.correction,
            'aria-label': 'Correction',
            maxlength: '1000',
          });
          corr.addEventListener('input', () => {
            e.correction = corr.value;
            dirty = true;
          });
          const note = h('input', {
            value: e.note,
            'aria-label': 'Note',
            placeholder: 'Note (optional)',
            maxlength: '1000',
          });
          note.addEventListener('input', () => {
            e.note = note.value;
            dirty = true;
          });
          const place = h(
            'button',
            { type: 'button', class: 'btn btn-small', 'data-place': '', disabled: !selection },
            'Place at selection',
          );
          place.addEventListener('click', () => {
            if (!selection) return;
            e.start = selection.start;
            e.end = selection.end;
            e.excerpt = selection.text;
            dirty = true;
            renderErrors();
            renderText();
          });
          const del = h(
            'button',
            { type: 'button', class: 'btn btn-small btn-danger-outline' },
            'Delete',
          );
          del.addEventListener('click', () => {
            state.errors = state.errors.filter((x) => x !== e);
            dirty = true;
            renderErrors();
            renderText();
          });
          const unplaced = e.start === null || e.end === null;
          const unknown = !e.categoryId;
          return h(
            'li',
            { id: `row-${e.key}`, class: unplaced || unknown ? 'flagged' : '' },
            h(
              'div',
              null,
              h('span', { class: 'excerpt' }, `“${e.excerpt}”`),
              ' ',
              unplaced ? badge('Unplaced', 'warning') : null,
            ),
            unknown && e.unknownLabel
              ? h(
                  'p',
                  { class: 'field-error' },
                  `Claude used “${e.unknownLabel}”, which is not an active category. Choose one.`,
                )
              : null,
            unplaced
              ? h(
                  'p',
                  { class: 'hint' },
                  'Not found exactly in the essay. Select the right text and press “Place at selection”, or delete it.',
                )
              : null,
            cat,
            corr,
            note,
            h('div', { class: 'actions' }, place, del),
          );
        }),
      ),
    );
  };

  const renderRewrite = () => {
    const required = h('input', {
      type: 'checkbox',
      id: 'rw-required',
      checked: state.rewrite.required,
    });
    const due = h('input', {
      type: 'date',
      name: 'rewrite.dueDate',
      value: state.rewrite.dueDate,
      min: localDate(new Date()),
    });
    const note = h('textarea', { name: 'rewrite.note', rows: '2', maxlength: '1000' });
    note.value = state.rewrite.note;
    const sync = () => {
      due.disabled = !required.checked;
      note.disabled = !required.checked;
    };
    required.addEventListener('change', () => {
      state.rewrite.required = required.checked;
      dirty = true;
      sync();
    });
    due.addEventListener('change', () => {
      state.rewrite.dueDate = due.value;
      dirty = true;
    });
    note.addEventListener('input', () => {
      state.rewrite.note = note.value;
      dirty = true;
    });
    sync();
    replace(
      rewriteBox,
      h(
        'fieldset',
        { class: 'card' },
        h('legend', null, 'Rewrite request'),
        h(
          'div',
          { class: 'field checkbox' },
          required,
          h('label', { for: 'rw-required' }, 'Rewrite required'),
        ),
        field({
          label: 'Due date (end of day, student’s time zone)',
          control: due,
          name: 'rewrite.dueDate',
        }),
        field({ label: 'Instructions for the student', control: note, name: 'rewrite.note' }),
        rw && rw.status !== 'waived'
          ? h(
              'p',
              { class: 'hint' },
              `Current request: ${rw.status}${rw.late ? ' (late)' : ''}. Untick to waive it.`,
            )
          : null,
      ),
    );
  };

  // Optional sample essay for the student: the teacher sets its band; Claude can draft it.
  const renderSample = () => {
    const band = bandInput({
      name: 'sample.band',
      value: state.sample.band,
      kind: 'overall',
      placeholder: '7.5',
      onChange: (v) => {
        state.sample.band = v;
        dirty = true;
      },
    });
    band.id = 'sample-band';
    const text = h('textarea', { name: 'sample.text', rows: '14', maxlength: '10000' });
    text.value = state.sample.text;
    const words = h('p', { class: 'hint', 'aria-live': 'polite' });
    const showWords = () => {
      words.textContent = state.sample.text.trim()
        ? `${countWords(state.sample.text)} words`
        : 'No sample. Leave this empty if you do not want to give one.';
    };
    showWords();
    text.addEventListener('input', () => {
      state.sample.text = text.value;
      dirty = true;
      showWords();
    });
    const analysis = CRITERIA.map((c) => {
      const ta = h('textarea', { name: `sample-analysis-${c}`, rows: '3', maxlength: '10000' });
      ta.value = state.sample.analysis[c];
      ta.addEventListener('input', () => {
        state.sample.analysis[c] = ta.value;
        dirty = true;
      });
      return field({
        label: `Why the sample is better: ${criterionLabel(c, taskType)} (Markdown)`,
        control: ta,
        name: `sample.analysis.${c}`,
      });
    });

    // Draft with Claude: copy a prompt for the chosen band, paste the reply, load it.
    const reply = h('textarea', {
      rows: '6',
      'aria-label': 'Claude’s sample reply',
      placeholder: 'Paste Claude’s JSON reply here',
      maxlength: String(LIMITS.rawText),
    });
    const claudeStatus = h('div', { 'aria-live': 'polite' });
    const copySample = h('button', { type: 'button', class: 'btn' }, 'Copy sample prompt');
    copySample.addEventListener('click', async () => {
      if (state.sample.band === null) {
        replace(claudeStatus, notice('error', 'Choose the band of the sample first.'));
        band.focus();
        return;
      }
      try {
        await copyText(
          buildSamplePrompt({
            taskType,
            prompt: essay.prompt,
            body: essay.body,
            band: state.sample.band,
            scores: state.scores,
          }),
        );
        replace(claudeStatus);
        toast(
          taskType === 'task1_academic'
            ? 'Sample prompt copied. Paste it into Claude (attach the chart if it is a new chat).'
            : 'Sample prompt copied. Paste it into Claude.',
        );
      } catch (err) {
        toast(errorMessage(err), 'error');
      }
    });
    const loadSample = h('button', { type: 'button', class: 'btn btn-primary' }, 'Load sample');
    loadSample.addEventListener('click', async () => {
      const parsed = parseSampleReply(reply.value);
      if (!parsed.ok) {
        replace(
          claudeStatus,
          notice(
            'error',
            h('p', null, h('strong', null, 'Nothing was loaded.')),
            h('ul', null, ...parsed.errors.map((e) => h('li', null, e))),
          ),
        );
        return;
      }
      if (state.sample.text.trim() || CRITERIA.some((c) => state.sample.analysis[c].trim())) {
        const ok = await confirmDialog({
          title: 'Replace the sample essay?',
          message: 'The sample essay and its explanations in the form will be replaced.',
          confirmLabel: 'Replace',
        });
        if (!ok) return;
      }
      state.sample.text = parsed.value.text;
      state.sample.analysis = { ...parsed.value.analysis };
      dirty = true;
      renderSample();
      document.getElementById('sample-heading')?.scrollIntoView({ behavior: 'smooth' });
      toast('Sample loaded. Review it before submitting.');
    });

    replace(
      sampleEssayBox,
      h(
        'fieldset',
        { class: 'card' },
        h('legend', { id: 'sample-heading' }, 'Sample essay (optional)'),
        h(
          'p',
          { class: 'hint' },
          'The student sees the sample, its band and your explanations with the feedback once the score is submitted.',
        ),
        field({ label: 'Band of the sample', control: band, name: 'sample.band' }),
        h(
          'details',
          null,
          h('summary', null, 'Draft the sample with Claude'),
          h(
            'p',
            { class: 'hint' },
            'Choose the band above, copy the prompt into Claude, then paste Claude’s whole answer here. You set the band; Claude writes at that level.',
          ),
          copySample,
          reply,
          h('div', { class: 'actions' }, loadSample),
          claudeStatus,
        ),
        field({ label: 'Sample essay', control: text, name: 'sample.text' }),
        words,
        ...analysis,
      ),
    );
  };

  const sampleBox = h('input', { type: 'checkbox', id: 'is-sample', checked: data.isSample });
  sampleBox.addEventListener('change', async () => {
    try {
      await api('admin.setSample', { essayId: essay.id, sample: sampleBox.checked });
      toast(
        sampleBox.checked ? 'Marked as a calibration sample.' : 'Removed from calibration samples.',
      );
    } catch (err) {
      sampleBox.checked = !sampleBox.checked;
      toast(errorMessage(err), 'error');
    }
  });
  const notifyBox = h('input', { type: 'checkbox', id: 'notify-again' });
  notifyBox.addEventListener('change', () => (state.notifyAgain = notifyBox.checked));

  const reconcileView = h('div');
  const showReconcile = (text: string | null, at?: string) => {
    reconcileSaved = Boolean(text);
    refreshSteps();
    replace(
      reconcileView,
      text
        ? h(
            'details',
            { class: 'card reconcile-box' },
            h('summary', null, 'Reconcile notes', at ? ` · saved ${formatDateTime(at)}` : ''),
            plainText(text),
          )
        : null,
    );
  };
  showReconcile(data.reconcile?.rawText ?? null, data.reconcile?.createdAt);

  // Copy for Claude / Paste Claude draft
  const claudePromptText = () =>
    buildClaudePrompt({
      taskType,
      prompt: essay.prompt,
      topic: data.topics.find((t) => t.id === state.category.topicId)?.label ?? essay.topic,
      diagramType: diagramTypeLabel(state.category.diagramType),
      essayType: essayTypeLabel(state.category.essayType),
      wordCount: countWords(essay.body),
      body: essay.body,
      recurringErrors: data.recurringErrors,
    });
  // Returns the problems and, for each, the stage that fixes it. The first one is opened for the teacher.
  const validate = (forSubmit: boolean): string[] => {
    const found: Array<{ stage: number; text: string }> = [];
    const add = (stage: number, text: string) => found.push({ stage, text });
    if (hasInvalidBand(stageScores))
      add(STAGE_SCORES, 'Fix the scores marked red. Use 7, 6.5 or 7- (a half band below 7).');
    if (taskType === 'task1_academic' && !state.category.diagramType)
      add(STAGE_FINISH, 'Choose the diagram type.');
    if (taskType === 'task2' && (!state.category.topicId || !state.category.essayType))
      add(STAGE_FINISH, 'Choose the topic and the essay type.');
    if (forSubmit && CRITERIA.some((c) => state.scores[c] === null))
      add(STAGE_SCORES, 'Enter all four criterion scores.');
    if (state.errors.some((e) => !e.categoryId))
      add(STAGE_ERRORS, 'Choose a category for every flagged error.');
    if (forSubmit && state.errors.some((e) => e.start === null))
      add(STAGE_ERRORS, 'Place or delete every unplaced error.');
    if (state.rewrite.required && !state.rewrite.dueDate)
      add(STAGE_FINISH, 'Choose a rewrite due date.');
    if (hasInvalidBand(stageFinish))
      add(STAGE_FINISH, 'Fix the sample band marked red. Use a band such as 7.5.');
    else if (state.sample.text.trim() && state.sample.band === null)
      add(STAGE_FINISH, 'Choose the band of the sample essay.');
    if (found.length) goStage(Math.min(...found.map((f) => f.stage)));
    return found.map((f) => f.text);
  };

  const payload = (submit: boolean) => ({
    essayId: essay.id,
    scores: state.scores,
    feedback: state.feedback,
    generalComment: state.generalComment,
    ...state.category,
    errors: state.errors.map((e) => ({
      categoryId: e.categoryId,
      excerpt: e.excerpt,
      start: e.start,
      end: e.end,
      correction: e.correction,
      note: e.note,
    })),
    rewrite: state.rewrite,
    sample: state.sample,
    submit,
    notifyAgain: state.notifyAgain,
    requestId,
  });

  // A scored essay is updated with "Submit score" only, so students never see half-edited scores.
  const saveBtn = h(
    'button',
    { type: 'button', class: 'btn', hidden: essay.status === 'scored' },
    'Save draft',
  );
  const submitBtn = h(
    'button',
    { type: 'button', class: 'btn btn-primary' },
    'Preview and submit score',
  );

  const showOutcome = (res: { email: string; driveRenamed?: boolean }) => {
    const messages: Record<string, Child> = {
      sent: notice('success', 'Score submitted and the result email was sent.'),
      queued: notice(
        'warning',
        'Score submitted. Email queued until tomorrow: the Gmail daily quota is used up. It will be sent automatically.',
      ),
      failed: notice(
        'error',
        'Score submitted, but the email failed to send. Use “Resend email” below or on the Email page.',
      ),
      no_email: notice(
        'success',
        'Score submitted. This student has no email address, so no email was sent.',
      ),
      duplicate: notice(
        'info',
        'Score saved. The email had already been sent, so it was not sent again.',
      ),
      none: notice(
        'success',
        'Score saved. No email was sent (tick “Notify student again” to re-send).',
      ),
      draft: notice('success', 'Draft saved. Nothing has been sent to the student.'),
    };
    replace(formStatus, messages[res.email] ?? notice('success', 'Saved.'));
  };

  saveBtn.addEventListener('click', () => {
    const problems = validate(false);
    if (problems.length)
      return replace(formStatus, notice('error', ...problems.map((p) => h('p', null, p))));
    void busy(saveBtn, 'Saving…', async () => {
      try {
        const res = await api<{ email: string }>('admin.saveScore', payload(false));
        dirty = false;
        showOutcome(res);
      } catch (err) {
        replace(formStatus, errorBox(err), apiFieldList(err));
      }
    });
  });

  submitBtn.addEventListener('click', async () => {
    const problems = validate(true);
    if (problems.length)
      return replace(formStatus, notice('error', ...problems.map((p) => h('p', null, p))));
    // Show exactly what the student will receive before anything is saved or sent.
    let preview: ServerPreview;
    try {
      preview = await busy(submitBtn, 'Preparing preview…', () =>
        api<ServerPreview>('admin.previewResult', payload(true)),
      );
    } catch (err) {
      replace(formStatus, errorBox(err), apiFieldList(err));
      return;
    }
    const categoryName = (id: string | null) =>
      data.categories.find((c) => c.id === id)?.label ?? 'Uncategorised';
    const ok = await openResultPreview(
      {
        taskType,
        body: essay.body,
        criteria: state.scores as Record<Criterion, number>,
        feedback: state.feedback,
        generalComment: state.generalComment,
        errors: state.errors.map((e) => ({
          key: e.key,
          category: categoryName(e.categoryId),
          criterion: data.categories.find((c) => c.id === e.categoryId)?.criterion ?? null,
          excerpt: e.excerpt,
          start: e.start,
          end: e.end,
          correction: e.correction,
          note: e.note,
        })),
        rewriteNote: state.rewrite.required ? state.rewrite.note : '',
        sample:
          state.sample.text.trim() && state.sample.band !== null
            ? { text: state.sample.text, band: state.sample.band, analysis: state.sample.analysis }
            : null,
      },
      preview,
      { alreadyScored: essay.status === 'scored' },
    );
    if (!ok) return;
    await busy(submitBtn, 'Submitting…', async () => {
      try {
        const res = await api<{ email: string }>('admin.saveScore', payload(true));
        dirty = false;
        requestId = newRequestId();
        showOutcome(res);
        setTimeout(reload, 1500);
      } catch (err) {
        replace(formStatus, errorBox(err), apiFieldList(err));
      }
    });
  });

  const renderAll = () => {
    renderScores();
    renderFeedback();
    renderTopic();
    renderErrors();
    renderRewrite();
    renderSample();
    renderText();
  };

  // ---------- Stages (right half) ----------
  // Stage 1 Claude · 2 Other tools · 3 Reconcile · 4 Scores · 5 Errors · 6 Finish.
  const STAGE_SCORES = 3;
  const STAGE_ERRORS = 4;
  const STAGE_FINISH = 5;

  const stageScores = h(
    'div',
    null,
    h('h3', null, 'Band scores'),
    h(
      'p',
      { class: 'hint' },
      'Type 7, 6.5 or 7- (a half band below 7). Each box tidies itself: 6.5 becomes 7.0-. Claude’s draft and the reconciled result fill these boxes for you.',
    ),
    scoreBox,
    h('p', null, overallOut),
    reconcileView,
    generalBox,
    feedbackBox,
  );
  const stageErrors = h(
    'div',
    null,
    h('h3', null, 'Tag errors'),
    tagger,
    h('h3', null, 'Tagged errors'),
    errorsBox,
  );
  const stageFinish = h(
    'div',
    null,
    h('h3', null, 'Topic and type'),
    topicBox,
    sampleEssayBox,
    rewriteBox,
    h(
      'div',
      { class: 'field checkbox' },
      sampleBox,
      h(
        'label',
        { for: 'is-sample' },
        'Use as calibration sample (exported to the Claude Project)',
      ),
    ),
    essay.status === 'scored'
      ? h(
          'div',
          { class: 'field checkbox' },
          notifyBox,
          h('label', { for: 'notify-again' }, 'Notify student again (re-send the result email)'),
        )
      : null,
    emailEventsBox(data, reload, unsaved),
  );

  // ---------- Reference stages ----------
  const claudePanel = buildClaudePanel({
    data,
    claudePromptText,
    onParsed: (draft) => {
      lastDraft = draft;
      refreshSteps();
    },
    onLoad: async (draft, kind) => {
      const errorsOnly = kind === 'errors';
      const what =
        kind === 'reconciled'
          ? 'Claude’s reconciled result'
          : errorsOnly
            ? 'Claude’s error tags'
            : 'Claude’s draft';
      if (state.errors.length || CRITERIA.some((c) => state.scores[c] !== null)) {
        const ok = await confirmDialog({
          title: errorsOnly ? 'Replace the tagged errors?' : `Replace the form with ${what}?`,
          message: errorsOnly
            ? 'The tagged errors in the form will be replaced. Scores and feedback stay as they are. Nothing is sent to the student.'
            : 'Scores, feedback and tagged errors in the form will be replaced. Nothing is sent to the student.',
          confirmLabel: errorsOnly ? 'Load errors' : 'Load into form',
        });
        if (!ok) return;
      }
      const matched = matchClaudeErrors(
        draft.errors,
        activeCats.map((c) => ({ id: c.id, label: c.label })),
        essay.body,
      );
      if (!errorsOnly) {
        state.scores = { ...draft.scores };
        state.feedback = { ...draft.feedback };
        state.generalComment = draft.generalComment;
      }
      // Task 1 Academic has no topic; only Task 2 takes Claude's suggested topic.
      const topic =
        taskType === 'task2' && !errorsOnly
          ? matchTopic(
              draft.suggestedTopic,
              data.topics.filter((t) => t.active),
            )
          : null;
      if (topic) state.category = { ...state.category, topicId: topic };
      state.errors = matched.map((m) => ({
        key: newKey(),
        categoryId: m.categoryId,
        unknownLabel: m.unknownCategory ? m.category : undefined,
        excerpt: m.excerpt,
        start: m.start,
        end: m.end,
        correction: m.correction,
        note: m.note,
      }));
      dirty = true;
      renderAll();
      const flagged = matched.filter((m) => m.unknownCategory).length;
      const unplaced = matched.filter((m) => m.unplaced).length;
      replace(
        formStatus,
        notice(
          flagged || unplaced ? 'warning' : 'success',
          h(
            'p',
            null,
            `${what.charAt(0).toUpperCase()}${what.slice(1)} is loaded into the form. Review and edit before submitting.`,
          ),
          flagged ? h('p', null, `${flagged} error(s) use an unknown category: choose one.`) : null,
          unplaced
            ? h('p', null, `${unplaced} excerpt(s) were not found exactly: place or delete them.`)
            : null,
          taskType === 'task2' && !errorsOnly && draft.suggestedTopic && !topic
            ? h(
                'p',
                null,
                `Claude suggested the topic “${draft.suggestedTopic}”, which is not in the list.`,
              )
            : null,
        ),
      );
      // Take the teacher to the scores to review what was loaded.
      goStage(errorsOnly ? STAGE_ERRORS : STAGE_SCORES);
    },
    onReconcileCopy: async () => {
      const sources = data.sources
        .filter((s) => s.name !== 'Claude' && sourceValues.has(s.id))
        .map((s) => {
          const v = sourceValues.get(s.id)!;
          const cal = data.calibration.find((c) => c.sourceId === s.id);
          return {
            name: s.name,
            scores: v.scores,
            overall: v.overall,
            feedback: v.feedbackText,
            bias: cal?.bias ?? {},
            samples: cal?.samples ?? 0,
          };
        });
      try {
        await copyText(buildReconcilePrompt({ taskType, claudeDraft: lastDraft, sources }));
        toast('Reconcile prompt copied. Paste it into the same Claude chat.');
      } catch (err) {
        toast(errorMessage(err), 'error');
      }
    },
    onReconcileSaved: (text, at) => showReconcile(text, at),
    pastes,
  });

  // Perplexity first: its argument check is the one that feeds the reconcile prompt.
  const sourceTabs = data.sources
    .filter((s) => s.name !== 'Claude' && (s.active || sourceValues.has(s.id)))
    .sort((a, b) => Number(/perplexity/i.test(b.name)) - Number(/perplexity/i.test(a.name)))
    .map((s) => ({
      id: s.id,
      label: s.name,
      panel: sourcePanel(data, s, sourceValues, () => refreshSteps(), pastes),
    }));
  const stageOthers = h(
    'div',
    null,
    h('h3', null, 'Results from other tools'),
    h(
      'p',
      { class: 'hint' },
      'Paste each tool’s feedback and, if it gave them, its scores. These are for reference only and are never shown to the student.',
    ),
    sourceTabs.length
      ? tabs(sourceTabs, 'Other tools').element
      : h('p', { class: 'hint' }, 'No other tools are set up. Skip to the next stage.'),
  );

  const stages: Array<{ label: string; title: string; el: HTMLElement; done: () => boolean }> = [
    {
      label: 'Claude',
      title: 'Copy for Claude and paste its reply',
      el: claudePanel.claudeStep,
      done: () => lastDraft !== null,
    },
    {
      label: 'Other tools',
      title: 'Results from Perplexity and other tools',
      el: stageOthers,
      done: () => [...sourceValues.values()].some((v) => v.feedbackText.trim() !== ''),
    },
    {
      label: 'Reconcile',
      title: 'Reconcile with Claude',
      el: claudePanel.reconcileStep,
      done: () => reconcileSaved,
    },
    {
      label: 'Scores',
      title: 'Band scores and feedback',
      el: stageScores,
      done: () => CRITERIA.every((c) => state.scores[c] !== null),
    },
    {
      label: 'Errors',
      title: 'Tag errors in the essay',
      el: stageErrors,
      done: () => state.errors.length > 0,
    },
    {
      label: 'Finish',
      title: 'Topic, rewrite, sample essay and send',
      el: stageFinish,
      done: () => false,
    },
  ];
  const stepper = h('nav', { class: 'stepper', 'aria-label': 'Scoring stages' });
  const stepButtons = stages.map((_s, i) => {
    const btn = h('button', { type: 'button', class: 'step' });
    btn.addEventListener('click', () => goStage(i));
    stepper.appendChild(btn);
    return btn;
  });
  const stageBody = h('div', { class: 'stage-body' }, ...stages.map((stage) => stage.el));
  const prevBtn = h('button', { type: 'button', class: 'btn' }, '← Back');
  const nextBtn = h('button', { type: 'button', class: 'btn' }, 'Next →');
  prevBtn.addEventListener('click', () => goStage(stageIndex - 1));
  nextBtn.addEventListener('click', () => goStage(stageIndex + 1));

  refreshSteps = () => {
    stages.forEach((s, i) => {
      const done = s.done();
      const btn = stepButtons[i];
      btn.className = `step${i === stageIndex ? ' step-current' : ''}${done ? ' step-done' : ''}`;
      btn.textContent = `${done ? '✓' : i + 1} ${s.label}`;
      if (i === stageIndex) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
      btn.title = s.title;
      s.el.hidden = i !== stageIndex;
    });
    prevBtn.disabled = stageIndex === 0;
    nextBtn.disabled = stageIndex === stages.length - 1;
  };
  goStage = (i: number) => {
    stageIndex = Math.min(stages.length - 1, Math.max(0, i));
    refreshSteps();
    stageBody.scrollTop = 0;
    updateTagJump();
  };
  // Edits made inside a stage can change a ✓ (typing scores, saving a note): re-check shortly after.
  stageBody.addEventListener('input', () => refreshSteps());
  stageBody.addEventListener('change', () => refreshSteps());

  const stagePanel = h(
    'section',
    { class: 'split-right', 'aria-label': 'Scoring' },
    stepper,
    stageBody,
    h(
      'div',
      { class: 'split-footer' },
      formStatus,
      h(
        'div',
        { class: 'split-actions' },
        h('div', { class: 'actions' }, prevBtn, nextBtn),
        h('div', { class: 'actions' }, saveBtn, submitBtn),
      ),
    ),
  );

  renderAll();
  // An essay that is already scored is opened to correct its scores, not to start again.
  goStage(essay.status === 'scored' ? STAGE_SCORES : 0);
  const del = deleteEssayButton(
    { id: essay.id, topic: essay.topic, studentName: data.student?.name ?? 'the student' },
    () => {
      setUnsavedCheck(null);
      navigate(queuePath());
    },
  );
  const exportBtn = exportFeedbackButton(data);
  const change = changeStudentControl(
    { id: essay.id, scored: essay.queueStatus === 'scored' },
    data.student ? { id: data.student.id, name: data.student.name } : null,
    () => dirty,
    reload,
  );
  const edit = editEssayControl(
    { id: essay.id, body: essay.body, scored: essay.status === 'scored' },
    () => dirty,
    reload,
  );
  const pageEl = page(
    `Score: ${data.student?.name ?? 'Student'} – ${essay.topic}`,
    h(
      'div',
      { class: 'scoring-tools' },
      link(queuePath(), '← Back to the queue'),
      exportBtn ? [exportBtn.button, exportBtn.status] : null,
      change.button,
      edit.button,
      del.status,
      del.button,
    ),
    change.panel,
    edit.panel,
    h('div', { class: 'scoring-split' }, essayPanel, stagePanel),
  );
  // The scoring page uses the full screen width: essay on the left, stages on the right.
  pageEl.classList.add('page-wide');
  return pageEl;
}

function apiFieldList(err: unknown): Child {
  if (!(err instanceof ApiClientError) || !Object.keys(err.fields).length) return null;
  return h(
    'ul',
    { class: 'field-error' },
    ...Object.entries(err.fields).map(([k, v]) => h('li', null, `${k}: ${v}`)),
  );
}

function driveStatusBox(
  data: AdminEssayResponse,
  reload: () => void,
  unsaved: () => boolean,
): Child {
  const status = data.essay.driveStatus;
  const copied = () => h('p', { class: 'hint' }, 'Copied to Google Drive.');
  if (status === 'ok') return copied();
  if (status === 'failed' || status === 'pending' || status === '') {
    const btn = h('button', { type: 'button', class: 'btn btn-small' }, 'Retry Drive copy');
    const out = h('span', { 'aria-live': 'polite' });
    btn.addEventListener('click', () =>
      busy(btn, 'Saving to Drive…', async () => {
        try {
          const res = await api<{ driveStatus: string }>('admin.retryDrive', {
            essayId: data.essay.id,
          });
          toast(
            res.driveStatus === 'ok' ? 'Copied to Drive.' : 'Drive copy failed again.',
            res.driveStatus === 'ok' ? 'info' : 'error',
          );
          // Reloading would drop scores and feedback that are not saved yet.
          if (!unsaved()) reload();
          else if (res.driveStatus === 'ok') box.replaceWith(copied());
        } catch (err) {
          replace(out, errorBox(err));
        }
      }),
    );
    const box = notice(
      status === 'failed' ? 'error' : 'warning',
      status === 'failed' ? 'Drive copy failed. ' : 'Not yet copied to Drive. ',
      btn,
      out,
    );
    return box;
  }
  return null;
}

function emailEventsBox(
  data: AdminEssayResponse,
  reload: () => void,
  unsaved: () => boolean,
): Child {
  const events = data.emailEvents;
  if (!events.length) return null;
  const lastByKey = new Map<string, (typeof events)[number]>();
  for (const e of events) {
    const prev = lastByKey.get(e.key);
    if (!prev || prev.status !== 'sent') lastByKey.set(e.key, e);
  }
  const needsRetry = [...lastByKey.values()].filter((e) => e.status === 'failed');
  const btn = needsRetry.length
    ? h('button', { type: 'button', class: 'btn btn-small' }, 'Resend email')
    : null;
  const out = h('div', { 'aria-live': 'polite' });
  btn?.addEventListener('click', () =>
    busy(btn, 'Sending…', async () => {
      try {
        const res = await api<{ outcomes: Record<string, number> }>('admin.resendEmail', {
          essayId: data.essay.id,
        });
        toast(
          `Email: ${
            Object.entries(res.outcomes)
              .map(([k, v]) => `${v} ${k}`)
              .join(', ') || 'nothing to resend'
          }.`,
        );
        // Reloading would drop scores and feedback that are not saved yet.
        if (!unsaved()) return reload();
        btn.hidden = true;
        replace(
          out,
          h('p', { class: 'hint' }, 'Done. This table updates after you save and reload the page.'),
        );
      } catch (err) {
        replace(out, errorBox(err));
      }
    }),
  );
  return h(
    'div',
    { class: 'card' },
    h('h3', null, 'Emails for this essay'),
    table(
      ['Type', 'Status', 'When'],
      events.map((e) => [
        e.type,
        [
          badge(
            e.status,
            e.status === 'sent' ? 'success' : e.status === 'failed' ? 'danger' : 'warning',
          ),
          e.error ? h('div', { class: 'hint' }, e.error) : null,
        ],
        formatDateTime(e.createdAt),
      ]),
    ),
    btn,
    out,
  );
}

function biasLine(data: AdminEssayResponse, sourceId: string, name: string): Child {
  const cal = data.calibration.find((c) => c.sourceId === sourceId);
  if (!cal || cal.samples === 0) return h('p', { class: 'hint' }, `${name}: no bias recorded yet.`);
  const parts = CRITERIA.map(
    (c) => `${CRITERION_SHORT[c]} ${cal.bias[c] === null ? 'n/a' : signed(cal.bias[c]!)}`,
  );
  return h(
    'p',
    { class: 'hint' },
    h(
      'strong',
      null,
      `${name}: ${cal.bias.overall === null ? 'n/a' : signed(cal.bias.overall)} overall`,
    ),
    ` (${cal.samples} essays · ${parts.join(' · ')} · within 0.5 band ${cal.within.overall === null ? 'n/a' : `${Math.round(cal.within.overall * 100)}%`})`,
  );
}

function sourcePanel(
  data: AdminEssayResponse,
  source: { id: string; name: string },
  values: Map<string, SourceFeedbackView>,
  onSaved: () => void,
  pastes: Array<() => boolean>,
): HTMLElement {
  const existing = values.get(source.id);
  // Scores are optional: an empty box means the tool gave none.
  const scoreValues = Object.fromEntries(
    CRITERIA.map((c) => [c, existing?.scores[c] ?? null]),
  ) as Record<Criterion, number | null>;
  let overallValue: number | null = existing?.overall ?? null;
  const boxes = Object.fromEntries(
    CRITERIA.map((c) => [
      c,
      bandInput({
        name: `${source.id}-${c}`,
        value: scoreValues[c],
        placeholder: 'Not given',
        onChange: (v) => (scoreValues[c] = v),
      }),
    ]),
  ) as Record<Criterion, HTMLInputElement>;
  const overall = bandInput({
    name: `${source.id}-overall`,
    value: overallValue,
    kind: 'overall',
    placeholder: 'Not given',
    onChange: (v) => (overallValue = v),
  });
  const text = h('textarea', { rows: '8', maxlength: String(LIMITS.rawText) });
  text.value = existing?.feedbackText ?? '';
  let savedText = text.value;
  pastes.push(() => text.value !== savedText);
  const status = h('div', { 'aria-live': 'polite' });
  const save = h(
    'button',
    { type: 'button', class: 'btn btn-primary' },
    `Save ${source.name} result`,
  );
  const root = h('div');
  save.addEventListener('click', () => {
    if (hasInvalidBand(root)) {
      replace(status, notice('error', 'Fix the scores marked red first. Use 7, 6.5 or 7-.'));
      return;
    }
    return busy(save, 'Saving…', async () => {
      const sentText = text.value;
      try {
        const saved = await api<SourceFeedbackView>('admin.saveSourceFeedback', {
          essayId: data.essay.id,
          sourceId: source.id,
          scores: scoreValues,
          overall: overallValue,
          feedbackText: sentText,
        });
        savedText = sentText;
        values.set(source.id, saved);
        onSaved();
        replace(
          status,
          notice(
            'success',
            `${source.name} result saved ${formatDateTime(saved.createdAt)}. Reference only — never shown to the student.`,
          ),
        );
      } catch (err) {
        replace(status, errorBox(err));
      }
    });
  });
  const isPerplexity = /perplexity/i.test(source.name);
  root.append(
    ...[
      biasLine(data, source.id, source.name),
      isPerplexity
        ? h(
            'p',
            { class: 'hint' },
            'Paste the argument check here. It feeds the Task Response / Task Achievement review in the reconcile prompt.',
          )
        : null,
      h(
        'div',
        { class: 'score-inputs' },
        ...CRITERIA.map((c) =>
          field({ label: criterionLabel(c, data.essay.taskType), control: boxes[c] }),
        ),
      ),
      field({ label: 'Overall (optional)', control: overall }),
      field({ label: `${source.name} feedback (pasted as plain text)`, control: text }),
      save,
      status,
    ].filter((x): x is HTMLElement => x !== null),
  );
  return root;
}

function buildClaudePanel(opts: {
  data: AdminEssayResponse;
  claudePromptText: () => string;
  onParsed: (draft: ClaudeDraft) => void;
  onLoad: (draft: ClaudeDraft, kind: 'draft' | 'reconciled' | 'errors') => void;
  onReconcileCopy: () => void;
  onReconcileSaved: (text: string, at: string) => void;
  pastes: Array<() => boolean>;
}) {
  const { data } = opts;
  const essay = data.essay;
  const reply = h('textarea', {
    rows: '10',
    'aria-label': 'Claude reply',
    placeholder: 'Paste Claude’s JSON reply here',
    maxlength: String(LIMITS.rawText),
  });
  const result = h('div', { 'aria-live': 'polite' });
  const check = h('button', { type: 'button', class: 'btn btn-primary' }, 'Check reply');
  const preview = h('pre', {
    class: 'plain-text card',
    tabindex: '0',
    'aria-label': 'Text copied for Claude',
  });

  const showParsed = (draft: ClaudeDraft, savedAt?: string) => {
    const unknown = matchClaudeErrors(
      draft.errors,
      data.categories.filter((c) => c.active).map((c) => ({ id: c.id, label: c.label })),
      essay.body,
    );
    const load = h('button', { type: 'button', class: 'btn btn-primary' }, 'Load into form');
    load.addEventListener('click', () => opts.onLoad(draft, 'draft'));
    // A scored essay can take only the new error tags, keeping its scores and feedback.
    const loadErrors =
      essay.status === 'scored'
        ? h('button', { type: 'button', class: 'btn' }, 'Load errors only')
        : null;
    loadErrors?.addEventListener('click', () => opts.onLoad(draft, 'errors'));
    replace(
      result,
      notice(
        'success',
        h(
          'p',
          null,
          `Valid reply${savedAt ? `, saved ${formatDateTime(savedAt)}` : ''}. Overall band recalculated by the app: `,
          h('strong', null, formatBand(draft.overall)),
          '.',
        ),
        h(
          'p',
          null,
          CRITERIA.map((c) => `${CRITERION_SHORT[c]} ${formatComponentBand(draft.scores[c])}`).join(
            ' · ',
          ),
        ),
        h(
          'p',
          null,
          `${draft.errors.length} error(s): ${unknown.filter((u) => u.unknownCategory).length} with unknown category, ${unknown.filter((u) => u.unplaced).length} unplaced.`,
        ),
      ),
      h('div', { class: 'actions' }, load, loadErrors),
      loadErrors
        ? h(
            'p',
            { class: 'hint' },
            '“Load errors only” keeps this essay’s scores and feedback and replaces just the tagged errors.',
          )
        : null,
    );
  };

  check.addEventListener('click', () => {
    const parsed = parseClaudeReply(reply.value);
    if (!parsed.ok) {
      replace(
        result,
        notice(
          'error',
          h('p', null, h('strong', null, 'The reply is not valid. Nothing was loaded.')),
          h('ul', null, ...parsed.errors.map((e) => h('li', null, e))),
        ),
      );
      return;
    }
    opts.onParsed(parsed.value);
    void busy(check, 'Saving…', async () => {
      const sentReply = reply.value;
      try {
        const saved = await api<{ createdAt: string }>('admin.saveClaudeDraft', {
          essayId: essay.id,
          rawText: sentReply,
        });
        savedReply = sentReply;
        showParsed(parsed.value, saved.createdAt);
      } catch (err) {
        replace(result, errorBox(err));
      }
    });
  });

  if (data.claudeDraft?.parsed) {
    reply.value = data.claudeDraft.rawText;
    showParsed(data.claudeDraft.parsed, data.claudeDraft.createdAt);
  }
  let savedReply = reply.value;
  opts.pastes.push(() => reply.value !== savedReply);

  const showPreview = h(
    'details',
    null,
    h('summary', null, 'Show the text that will be copied'),
    preview,
  );
  showPreview.addEventListener('toggle', () => {
    preview.textContent = opts.claudePromptText();
  });

  const reconcileText = h('textarea', {
    rows: '6',
    'aria-label': 'Reconcile notes',
    maxlength: String(LIMITS.rawText),
  });
  reconcileText.value = data.reconcile?.rawText ?? '';
  let savedNotes = reconcileText.value;
  opts.pastes.push(() => reconcileText.value !== savedNotes);
  const reconcileStatus = h('div', { 'aria-live': 'polite' });
  const copyReconcile = h('button', { type: 'button', class: 'btn' }, 'Copy reconcile prompt');
  copyReconcile.addEventListener('click', () => opts.onReconcileCopy());
  const saveNotes = async () => {
    const sentNotes = reconcileText.value;
    const res = await api<{ createdAt: string }>('admin.saveReconcile', {
      essayId: essay.id,
      rawText: sentNotes,
    });
    savedNotes = sentNotes;
    opts.onReconcileSaved(sentNotes, res.createdAt);
  };
  const saveReconcile = h('button', { type: 'button', class: 'btn' }, 'Save reconcile notes');
  saveReconcile.addEventListener('click', () =>
    busy(saveReconcile, 'Saving…', async () => {
      try {
        await saveNotes();
        replace(
          reconcileStatus,
          notice('success', 'Reconcile notes saved. They never change the form automatically.'),
        );
      } catch (err) {
        replace(reconcileStatus, errorBox(err));
      }
    }),
  );
  // Loads the revised JSON at the end of Claude's reconcile answer (and saves the notes too).
  const loadReconciled = h(
    'button',
    { type: 'button', class: 'btn btn-primary' },
    'Load reconciled result into form',
  );
  loadReconciled.addEventListener('click', () => {
    const parsed = parseReconcileReply(reconcileText.value);
    if (!parsed.ok) {
      replace(
        reconcileStatus,
        notice(
          'error',
          h('p', null, h('strong', null, 'Nothing was loaded.')),
          h('ul', null, ...parsed.errors.map((e) => h('li', null, e))),
        ),
      );
      return;
    }
    void busy(loadReconciled, 'Loading…', async () => {
      try {
        await saveNotes();
        replace(
          reconcileStatus,
          notice(
            'success',
            `Reconciled result: overall ${formatBand(parsed.value.overall)} (${CRITERIA.map((c) => `${CRITERION_SHORT[c]} ${formatComponentBand(parsed.value.scores[c])}`).join(' · ')}).`,
          ),
        );
        opts.onLoad(parsed.value, 'reconciled');
      } catch (err) {
        replace(reconcileStatus, errorBox(err));
      }
    });
  });

  const copyBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Copy for Claude');
  copyBtn.addEventListener('click', async () => {
    try {
      await copyText(opts.claudePromptText());
      toast(
        essay.taskType === 'task1_academic'
          ? 'Copied. Paste it into your Claude Project and attach the chart image.'
          : 'Copied. Paste it into your Claude Project.',
      );
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  });

  // Copy + paste of Claude's first draft (stage 1).
  const claudeStep = h(
    'div',
    null,
    h('h3', null, 'Copy for Claude'),
    h(
      'p',
      { class: 'hint' },
      'Copies the task, prompt, topic, word count, the essay (as data) and the student’s recurring errors.',
    ),
    copyBtn,
    showPreview,
    essay.taskType === 'task1_academic'
      ? notice(
          'warning',
          'Task 1 Academic: download the chart image (under the prompt) and attach it in the Claude chat.',
        )
      : null,
    h('h3', null, 'Paste Claude’s reply'),
    reply,
    h('div', { class: 'actions' }, check),
    result,
  );

  // Reconcile with the other tools (stage 3).
  const reconcileStep = h(
    'div',
    null,
    h('h3', null, 'Reconcile with the other tools'),
    h(
      'p',
      { class: 'hint' },
      'After saving the other tools’ results in stage 2, copy this prompt into the same Claude chat and paste the whole answer below. Claude ends it with the revised result, which you can load into the form.',
    ),
    copyReconcile,
    field({ label: 'Reconcile notes (Claude’s whole answer)', control: reconcileText }),
    h('div', { class: 'actions' }, loadReconciled, saveReconcile),
    reconcileStatus,
  );
  return { claudeStep, reconcileStep, focusPaste: () => reply.focus() };
}
