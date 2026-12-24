// The copy of an unsent text kept in this browser, so a lost connection, a slow server, a reload
// or a move to another page never costs the student what they typed.
//
// Which text is newer, the one kept here or the one on the server? Word counts and clocks both
// get it wrong (a student may shorten a text; a computer's clock may be wrong). Instead the copy
// remembers a mark of every text this device loaded from the server or sent to it: if the server
// holds one of those, the copy here is the newer one. Otherwise another device wrote it: the
// server's text is used and the one kept here is offered.

const PREFIX = 'ih-draft-';
const MAX_KNOWN = 30;
const MAX_AGE_MS = 60 * 86_400_000;

interface Kept {
  texts: string[];
  /** Marks of the texts loaded from, or sent to, the server by this device. */
  known: string[];
  /** The server has confirmed `texts`. */
  saved: boolean;
  /** A different version, offered to the student until they remove it. */
  other: string[] | null;
  /** Only for deleting very old copies. */
  at: number;
}

const clean = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
const joined = (texts: string[]) => texts.map(clean).join('\u0001');
const same = (a: string[], b: string[]) => joined(a) === joined(b);
const isBlank = (texts: string[]) => texts.every((text) => !clean(text));
/** `a` holds all of `b` (the student only carried on writing). */
const holds = (a: string[], b: string[]) =>
  b.every((text, i) => clean(a[i] ?? '').includes(clean(text)));

/** A short mark (two 32-bit hashes and the length) that stands for a text. */
export function markOf(texts: string[]): string {
  const text = joined(texts);
  let a = 5381;
  let b = 52711;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = (Math.imul(a, 33) ^ c) >>> 0;
    b = (Math.imul(b, 31) + c) >>> 0;
  }
  return `${text.length}.${a.toString(36)}.${b.toString(36)}`;
}

function read(key: string): Kept | null {
  try {
    const v = JSON.parse(localStorage.getItem(PREFIX + key) ?? 'null') as Kept | null;
    return v && Array.isArray(v.texts) && Array.isArray(v.known) ? v : null;
  } catch {
    return null;
  }
}

function prune() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PREFIX)) continue;
      const kept = read(key.slice(PREFIX.length));
      if (!kept || !(Date.now() - kept.at < MAX_AGE_MS)) localStorage.removeItem(key);
    }
  } catch {
    // Storage is blocked: nothing to delete.
  }
}

export function dropCopy(key: string) {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    // ignore
  }
}

export interface Draft {
  /** What the editor should show. */
  texts: string[];
  /** `texts` comes from this device and still has to be saved to the server. */
  restored: boolean;
  /** False when the browser refused to keep the copy (storage blocked or full). */
  readonly stored: boolean;
  /** Another version of the text, kept on this device. */
  readonly other: string[] | null;
  /** Call on every change. */
  write(texts: string[]): void;
  /** Call just before sending, so the text is recognised even if the answer is lost. */
  sending(texts: string[]): void;
  /** Call with the text the server says it holds. */
  saved(texts: string[]): void;
  /** Swaps the shown text with the other version and returns the one to show. */
  swap(): string[];
  dropOther(): void;
}

/** Compares the copy kept here with the server's text and starts keeping it. */
export function openDraft(key: string, server: string[]): Draft {
  prune();
  const kept = read(key);
  const state: Kept = {
    texts: server,
    known: kept?.known ?? [],
    saved: true,
    other: kept?.other ?? null,
    at: Date.now(),
  };
  let restored = false;
  let stored = true;
  const know = (texts: string[]) => {
    const mark = markOf(texts);
    state.known = [...state.known.filter((k) => k !== mark), mark].slice(-MAX_KNOWN);
  };
  const store = () => {
    state.at = Date.now();
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(state));
      stored = true;
    } catch {
      stored = false;
    }
  };
  if (kept && !same(kept.texts, server)) {
    if (kept.known.includes(markOf(server))) {
      state.texts = kept.texts;
      state.saved = false;
      restored = true;
    } else if (!isBlank(kept.texts) && !holds(server, kept.texts)) {
      state.other = kept.texts;
    }
  }
  know(server);
  if (kept) store();
  return {
    texts: state.texts,
    restored,
    get stored() {
      return stored;
    },
    get other() {
      return state.other;
    },
    write(texts) {
      state.texts = texts;
      state.saved = false;
      store();
    },
    sending(texts) {
      know(texts);
      store();
    },
    saved(texts) {
      know(texts);
      state.saved = same(texts, state.texts);
      store();
    },
    swap() {
      const shown = state.other ?? state.texts;
      state.other = isBlank(state.texts) ? null : state.texts;
      this.write(shown);
      return shown;
    },
    dropOther() {
      state.other = null;
      store();
    },
  };
}

/**
 * After the text was submitted: what this device holds that never reached the server, or null.
 * A copy that is no longer needed is deleted.
 */
export function unsentText(key: string, submitted: string[]): string[] | null {
  const kept = read(key);
  if (!kept) return null;
  if (!kept.saved && !isBlank(kept.texts) && !holds(submitted, kept.texts)) return kept.texts;
  dropCopy(key);
  return null;
}

/**
 * Gives up waiting after `ms`, so that one request that hangs cannot stop every later one.
 * If its answer still comes, `onLate` gets it.
 */
export function withTimeout<T>(
  request: Promise<T>,
  ms: number,
  onLate: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error('No answer from the server'));
    }, ms);
    request.then(
      (value) => {
        clearTimeout(timer);
        if (late) onLate(value);
        else resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (!late) reject(err as Error);
      },
    );
  });
}
