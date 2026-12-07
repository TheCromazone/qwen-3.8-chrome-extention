/**
 * What the agent can perceive: text inside web components, the part of a long
 * page that is on screen, the controls nearest the viewport, and whether a
 * scroll actually moved anything. jsdom has no layout, so the tests that need
 * one give elements a position through a data-top attribute.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extractReadableText, readableTextNear } from '../src/content/extract.ts';
import { indexInteractiveElements } from '../src/content/elements.ts';
import { findText, scrollPage, valueFor } from '../src/content/actions.ts';
import { handleCommand, type Focused } from '../src/content/page-agent.ts';
import { withDom, type DomHandle } from './helpers/dom.ts';
import { present } from './helpers/present.ts';

let handle: DomHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

/** Gives every node the position of its nearest [data-top] ancestor, less the scroll offset. */
function fakeLayout(h: DomHandle, offset: () => number): void {
  const topOf = (node: Node): number => {
    const el = node.nodeType === 3 ? node.parentElement : (node as Element);
    return Number(el?.closest('[data-top]')?.getAttribute('data-top') ?? 0) - offset();
  };
  const rect = (top: number) => ({ top, bottom: top + 20, left: 0, right: 200, width: 200, height: 20, x: 0, y: top, toJSON() {} });
  const win = h.dom.window as unknown as { Range: { prototype: Record<string, unknown> }; Element: { prototype: Record<string, unknown> } };
  win.Range.prototype.getBoundingClientRect = function (this: Range) {
    return rect(topOf(this.startContainer));
  };
  win.Element.prototype.getBoundingClientRect = function (this: Element) {
    return rect(topOf(this));
  };
}

function withShadow(h: DomHandle, selector: string, html: string): ShadowRoot {
  const host = present(h.document.querySelector(selector), selector);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = html;
  return root;
}

describe('web components', () => {
  const PAGE = `<html><head><title>Feed</title></head><body><main>
    <p>Before the card, with enough words to be a paragraph of its own.</p>
    <x-card><span slot="title">Slotted title</span><span>unslotted light text</span></x-card>
    <p>After the card.</p>
    <x-btn>Save draft</x-btn>
  </main></body></html>`;

  test('text inside a shadow root and in its slots is extracted in rendered order', () => {
    handle = withDom(PAGE);
    withShadow(handle, 'x-card', '<h2><slot name="title"></slot></h2><p>Shadow body text</p><button>Shadow button</button>');
    const text = extractReadableText(handle.document);
    assert.match(text, /## Slotted title/);
    assert.match(text, /Shadow body text/);
    assert.ok(text.indexOf('Shadow body text') < text.indexOf('After the card'), 'shadow content sits where the card is');
    assert.doesNotMatch(text, /unslotted light text/, 'light children with no slot are not rendered');
  });

  test('controls inside shadow roots are indexed, named from their slots, and clickable', async () => {
    handle = withDom(PAGE);
    const card = withShadow(handle, 'x-card', '<button>Shadow button</button>');
    withShadow(handle, 'x-btn', '<button><slot></slot></button>');
    let clicked = 0;
    present(card.querySelector('button'), 'shadow button').addEventListener('click', () => clicked++);

    const elements = indexInteractiveElements(handle.document);
    const names = elements.map((el) => el.name);
    assert.ok(names.includes('Shadow button'), `got ${JSON.stringify(names)}`);
    assert.ok(names.includes('Save draft'), 'a slotted label names the button it is rendered in');

    const ref = present(elements.find((el) => el.name === 'Shadow button'), 'shadow button entry').ref;
    await handleCommand({ command: 'act', action: { kind: 'click', ref } });
    assert.equal(clicked, 1);
  });

  test('find_text reaches into shadow roots and scrolls to the match', () => {
    handle = withDom(PAGE);
    const root = withShadow(handle, 'x-card', '<p>Shadow body text</p>');
    const scrolled: Element[] = [];
    (handle.dom.window.Element.prototype as { scrollIntoView: () => void }).scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    const result = findText('shadow body');
    assert.equal(result.ok, true);
    assert.match(result.detail, /Shadow body text/);
    assert.equal(scrolled[0], root.querySelector('p'), 'the match is brought into view');
  });
});

describe('frames', () => {
  const PAGE = `<html><head><title>Course</title></head><body><main>
    <p>Course header text above the frame, long enough to count as a paragraph.</p>
    <iframe id="same"></iframe>
    <p>Footer text below the frame.</p>
  </main></body></html>`;

  function fill(h: DomHandle): void {
    const frame = present(h.document.querySelector<HTMLIFrameElement>('#same'), 'frame');
    present(frame.contentDocument, 'frame document').body.innerHTML =
      '<h2>Week 3</h2><p>The assignment is due on Friday at noon.</p><script>var noise = 1</script>';
    // The frame has its own window, which jsdom leaves without scrollIntoView as it does the top one.
    const win = frame.contentWindow as unknown as { Element: { prototype: { scrollIntoView: () => void } } };
    win.Element.prototype.scrollIntoView = function scrollIntoView() {};
  }

  test('a same-origin frame is read where it sits in the page', () => {
    handle = withDom(PAGE);
    fill(handle);
    const text = extractReadableText(handle.document);
    assert.match(text, /## Week 3/);
    assert.match(text, /due on Friday at noon/);
    assert.ok(text.indexOf('due on Friday') < text.indexOf('Footer text'), 'in page order');
    assert.doesNotMatch(text, /noise/);
  });

  test('find_text finds text inside it', () => {
    handle = withDom(PAGE);
    fill(handle);
    const result = findText('due on friday');
    assert.equal(result.ok, true);
    assert.match(result.detail, /assignment is due/);
  });

  test('a frame whose document cannot be reached stays out', () => {
    handle = withDom(PAGE);
    const frame = present(handle.document.querySelector<HTMLIFrameElement>('#same'), 'frame');
    Object.defineProperty(frame, 'contentDocument', { value: null }); // what a cross-origin frame reports
    const text = extractReadableText(handle.document);
    assert.match(text, /Course header text/);
    assert.match(text, /Footer text below the frame/);
  });
});

describe('readableTextNear', () => {
  const paragraphs = Array.from(
    { length: 60 },
    (_, i) => `<p data-top="${i * 50}">Paragraph ${i} says something long enough to take up room on the page.</p>`,
  ).join('\n');
  const LONG = `<html><head><title>Long</title></head><body><main>${paragraphs}</main></body></html>`;

  test('shows the top of the page, and says how much follows, before any scrolling', () => {
    handle = withDom(LONG);
    fakeLayout(handle, () => 0);
    const { text, truncated } = readableTextNear(handle.document, 1500);
    assert.equal(truncated, true);
    assert.match(text, /^Paragraph 0 /);
    assert.match(text, /characters below; scroll down/);
    assert.doesNotMatch(text, /characters above/);
    assert.ok(text.length < 1700);
  });

  test('follows the scroll position, so scrolling shows new text', () => {
    handle = withDom(LONG);
    let offset = 0;
    fakeLayout(handle, () => offset);
    offset = 1500; // paragraph 30 is at the top of the viewport
    const { text } = readableTextNear(handle.document, 1500);
    assert.match(text, /Paragraph 30 /);
    assert.match(text, /characters above; scroll up/);
    assert.doesNotMatch(text, /Paragraph 5 /, 'text far above the viewport is left out');
  });

  test('without layout it keeps the head and tail, as for a whole-page question', () => {
    handle = withDom(LONG);
    const { text, truncated } = readableTextNear(handle.document, 1500);
    assert.equal(truncated, true);
    assert.match(text, /Paragraph 0 /);
    assert.match(text, /Paragraph 59 /);
    assert.match(text, /characters of page text omitted/);
  });

  test('returns the whole page when it fits', () => {
    handle = withDom(LONG);
    fakeLayout(handle, () => 0);
    const { text, truncated } = readableTextNear(handle.document, 100000);
    assert.equal(truncated, false);
    assert.match(text, /Paragraph 59 /);
  });
});

describe('element priority', () => {
  const buttons = Array.from({ length: 30 }, (_, i) => `<button data-top="${i * 100}">Button ${i}</button>`).join('');
  const PAGE = `<html><body><main><p>${'Some text. '.repeat(30)}</p>${buttons}</main></body></html>`;

  test('lists the controls nearest the viewport, in page order, when there are too many', () => {
    handle = withDom(PAGE);
    fakeLayout(handle, () => 1000);
    const stats = { truncated: false };
    const elements = indexInteractiveElements(handle.document, 8, stats);
    assert.deepEqual(
      elements.map((el) => el.name),
      ['Button 10', 'Button 11', 'Button 12', 'Button 13', 'Button 14', 'Button 15', 'Button 16', 'Button 17'],
    );
    assert.deepEqual(elements.map((el) => el.ref), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(elements.every((el) => el.inViewport));
    assert.equal(stats.truncated, true);
  });

  test('says nothing was left out when everything fits', () => {
    handle = withDom(PAGE);
    const stats = { truncated: false };
    assert.equal(indexInteractiveElements(handle.document, 150, stats).length, 30);
    assert.equal(stats.truncated, false);
  });

  test('an observation says when elements were left out', async () => {
    handle = withDom(PAGE.replace('<main>', '<main>' + '<a href="/x">link</a>'.repeat(200)));
    const observation = (await handleCommand({ command: 'observe' })) as { notice?: string; elements: unknown[] };
    assert.equal(observation.elements.length, 150);
    assert.match(present(observation.notice, 'notice'), /nearest the visible part of the page/);
  });
});

describe('scrolling', () => {
  function laidOut(h: DomHandle, pageHeight: number): { y: number } {
    const state = { y: 0 };
    const win = h.dom.window as unknown as Record<string, unknown>;
    const max = Math.max(0, pageHeight - 768);
    Object.defineProperty(h.document.documentElement, 'scrollHeight', { value: pageHeight, configurable: true });
    h.document.documentElement.getBoundingClientRect = () => ({ top: 0, bottom: pageHeight, height: pageHeight }) as DOMRect;
    Object.defineProperty(win, 'scrollY', { get: () => state.y, configurable: true });
    win.scrollBy = ({ top = 0 }: { top?: number }) => {
      state.y = Math.min(max, Math.max(0, state.y + top));
    };
    win.scrollTo = ({ top = 0 }: { top?: number }) => {
      state.y = Math.min(max, Math.max(0, top));
    };
    return state;
  }

  test('says when the page is already at the bottom instead of pretending to scroll', () => {
    handle = withDom('<html><body><main><p>Tall page</p></main></body></html>');
    const state = laidOut(handle, 2000);
    assert.equal(scrollPage('down').ok, true);
    assert.equal(scrollPage('down').ok, true);
    assert.equal(state.y, 2000 - 768);
    const stuck = scrollPage('down');
    assert.equal(stuck.ok, false);
    assert.match(stuck.detail, /Already at the bottom of the page/);
  });

  test('says when there is nothing to scroll at all', () => {
    handle = withDom('<html><body><main><p>Short page</p></main></body></html>');
    laidOut(handle, 500);
    const result = scrollPage('down');
    assert.equal(result.ok, false);
    assert.match(result.detail, /already on screen/);
  });
});

describe('picker fields and rich editors', () => {
  test('normalises what a model writes into what a picker accepts', () => {
    assert.equal(valueFor('date', '2027-01-08'), '2027-01-08');
    assert.equal(valueFor('date', '01/08/2027'), '2027-01-08');
    assert.equal(valueFor('date', 'January 8, 2027'), '2027-01-08');
    assert.equal(valueFor('time', '2:30 PM'), '14:30');
    assert.equal(valueFor('time', '12:15 am'), '00:15');
    assert.equal(valueFor('time', '9:05'), '09:05');
    assert.equal(valueFor('month', 'January 2027'), '2027-01');
    assert.equal(valueFor('datetime-local', '2027-01-08 10:00'), '2027-01-08T10:00');
    assert.equal(valueFor('text', ' as typed '), 'as typed');
  });

  const FORM = `<html><body><main>
    <label for="d">Depart</label><input id="d" type="date" />
    <div id="ed" contenteditable="true" aria-label="Reply">old draft</div>
  </main></body></html>`;

  test('a date field is given its value, and says so when it will not take one', async () => {
    handle = withDom(FORM);
    const [date, editor] = indexInteractiveElements(handle.document);
    const typed = (await handleCommand({ command: 'act', action: { kind: 'type', ref: date!.ref, text: 'January 8, 2027' } })) as { ok: boolean; detail: string };
    assert.equal(typed.ok, true);
    assert.equal(present(handle.document.querySelector<HTMLInputElement>('#d'), 'date').value, '2027-01-08');

    const rejected = (await handleCommand({ command: 'act', action: { kind: 'type', ref: date!.ref, text: 'next Tuesday' } })) as { ok: boolean; detail: string };
    assert.equal(rejected.ok, false);
    assert.match(rejected.detail, /YYYY-MM-DD/);

    const replaced = (await handleCommand({ command: 'act', action: { kind: 'type', ref: editor!.ref, text: 'See you at six' } })) as { ok: boolean };
    assert.equal(replaced.ok, true);
    assert.equal(present(handle.document.querySelector('#ed'), 'editor').textContent, 'See you at six');
  });
});

describe('focused element', () => {
  const PAGE = `<html><body><main>
    <label for="m">Message</label><input id="m" type="text" />
    <button>Send</button>
    <div contenteditable="true" aria-label="Reply"><p>draft</p></div>
  </main></body></html>`;

  test('reports what a key press would land on', async () => {
    handle = withDom(PAGE);
    const doc = handle.document;
    const ask = async () => (await handleCommand({ command: 'focused' })) as Focused;

    assert.equal((await ask()).kind, 'none');
    present(doc.querySelector<HTMLInputElement>('#m'), 'field').focus();
    assert.deepEqual(await ask(), { kind: 'editable', name: 'Message', role: 'textbox' });
    present(doc.querySelector<HTMLButtonElement>('button'), 'button').focus();
    assert.deepEqual(await ask(), { kind: 'control', name: 'Send', role: 'button' });
  });
});
