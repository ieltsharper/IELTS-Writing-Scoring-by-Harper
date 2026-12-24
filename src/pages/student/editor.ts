// Writing an essay: mode picker, practice editor (drafts) and the timed editor
// used by Test mode and Assigned test mode.
import { MIN_WORDS, TASK_TYPE_LABELS, TIME_LIMITS, type TaskType } from '../../../shared/constants';
import { countWords } from '../../../shared/wordCount';
import { api, ApiClientError } from '../../api';
import { h, replace } from '../../dom';
import { dropCopy, openDraft, withTimeout } from '../../draftCopy';
import { essayKey, practiceTexts } from '../../keptEssay';
import {
  navigate,
  onLeave,
  replaceAddress,
  type RouteContext,
  setUnsavedCheck,
} from '../../router';
import { getToken, getUser } from '../../session';
import { getConfig } from '../../state';
import type { AppConfig, EssayDetail, EssaySummary } from '../../types';
import {
  async,
  busy,
  confirmDialog,
  errorBox,
  errorMessage,
  field,
  link,
  notice,
  page,
  selectEl,
  showFieldErrors,
  toast,
  guidanceBox,
} from '../../ui/components';
import { clock, formatDateTime, modeLabel, taskLabel } from '../../ui/format';
import { categoryFields } from '../../ui/categoryFields';
import { otherVersion } from '../../ui/keptText';
import { categoryForBankPrompt, promptBankPicker } from '../../ui/promptBank';
import { type PickedImage, readImageFile, remoteImage, IMAGE_ACCEPT } from '../../ui/image';

const SERVER_SAVE_MS = 120_000;
const PRACTICE_SAVE_MS = 60_000;
/** A request without an answer for this long is given up, so the next one can be sent. */
const SAVE_TIMEOUT_MS = 45_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const isLocked = (err: unknown) => err instanceof ApiClientError && err.code === 'forbidden';

/** The last save of a practice essay; it may still be under way after leaving the page. */
let lastPracticeSave: Promise<unknown> = Promise.resolve();
/** Opening the form again before that save is done could make a second draft. */
const practiceSaved = () =>
  Promise.race([lastPracticeSave, new Promise((resolve) => setTimeout(resolve, 10_000))]);

export function newEssayPage(ctx: RouteContext): Node {
  const mode = ctx.query.get('mode');
  if (mode === 'practice') {
    return page(
      'Practice essay',
      async(
        () => practiceSaved().then(getConfig),
        (config) => practiceEditor(config, null, null),
      ),
    );
  }
  if (mode === 'test') {
    return page(
      'Start a timed test',
      async(getConfig, (config) => testSetup(config)),
    );
  }
  return page(
    'Start a new essay',
    h('p', null, 'Choose how you want to write. Both modes are scored the same way.'),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Practice mode'),
        h(
          'ul',
          null,
          h('li', null, 'No time limit'),
          h('li', null, 'Type here or paste text written elsewhere'),
          h('li', null, 'Save drafts and come back later'),
        ),
        link('/new?mode=practice', 'Start practice', { class: 'btn btn-primary' }),
      ),
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'Test mode'),
        h(
          'ul',
          null,
          h('li', null, '20 minutes for Task 1, 40 minutes for Task 2'),
          h('li', null, 'Typed here only — pasting is blocked'),
          h('li', null, 'One sitting; submitted automatically when time runs out'),
        ),
        link('/new?mode=test', 'Set up a test', { class: 'btn btn-primary' }),
      ),
    ),
    h(
      'p',
      null,
      'Your teacher may also set tests for you: see ',
      link('/assigned', 'Assigned to me'),
      '.',
    ),
  );
}

export function writePage(ctx: RouteContext): Node {
  return async(
    async () => {
      const [config, essay] = await Promise.all([
        getConfig(),
        api<EssayDetail>('essays.get', { id: ctx.params.id }),
      ]);
      const parent =
        essay.parentEssayId && essay.status === 'draft'
          ? await api<EssayDetail>('essays.get', { id: essay.parentEssayId })
          : null;
      return { config, essay, parent };
    },
    ({ config, essay, parent }) => {
      if (essay.status !== 'draft') {
        navigate(`/essays/${essay.id}`, { replace: true });
        return null;
      }
      if (essay.mode === 'practice') {
        return page(parent ? 'Rewrite' : 'Practice essay', practiceEditor(config, essay, parent));
      }
      return timedEditor(essay);
    },
    'Loading your essay…',
  );
}

export function rewritePage(ctx: RouteContext): Node {
  return page(
    'Submit a rewrite',
    async(
      async () => {
        const [config, parent, mine] = await Promise.all([
          getConfig(),
          api<EssayDetail>('essays.get', { id: ctx.params.parentId }),
          api<EssaySummary[]>('essays.listMine'),
        ]);
        return { config, parent, mine };
      },
      ({ config, parent, mine }) => {
        const existing = mine.find((e) => e.parentEssayId === parent.id && e.status === 'draft');
        if (existing) {
          navigate(`/write/${existing.id}`, { replace: true });
          return null;
        }
        if (!parent.rewrite || !['requested', 'overdue'].includes(parent.rewrite.status)) {
          return notice('info', 'There is no open rewrite request for this essay.');
        }
        return practiceEditor(config, null, parent);
      },
    ),
  );
}

function wordCountBox(taskType: () => TaskType, body: HTMLTextAreaElement): HTMLElement {
  const out = h('p', { class: 'word-count', 'aria-live': 'polite' });
  const update = () => {
    const n = countWords(body.value);
    const min = MIN_WORDS[taskType()];
    out.textContent = `${n} word${n === 1 ? '' : 's'}`;
    if (n > 0 && n < min) {
      out.append(
        ' · ',
        h(
          'span',
          { class: 'warn' },
          `${TASK_TYPE_LABELS[taskType()]} answers should be at least ${min} words. You can still submit.`,
        ),
      );
    }
  };
  body.addEventListener('input', update);
  update();
  return out;
}

/** Practice: no typing for this long pauses the clock (walking away does not count). */
const PRACTICE_IDLE_MS = 3 * 60_000;
const PRACTICE_MAX_SECONDS = 6 * 3600;

/**
 * Practice mode's clock: how long the student has spent writing. Starts at the first keystroke
 * in the essay and counts while the page is open, not paused and typed in within 3 minutes.
 */
function practiceClock(
  taskType: () => TaskType,
  body: HTMLTextAreaElement,
  startSeconds: number,
): { el: HTMLElement; seconds: () => number } {
  let seconds = Math.min(PRACTICE_MAX_SECONDS, Math.max(0, startSeconds));
  let started = seconds > 0;
  let paused = false;
  let lastInput = 0;
  const time = h('strong', { class: 'practice-clock-time' });
  const state = h('span', { class: 'hint' });
  const pauseBtn = h('button', { type: 'button', class: 'btn btn-small', hidden: true }, 'Pause');
  const idle = () => Date.now() - lastInput > PRACTICE_IDLE_MS;
  const render = () => {
    time.textContent = clock(seconds * 1000);
    pauseBtn.hidden = !started;
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    state.textContent = !started
      ? `Starts when you begin writing. IELTS allows about ${TIME_LIMITS[taskType()]} minutes for ${TASK_TYPE_LABELS[taskType()]}.`
      : paused
        ? 'Paused.'
        : idle()
          ? 'Paused while you are not typing.'
          : `IELTS allows about ${TIME_LIMITS[taskType()]} minutes.`;
  };
  body.addEventListener('input', () => {
    lastInput = Date.now();
    started = true;
    paused = false;
    render();
  });
  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    // Resuming counts at once, even before the next keystroke.
    if (!paused) lastInput = Date.now();
    render();
  });
  const timer = window.setInterval(() => {
    if (started && !paused && document.visibilityState === 'visible' && !idle()) {
      seconds = Math.min(PRACTICE_MAX_SECONDS, seconds + 1);
    }
    render();
  }, 1000);
  onLeave(() => window.clearInterval(timer));
  render();
  const el = h(
    'div',
    { class: 'practice-clock', role: 'group', 'aria-label': 'Time spent writing' },
    h('span', null, 'Time spent '),
    time,
    pauseBtn,
    state,
  );
  return { el, seconds: () => seconds };
}

/** Practice mode editor, also used for rewrites (prompt, topic, task type and image come from the original). */
function practiceEditor(
  config: AppConfig,
  essay: EssayDetail | null,
  parent: EssayDetail | null,
): HTMLElement {
  let currentId = essay?.id ?? null;
  let pendingImage: PickedImage | null = null;
  let hasImage = essay?.hasImage ?? false;
  let dirty = false;
  const isRewrite = Boolean(parent);
  const source = parent ?? essay;

  const taskSel = selectEl(
    'taskType',
    Object.entries(TASK_TYPE_LABELS).map(([value, label]) => ({ value, label })),
    source?.taskType ?? 'task2',
  );
  const category = categoryFields(config.topics, {
    topicId: source?.topicId ?? '',
    diagramType: source?.diagramType ?? '',
    essayType: source?.essayType ?? '',
  });
  const prompt = h('textarea', { name: 'prompt', rows: '4', maxlength: '4000' });
  prompt.value = source?.prompt ?? '';
  const testDate = h('input', { type: 'date', name: 'testDate', value: essay?.testDate ?? '' });
  const body = h('textarea', {
    name: 'body',
    rows: '18',
    class: 'essay-input',
    spellcheck: 'false',
    autocapitalize: 'sentences',
  });
  body.value = essay?.body ?? '';
  const fileInput = h('input', { type: 'file', name: 'image', accept: IMAGE_ACCEPT });
  const imagePreview = h('div', { class: 'image-preview' });
  const status = h('div', { 'aria-live': 'polite' });

  if (isRewrite) {
    taskSel.disabled = true;
    category.disable();
    prompt.readOnly = true;
  }

  const showImage = () => {
    if (pendingImage) {
      replace(
        imagePreview,
        h('img', {
          src: `data:${pendingImage.mimeType};base64,${pendingImage.base64}`,
          alt: 'Chart image you selected',
        }),
      );
    } else if (hasImage && (essay || parent)) {
      replace(
        imagePreview,
        remoteImage(
          'essays.image',
          { essayId: isRewrite ? parent!.id : essay!.id },
          'Chart or diagram for this task',
        ),
      );
    } else {
      replace(imagePreview);
    }
  };
  if (isRewrite) hasImage = parent!.hasImage;
  showImage();

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      pendingImage = await readImageFile(file);
      touched();
      showImage();
      showFieldErrors(form, {});
    } catch (err) {
      fileInput.value = '';
      showFieldErrors(form, { image: errorMessage(err) });
    }
  });

  const imageField = field({
    label: 'Chart or diagram image (PNG, JPG or AVIF, max 5 MB)',
    control: fileInput,
    name: 'image',
    hint: 'Required for Task 1 Academic. Attach the chart from the question.',
  });
  imageField.append(imagePreview);
  // Task 2: pick a question from the prompt bank (not for rewrites: the question is fixed).
  const bank = promptBankPicker((picked) => {
    prompt.value = picked.prompt;
    category.setValues(categoryForBankPrompt(picked, config.topics));
    touched();
    toast('Question added. Check the topic and essay type.');
    prompt.focus();
  });
  // ---- The copy kept in this browser ----
  const texts = () =>
    practiceTexts({
      ...category.values(),
      body: body.value,
      prompt: prompt.value,
      taskType: taskSel.value,
      testDate: testDate.value,
    });
  let key = parent
    ? `rewrite-${parent.id}`
    : essay
      ? essayKey(essay)
      : `new-${getUser()?.id ?? ''}`;
  let draft = openDraft(
    key,
    practiceTexts({
      body: essay?.body ?? '',
      prompt: source?.prompt ?? '',
      taskType: source?.taskType ?? 'task2',
      topicId: source?.topicId,
      diagramType: source?.diagramType,
      essayType: source?.essayType,
      testDate: essay?.testDate,
    }),
  );
  /** Counts the changes, to see whether something was typed while a save was under way. */
  let changes = 0;
  const touched = () => {
    changes++;
    dirty = true;
    draft.write(texts());
  };
  const show = (kept: string[]) => {
    if (!isRewrite) {
      const [, question, taskType, topicId, diagramType, essayType] = kept;
      prompt.value = question;
      taskSel.value = taskType;
      category.setValues({ topicId, diagramType, essayType });
      syncTaskType();
    }
    testDate.value = kept[6];
    body.value = kept[0];
    body.dispatchEvent(new Event('input'));
  };
  const syncTaskType = () => {
    const task1 = taskSel.value === 'task1_academic';
    bank.hidden = taskSel.value !== 'task2' || isRewrite;
    imageField.hidden = !task1 || isRewrite;
    imagePreview.hidden = !task1;
    category.setTaskType(taskSel.value);
  };
  taskSel.addEventListener('change', syncTaskType);

  const startFromOriginal =
    isRewrite && !essay
      ? h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              if (
                !body.value.trim() ||
                window.confirm('Replace your text with the original essay?')
              ) {
                body.value = parent!.body;
                body.dispatchEvent(new Event('input'));
              }
            },
          },
          'Start from my original text',
        )
      : null;

  const timer = practiceClock(() => taskSel.value as TaskType, body, essay?.timeUsedSeconds ?? 0);
  const payload = () => ({
    timeSpentSeconds: timer.seconds(),
    id: currentId ?? undefined,
    parentEssayId: parent?.id ?? undefined,
    taskType: taskSel.value,
    ...category.values(),
    prompt: prompt.value,
    body: body.value,
    testDate: testDate.value || undefined,
    image: pendingImage ?? undefined,
  });

  // ---- Saving: one request at a time, by the button, every minute and when leaving ----
  let left = false;
  let submitting = false;
  let saving = 0;
  let queue: Promise<unknown> = Promise.resolve();
  /** The body of a new essay whose save had no answer: the server may have created it. */
  let unanswered = draft.restored && !currentId && !isRewrite ? draft.texts[0] : null;
  const session = getToken();

  const adopt = (saved: EssayDetail) => {
    if (currentId && currentId !== saved.id) return;
    if (!currentId && !isRewrite) {
      // From now on the text belongs to this essay, not to "the new essay".
      const now = texts();
      const newKey = key;
      key = essayKey(saved);
      draft = openDraft(key, practiceTexts(saved));
      draft.write(now);
      dropCopy(newKey);
    }
    currentId = saved.id;
    hasImage = saved.hasImage;
    draft.saved(practiceTexts(saved));
    if (left) return;
    deleteBtn.hidden = isRewrite;
    restoredNote.remove();
    replaceAddress(`/write/${saved.id}`);
  };

  /** Finds the draft made by a save whose answer was lost, so it is not made twice. */
  const findUnanswered = async (sent: string) => {
    if (!sent.trim()) return;
    const words = countWords(sent);
    const mine = await api<EssaySummary[]>('essays.listMine');
    for (const e of mine) {
      if (e.status !== 'draft' || e.mode !== 'practice' || e.parentEssayId) continue;
      if (e.wordCount !== words) continue;
      const found = await api<EssayDetail>('essays.get', { id: e.id });
      if (found.body.trim() === sent.trim()) return adopt(found);
    }
  };

  const saveOnce = async (): Promise<EssayDetail> => {
    // It waited its turn, and by now another student may have logged in on this computer.
    if (getToken() !== session) throw new Error('Logged out');
    if (!currentId && unanswered !== null) {
      await findUnanswered(unanswered);
      unanswered = null;
    }
    const at = changes;
    const image = pendingImage;
    const sent = payload();
    draft.sending(texts());
    try {
      const saved = await withTimeout(
        api<EssayDetail>('essays.saveDraft', sent),
        image ? UPLOAD_TIMEOUT_MS : SAVE_TIMEOUT_MS,
        // Too late: it may have put older text on the server, so save again.
        (late) => {
          adopt(late);
          dirty = true;
        },
      );
      adopt(saved);
      if (pendingImage === image) pendingImage = null;
      dirty = changes !== at;
      return saved;
    } catch (err) {
      const answered = err instanceof ApiClientError && err.code !== 'network';
      if (!currentId && !isRewrite && !answered) unanswered = sent.body;
      throw err;
    }
  };
  const save = (): Promise<EssayDetail> => {
    saving++;
    const run = queue.then(saveOnce).finally(() => saving--);
    queue = run.catch(() => undefined);
    lastPracticeSave = queue;
    return run;
  };
  /** The server only takes a practice essay with its topic (or diagram type). */
  const canSave = () =>
    Boolean(body.value.trim()) && (isRewrite || !Object.keys(category.errors()).length);

  const autosaveNote = h('p', { class: 'save-status', 'aria-live': 'polite' });
  const autosave = async () => {
    if (!dirty || saving || submitting) return;
    if (!canSave()) {
      if (body.value.trim() && draft.stored) {
        autosaveNote.textContent =
          'Your text is kept in this browser. Choose the topic and type above to save it online too.';
      }
      return;
    }
    try {
      await save();
      autosaveNote.textContent = `Saved automatically at ${new Date().toLocaleTimeString()}.`;
    } catch (err) {
      if (left) return;
      if (isLocked(err)) return openSubmitted();
      autosaveNote.textContent = draft.stored
        ? 'Not saved online yet. Your text is kept in this browser.'
        : 'Not saved yet. Copy your text to be safe.';
    }
  };
  /** Submitted already, for example in another tab: its page shows any text it did not get. */
  const openSubmitted = () => {
    dirty = false;
    navigate(`/essays/${currentId}`);
  };
  const autosaveTimer = window.setInterval(() => void autosave(), PRACTICE_SAVE_MS);
  onLeave(() => {
    left = true;
    window.clearInterval(autosaveTimer);
    if (!dirty || submitting) return;
    if (getToken() && canSave()) void save().catch(() => undefined);
    else if (draft.stored && body.value.trim()) {
      toast('Your essay is kept in this browser. Open it here again to continue.');
    }
  });

  const restoredNote = h('div');
  if (draft.restored && !essay && !isRewrite) {
    const again = draft.texts[2] === 'task1_academic' ? ' Attach the chart image again.' : '';
    replace(
      restoredNote,
      notice(
        'info',
        h('p', null, `This is the essay you were writing here before.${again}`),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small',
            onclick: () => {
              if (!window.confirm('Delete this text and start with an empty page?')) return;
              dirty = false;
              dropCopy(key);
              navigate('/new?mode=practice');
            },
          },
          'Start with an empty page',
        ),
      ),
    );
  }

  const saveBtn = h('button', { type: 'button', class: 'btn' }, 'Save draft');
  const submitBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Submit');
  const deleteBtn = h(
    'button',
    { type: 'button', class: 'btn btn-danger-outline', hidden: !currentId || isRewrite },
    'Delete draft',
  );

  saveBtn.addEventListener('click', () =>
    busy(saveBtn, 'Saving…', async () => {
      try {
        const saved = await save();
        replace(status, notice('success', `Draft saved at ${formatDateTime(saved.savedAt)}.`));
        showFieldErrors(form, {});
      } catch (err) {
        if (left) return;
        if (isLocked(err)) return openSubmitted();
        if (err instanceof ApiClientError) showFieldErrors(form, err.fields);
        replace(status, errorBox(err));
      }
    }),
  );

  deleteBtn.addEventListener('click', async () => {
    if (!currentId) return;
    const ok = await confirmDialog({
      title: 'Delete this draft?',
      message: 'The draft and its image will be deleted. This cannot be undone.',
      confirmLabel: 'Delete draft',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('essays.deleteDraft', { id: currentId });
      dirty = false;
      dropCopy(key);
      toast('Draft deleted.');
      navigate('/essays');
    } catch (err) {
      replace(status, errorBox(err));
    }
  });

  const others = otherVersion(draft, (kept) => {
    show(kept);
    touched();
  });
  /** Nothing can be changed while it is sent: it would not be part of the submitted essay. */
  const lock = (on: boolean) => {
    submitting = on;
    body.readOnly = on;
    prompt.readOnly = on || isRewrite;
    others.hidden = on;
    if (startFromOriginal) startFromOriginal.disabled = on;
  };

  const form = h(
    'form',
    { class: 'card editor', novalidate: true },
    restoredNote,
    others,
    isRewrite && parent?.rewrite
      ? notice(
          'info',
          h('p', null, h('strong', null, 'Rewrite request:')),
          h('p', { class: 'guidance-text' }, parent.rewrite.note || 'Rewrite this essay.'),
          h(
            'p',
            null,
            `Due ${formatDateTime(parent.rewrite.dueAt)}. Late rewrites are still accepted and marked late.`,
          ),
        )
      : null,
    h(
      'div',
      { class: 'grid-3' },
      field({ label: 'Task type', control: taskSel, name: 'taskType' }),
      ...category.fields,
    ),
    bank,
    field({
      label: 'Task prompt',
      control: prompt,
      name: 'prompt',
      hint: 'Copy the question exactly as it was given.',
    }),
    imageField,
    field({
      label: 'Test date (optional)',
      control: testDate,
      name: 'testDate',
      hint: 'If you wrote this in a real or mock test.',
    }),
    timer.el,
    field({ label: 'Your essay', control: body, name: 'body' }),
    startFromOriginal,
    wordCountBox(() => taskSel.value as TaskType, body),
    autosaveNote,
    h('div', { class: 'actions' }, saveBtn, submitBtn, deleteBtn),
    status,
  );
  syncTaskType();
  if (draft.restored) {
    show(draft.texts);
    dirty = true;
  }
  for (const el of [taskSel, prompt, body, testDate]) {
    el.addEventListener('input', touched);
  }
  category.onChange(touched);
  // Text brought back from this browser goes to the server straight away.
  if (dirty && (currentId || isRewrite)) void autosave();
  // The image cannot be kept in the browser, only the text.
  const kept = () => draft.stored && !pendingImage;
  setUnsavedCheck(() => dirty && !kept(), {
    kept,
    save: async () => {
      if (dirty && canSave() && !submitting) await save();
    },
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errors: Record<string, string> = isRewrite ? {} : category.errors();
    if (!prompt.value.trim()) errors.prompt = 'Enter the task prompt';
    if (!body.value.trim()) errors.body = 'Write your essay';
    if (taskSel.value === 'task1_academic' && !pendingImage && !hasImage) {
      errors.image =
        'Attach the chart or diagram image. Task 1 Academic cannot be submitted without it.';
    }
    showFieldErrors(form, errors);
    if (Object.keys(errors).length) return;
    const ok = await confirmDialog({
      title: 'Submit this essay?',
      message: "You can't edit after submitting.",
      confirmLabel: 'Submit',
    });
    if (!ok) return;
    await busy(submitBtn, 'Submitting and saving to Drive…', async () => {
      lock(true);
      try {
        // Save first so a new essay has an ID (and the image is uploaded).
        const saved = await save();
        await withTimeout(
          api('essays.submit', { ...payload(), id: saved.id, image: undefined }),
          UPLOAD_TIMEOUT_MS,
          () => undefined,
        );
        dirty = false;
        dropCopy(key);
        toast('Essay submitted. Your teacher will score it soon.');
        if (!left) navigate(`/essays/${saved.id}`);
      } catch (err) {
        lock(false);
        if (left) return;
        if (isLocked(err)) return openSubmitted();
        if (err instanceof ApiClientError) showFieldErrors(form, err.fields);
        replace(status, errorBox(err));
      }
    });
  });
  return form;
}

/** Test mode set-up: the prompt (and chart image) is entered before the timer starts. */
function testSetup(config: AppConfig): HTMLElement {
  let image: PickedImage | null = null;
  const taskSel = selectEl(
    'taskType',
    Object.entries(TASK_TYPE_LABELS).map(([value, label]) => ({ value, label })),
    'task2',
  );
  const category = categoryFields(config.topics);
  const prompt = h('textarea', { name: 'prompt', rows: '4', maxlength: '4000' });
  const fileInput = h('input', { type: 'file', name: 'image', accept: IMAGE_ACCEPT });
  const status = h('div', { 'aria-live': 'polite' });
  const startBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Start test');
  const imageField = field({
    label: 'Chart or diagram image (PNG, JPG or AVIF, max 5 MB)',
    control: fileInput,
    name: 'image',
  });
  const limitNote = h('p', { class: 'hint' });
  const bank = promptBankPicker((picked) => {
    prompt.value = picked.prompt;
    category.setValues(categoryForBankPrompt(picked, config.topics));
    toast('Question added. Check the topic and essay type.');
    prompt.focus();
  });
  const sync = () => {
    bank.hidden = taskSel.value !== 'task2';
    imageField.hidden = taskSel.value !== 'task1_academic';
    category.setTaskType(taskSel.value);
    limitNote.textContent = `Time limit: ${TIME_LIMITS[taskSel.value as TaskType]} minutes. The timer starts when you press "Start test" and keeps running if you leave the page.`;
  };
  taskSel.addEventListener('change', sync);
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      image = await readImageFile(file);
      showFieldErrors(form, {});
    } catch (err) {
      fileInput.value = '';
      image = null;
      showFieldErrors(form, { image: errorMessage(err) });
    }
  });
  const form = h(
    'form',
    { class: 'card', novalidate: true },
    h(
      'div',
      { class: 'grid-3' },
      field({ label: 'Task type', control: taskSel, name: 'taskType' }),
      ...category.fields,
    ),
    bank,
    field({
      label: 'Task prompt',
      control: prompt,
      name: 'prompt',
      hint: 'Enter the question before you start. You cannot change it later.',
    }),
    imageField,
    limitNote,
    startBtn,
    status,
  );
  sync();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errors: Record<string, string> = category.errors();
    if (prompt.value.trim().length < 10) errors.prompt = 'Enter the full task prompt';
    if (taskSel.value === 'task1_academic' && !image)
      errors.image = 'Attach the chart or diagram image first';
    showFieldErrors(form, errors);
    if (Object.keys(errors).length) return;
    const ok = await confirmDialog({
      title: 'Start the timer?',
      message: `You will have ${TIME_LIMITS[taskSel.value as TaskType]} minutes. Pasting is blocked, and the essay is submitted automatically when time runs out.`,
      confirmLabel: 'Start test',
    });
    if (!ok) return;
    await busy(startBtn, 'Starting…', async () => {
      try {
        const essay = await api<EssayDetail>('essays.startTest', {
          taskType: taskSel.value,
          ...category.values(),
          prompt: prompt.value,
          image: image ?? undefined,
        });
        navigate(`/write/${essay.id}`, { replace: true });
      } catch (err) {
        if (err instanceof ApiClientError) showFieldErrors(form, err.fields);
        replace(status, errorBox(err));
      }
    });
  });
  return form;
}

/** The copy that earlier versions of this page kept: read once, then removed. */
function takeOldCopy(essay: EssayDetail): string | null {
  const key = `ielts.autosave.${essay.id}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    localStorage.removeItem(key);
    const copy = JSON.parse(raw) as { body: string; at: string };
    const newer = Date.parse(copy.at) > Date.parse(essay.savedAt);
    return newer && copy.body !== essay.body ? copy.body : null;
  } catch {
    return null;
  }
}

/** Paste attempts not yet sent, so a reload does not forget them. */
const pasteKey = (id: string) => `ielts.paste.${id}`;
function keptPastes(id: string): number {
  try {
    return Number(localStorage.getItem(pasteKey(id))) || 0;
  } catch {
    return 0;
  }
}
function keepPastes(id: string, n: number | null) {
  try {
    if (n === null) localStorage.removeItem(pasteKey(id));
    else localStorage.setItem(pasteKey(id), String(n));
  } catch {
    // Storage is full or blocked: the next save still sends the number.
  }
}

/** Timed editor for Test mode and Assigned test mode. */
export function timedEditor(essay: EssayDetail): HTMLElement {
  const skew = essay.serverNow ? Date.parse(essay.serverNow) - Date.now() : 0;
  const deadline = essay.deadlineAt ? Date.parse(essay.deadlineAt) : Date.now();
  const serverNow = () => Date.now() + skew;
  let pasteAttempts = Math.max(essay.pasteAttempts, keptPastes(essay.id));
  let left = false;
  let submitted = false;
  let submitting = false;
  let lastServerBody = essay.body;

  const body = h('textarea', {
    name: 'body',
    rows: '20',
    class: 'essay-input',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Your essay',
  });
  // The copy in this browser is newer when a save never reached the server.
  const key = essayKey(essay);
  const draft = openDraft(key, [essay.body]);
  body.value = draft.texts[0];
  const old = takeOldCopy(essay);
  if (old !== null && !draft.restored) {
    body.value = old;
    draft.write([old]);
  }
  body.addEventListener('input', () => draft.write([body.value]));

  const timer = h('div', { class: 'timer', role: 'timer', 'aria-live': 'off' });
  const announce = h('p', { class: 'sr-only', 'aria-live': 'assertive' });
  const saveStatus = h('p', { class: 'save-status', 'aria-live': 'polite' });
  const pasteNote = h('p', { class: 'paste-note', 'aria-live': 'assertive' });
  const status = h('div', { 'aria-live': 'polite' });

  const blockPaste = (e: Event) => {
    e.preventDefault();
    pasteAttempts++;
    pasteNote.textContent = 'Pasting is not allowed in Test mode. Please type your answer.';
    keepPastes(essay.id, pasteAttempts);
  };
  body.addEventListener('paste', blockPaste);
  body.addEventListener('drop', blockPaste);
  body.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') blockPaste(e);
  });

  /** Submitted already, for example when the time ran out: that page shows any unsent text. */
  const openSubmitted = () => {
    submitted = true;
    keepPastes(essay.id, null);
    if (!left) navigate(`/essays/${essay.id}`);
  };
  const others = otherVersion(draft, (texts) => {
    body.value = texts[0];
    body.dispatchEvent(new Event('input'));
  });
  /** Nothing can be typed or swapped while it is sent: it would not be submitted. */
  const lock = (on: boolean) => {
    body.readOnly = on;
    others.hidden = on;
  };

  const saveServer = async () => {
    if (submitted || submitting) return;
    const taken = (saved: EssayDetail) => {
      lastServerBody = saved.body;
      draft.saved([saved.body]);
    };
    draft.sending([body.value]);
    try {
      const saved = await withTimeout(
        api<EssayDetail>('essays.saveDraft', { id: essay.id, body: body.value, pasteAttempts }),
        SAVE_TIMEOUT_MS,
        taken,
      );
      taken(saved);
      saveStatus.textContent = `Saved to the server at ${new Date().toLocaleTimeString()}.`;
    } catch (err) {
      if (isLocked(err)) return submitting ? undefined : openSubmitted();
      saveStatus.textContent = draft.stored
        ? 'Could not reach the server. Your text is saved in this browser.'
        : 'Could not reach the server. Keep this page open.';
    }
  };

  const doSubmit = async (auto: boolean) => {
    if (submitted || submitting) return;
    submitting = true;
    lock(true);
    draft.sending([body.value]);
    replace(
      status,
      notice(
        'info',
        auto ? 'Time is up. Submitting your essay…' : 'Submitting and saving to Drive…',
      ),
    );
    try {
      await withTimeout(
        api('essays.submit', {
          id: essay.id,
          body: body.value,
          pasteAttempts,
          autoSubmitted: auto,
        }),
        UPLOAD_TIMEOUT_MS,
        () => undefined,
      );
      dropCopy(key);
      toast(auto ? 'Time is up — your essay was submitted.' : 'Essay submitted.');
      openSubmitted();
    } catch (err) {
      submitting = false;
      if (isLocked(err)) return openSubmitted();
      lock(deadline - serverNow() <= 0);
      replace(
        status,
        errorBox(err),
        auto
          ? notice(
              'warning',
              'We will keep trying every 15 seconds. Your text is safe in this browser.',
            )
          : null,
      );
    }
  };

  const announced = new Set<number>();
  const tick = () => {
    const left = deadline - serverNow();
    timer.textContent = `Time left ${clock(left)}`;
    timer.classList.toggle('low', left < 5 * 60000);
    for (const m of [10, 5, 1]) {
      if (left <= m * 60000 && left > (m - 1) * 60000 && !announced.has(m)) {
        announced.add(m);
        announce.textContent = `${m} minute${m === 1 ? '' : 's'} left.`;
      }
    }
    if (left <= 0) {
      timer.textContent = 'Time is up';
      if (!submitting && !submitted) void doSubmit(true);
    }
  };

  const tickTimer = window.setInterval(tick, 1000);
  const serverTimer = window.setInterval(() => void saveServer(), SERVER_SAVE_MS);
  const retryTimer = window.setInterval(() => {
    if (!submitted && !submitting && deadline - serverNow() <= 0) void doSubmit(true);
  }, 15_000);
  const onVisible = () => {
    if (document.visibilityState === 'visible') tick();
  };
  document.addEventListener('visibilitychange', onVisible);
  onLeave(() => {
    left = true;
    window.clearInterval(tickTimer);
    window.clearInterval(serverTimer);
    window.clearInterval(retryTimer);
    document.removeEventListener('visibilitychange', onVisible);
    if (!submitted && getToken()) void saveServer();
  });
  setUnsavedCheck(() => !submitted && body.value !== lastServerBody, {
    kept: () => draft.stored,
    save: saveServer,
  });

  const submitBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Submit');
  submitBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Submit this essay?',
      message: "You can't edit after submitting.",
      confirmLabel: 'Submit',
    });
    if (ok) await busy(submitBtn, 'Submitting…', () => doSubmit(false));
  });

  tick();
  // Text brought back from this browser goes to the server straight away.
  if (body.value !== essay.body) void saveServer();
  return page(
    essay.assignmentTitle ?? `${taskLabel(essay.taskType)} test`,
    h(
      'div',
      { class: 'test-bar' },
      timer,
      h(
        'span',
        null,
        `${modeLabel(essay.mode)} · ${taskLabel(essay.taskType)} · ${essay.timeLimitMinutes} minutes`,
      ),
    ),
    announce,
    h(
      'div',
      { class: 'card prompt-box' },
      h('h2', null, 'Task'),
      h('p', { class: 'prompt-text' }, essay.prompt),
      essay.hasImage
        ? remoteImage('essays.image', { essayId: essay.id }, 'Chart or diagram for this task')
        : null,
      guidanceBox(essay.guidance),
    ),
    h(
      'div',
      { class: 'card editor' },
      others,
      h('label', { for: 'timed-body', class: 'sr-only' }, 'Your essay'),
      Object.assign(body, { id: 'timed-body' }),
      wordCountBox(() => essay.taskType, body),
      pasteNote,
      saveStatus,
      h('div', { class: 'actions' }, submitBtn),
      status,
    ),
    h(
      'p',
      { class: 'hint' },
      'Your work is saved in this browser as you type and on the server every 2 minutes. The timer keeps running if you leave this page.',
    ),
  );
}
