// The two notices about text kept in this browser (see draftCopy.ts).
import type { Draft } from '../draftCopy';
import { h, replace } from '../dom';
import { notice } from './components';

const button = (label: string, onclick: (e: Event) => void) =>
  h('button', { type: 'button', class: 'btn btn-small', onclick }, label);
const REMOVE = 'Remove this version';
const confirmRemove = () => window.confirm('Remove this version for good?');

/** "This device has another version of your essay", with a button that swaps the two. */
export function otherVersion(draft: Draft, show: (texts: string[]) => void): HTMLElement {
  const el = h('div');
  const draw = () => {
    if (!draft.other) return replace(el);
    replace(
      el,
      notice(
        'info',
        h('p', null, 'This device has another version of your essay that was not saved online:'),
        h('p', { class: 'kept-text' }, draft.other[0]),
        h(
          'div',
          { class: 'actions' },
          button('Swap with the text below', () => {
            show(draft.swap());
            draw();
          }),
          button(REMOVE, () => {
            if (!confirmRemove()) return;
            draft.dropOther();
            draw();
          }),
        ),
      ),
    );
  };
  draw();
  return el;
}

/** After submitting: text the server never got, for the student to copy. */
export function unsentBox(body: string, remove: () => void): HTMLElement {
  const text = h('p', { class: 'kept-text' }, body);
  const el = notice(
    'error',
    h(
      'p',
      null,
      'Your last changes did not arrive before the essay was submitted. Here is the text kept on this device. Copy it and send it to your teacher.',
    ),
    text,
    h(
      'div',
      { class: 'actions' },
      button('Copy text', (e) => {
        const btn = e.currentTarget as HTMLButtonElement;
        const byHand = () => window.getSelection()?.selectAllChildren(text);
        if (!navigator.clipboard) return byHand();
        navigator.clipboard
          .writeText(body)
          .then(() => (btn.textContent = 'Copied'))
          .catch(byHand);
      }),
      button(REMOVE, () => {
        if (!confirmRemove()) return;
        remove();
        el.remove();
      }),
    ),
  );
  return el;
}
