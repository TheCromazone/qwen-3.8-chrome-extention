/**
 * The actions the agent can take on a page. Everything is expressed against a
 * `ref` from the element index, and every action dispatches the same event
 * sequence a real user would produce so framework-bound inputs update.
 */
import { isDisabled, isSensitiveField, resolveRef } from './elements.ts';
import { NON_TEXT_TAGS, renderedChildren, renderedParent } from './extract.ts';

export interface ActionResult {
  ok: boolean;
  detail: string;
}

function fail(detail: string): ActionResult {
  return { ok: false, detail };
}

function missing(ref: number): ActionResult {
  return fail(
    `No element with ref ${ref} on the current page. The page may have changed — observe it again before acting.`,
  );
}

/** A click on a disabled control does nothing; saying "clicked" would send the model on as if it had. */
export const DISABLED = (ref: number): string =>
  `[${ref}] is disabled, so it was not clicked. The page will not take it yet: something before it is probably unanswered or not filled in.`;

/**
 * Whether a click at the element's centre would reach it. A banner, a sticky
 * bar or a dialog on top takes the click instead, and so does empty space when
 * the element's box is not where its ink is; either way nothing happens and
 * nothing says why. Without layout there is nothing to hit-test: reachable.
 */
export function reachable(el: Element, x: number, y: number): boolean {
  let hit = el.ownerDocument.elementFromPoint?.(x, y) ?? null;
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint?.(x, y) ?? null;
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return true;
  for (let node: Element | null = hit; node; node = renderedParent(node)) if (node === el) return true;
  return false;
}

export function scrollIntoView(el: Element): void {
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
}

export function clickRef(ref: number): ActionResult {
  const el = resolveRef(ref);
  if (!el) return missing(ref);
  if (isDisabled(el)) return fail(DISABLED(ref));

  scrollIntoView(el);
  const target = el as HTMLElement;
  target.focus?.({ preventScroll: true });

  const rect = el.getBoundingClientRect();
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: el.ownerDocument.defaultView,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: 0,
  };

  target.dispatchEvent(new PointerEvent('pointerdown', { ...init, isPrimary: true }));
  target.dispatchEvent(new MouseEvent('mousedown', init));
  target.dispatchEvent(new PointerEvent('pointerup', { ...init, isPrimary: true }));
  target.dispatchEvent(new MouseEvent('mouseup', init));
  // click() rather than a synthetic MouseEvent so anchors and submit buttons
  // still perform their default navigation.
  target.click();

  return { ok: true, detail: `Clicked [${ref}].` };
}

export function typeIntoRef(ref: number, text: string, submit: boolean): ActionResult {
  const el = resolveRef(ref);
  if (!el) return missing(ref);

  // Checked here against the live node as well as in the agent, so it holds
  // even if the element index the model saw was stale or wrong.
  if (isSensitiveField(el)) {
    return fail(
      `Refused: [${ref}] is a password or payment field. The agent never fills these; the user has to do that themselves.`,
    );
  }

  scrollIntoView(el);
  const target = el as HTMLElement;
  target.focus?.({ preventScroll: true });

  // True when the browser fired its own input event, so a synthetic one would repeat it.
  let native = false;
  let typed = text;
  if (takesValue(el)) {
    const input = el as HTMLInputElement;
    typed = valueFor(input.type, text);
    setNativeValue(input, typed);
    // A picker that rejects a value is left empty rather than erroring.
    if (typed && !input.value) {
      return fail(`"${text}" is not a value [${ref}] accepts.${input.type === 'date' ? ' Give the date as YYYY-MM-DD.' : ''}`);
    }
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNativeValue(el, text);
  } else if (target.isContentEditable || /^(true|plaintext-only|)$/i.test(el.getAttribute('contenteditable') ?? '-')) {
    // Select what is there and insert through the editing command: it fires a
    // real input event and keeps undo, where writing textContent goes unseen
    // by a rich editor's own model.
    const doc = el.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(el);
    doc.getSelection()?.removeAllRanges();
    doc.getSelection()?.addRange(range);
    native = Boolean(doc.execCommand?.('insertText', false, text));
    if (!native) el.textContent = text;
  } else {
    return fail(`Element ${ref} is a ${el.tagName.toLowerCase()}, which does not accept typed text.`);
  }

  if (!native) el.dispatchEvent(new InputEvent('input', { bubbles: true, data: typed, inputType: 'insertText' }));
  el.dispatchEvent(new Event('change', { bubbles: true }));

  if (submit) {
    const enter: KeyboardEventInit = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13 } as KeyboardEventInit;
    el.dispatchEvent(new KeyboardEvent('keydown', enter));
    el.dispatchEvent(new KeyboardEvent('keyup', enter));
    // Plain Enter does not submit every form, so ask the form directly too.
    const form = (el as HTMLInputElement).form;
    if (form) form.requestSubmit?.();
  }

  return { ok: true, detail: `Typed ${JSON.stringify(typed.slice(0, 80))} into [${ref}]${submit ? ' and submitted' : ''}.` };
}

/** Input types the browser draws as pickers: typing does not reach them, so they are given their value. */
const VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);

export function takesValue(el: Element): boolean {
  return el.tagName === 'INPUT' && VALUE_TYPES.has((el.getAttribute('type') ?? '').toLowerCase());
}

/**
 * What a picker accepts, from what a model is likely to write: a date field
 * takes 2027-01-08, not 01/08/2027 or "January 8, 2027"; a time field takes
 * 14:30, not 2:30 PM. Anything else passes through for the field to judge.
 */
export function valueFor(type: string, text: string): string {
  const t = text.trim();
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(?:([ap])\.?m\.?)?$/i.exec(t);
  const hhmm = (h: number, m: string, half?: string) =>
    `${pad(half ? (h % 12) + (half.toLowerCase() === 'p' ? 12 : 0) : h)}:${m}`;
  // A bare ISO date parses as UTC midnight, which is the day before west of Greenwich; everything else parses local.
  const date = /^\d{4}-\d{2}-\d{2}/.test(t) ? null : new Date(t);
  const valid = date && !Number.isNaN(date.getTime());
  const day = valid ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` : null;

  switch (type) {
    case 'time':
      return clock ? hhmm(Number(clock[1]), clock[2]!, clock[3]) : t;
    case 'date':
      return day ?? t;
    case 'month':
      return /^\d{4}-\d{2}$/.test(t) ? t : (day?.slice(0, 7) ?? t);
    case 'datetime-local':
      return valid ? `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}` : t.replace(' ', 'T');
    default:
      return t;
  }
}

/**
 * React and other frameworks track the native value setter, so assigning
 * `el.value` directly leaves their state stale. Go through the prototype setter.
 */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

export function selectOption(ref: number, value: string): ActionResult {
  const el = resolveRef(ref);
  if (!el) return missing(ref);
  if (!(el instanceof HTMLSelectElement)) return fail(`Element ${ref} is not a dropdown.`);

  const match =
    Array.from(el.options).find((o) => o.value === value) ??
    Array.from(el.options).find((o) => o.textContent?.trim().toLowerCase() === value.trim().toLowerCase()) ??
    Array.from(el.options).find((o) => o.textContent?.toLowerCase().includes(value.trim().toLowerCase()));

  if (!match) {
    const available = Array.from(el.options).map((o) => o.textContent?.trim()).filter(Boolean).slice(0, 20);
    return fail(`No option matching "${value}". Available: ${available.join(', ')}`);
  }

  el.value = match.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, detail: `Selected "${match.textContent?.trim()}" in [${ref}].` };
}

function windowScrolls(): boolean {
  return (document.scrollingElement ?? document.documentElement).scrollHeight > window.innerHeight + 1;
}

/**
 * The scrolling pane under the middle of the viewport, for pages whose window
 * never scrolls: app shells like Gmail and Slack scroll an inner element, and
 * window.scrollBy does nothing there. This is what a mouse wheel would move.
 */
function paneAtCenter(): Element | null {
  const x = window.innerWidth / 2;
  const y = window.innerHeight / 2;
  let el = document.elementFromPoint?.(x, y) ?? null;
  while (el?.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint?.(x, y) ?? null;
    if (!inner || inner === el) break;
    el = inner;
  }
  for (let node = el; node && node !== document.body && node !== document.documentElement; node = renderedParent(node)) {
    const overflow = getComputedStyle(node).overflowY;
    if (/auto|scroll|overlay/.test(overflow) && node.scrollHeight > node.clientHeight + 1) return node;
  }
  return null;
}

export function scrollPage(direction: 'up' | 'down' | 'top' | 'bottom', amount?: number): ActionResult {
  const pane = windowScrolls() ? null : paneAtCenter();
  const target: Window | Element = pane ?? window;
  const height = pane ? pane.clientHeight : window.innerHeight;
  const full = pane ? pane.scrollHeight : (document.scrollingElement ?? document.documentElement).scrollHeight;
  const position = () => (pane ? pane.scrollTop : window.scrollY);
  const before = position();
  const step = amount ?? Math.round(height * 0.85);
  const instant = 'instant' as ScrollBehavior;
  switch (direction) {
    case 'down':
      target.scrollBy({ top: step, behavior: instant });
      break;
    case 'up':
      target.scrollBy({ top: -step, behavior: instant });
      break;
    case 'top':
      target.scrollTo({ top: 0, behavior: instant });
      break;
    case 'bottom':
      target.scrollTo({ top: full, behavior: instant });
      break;
  }
  // Say so when nothing moved, rather than letting the model scroll on three
  // more times to learn it. A parsed document has no layout and cannot tell.
  if (position() === before && document.documentElement.getBoundingClientRect().height > 0) {
    if (full <= height + 1) return fail('The whole page is already on screen; there is nothing to scroll.');
    const edge = direction === 'up' || direction === 'top' ? 'top' : 'bottom';
    return fail(`Already at the ${edge} of the ${pane ? 'scrolling pane' : 'page'}; scrolling ${direction} changes nothing.`);
  }
  return { ok: true, detail: `Scrolled ${direction}${pane ? " in the page's scrolling pane" : ''}.` };
}

export function pressKey(key: string): ActionResult {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const init: KeyboardEventInit = { bubbles: true, cancelable: true, key, code: keyToCode(key) };
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  return { ok: true, detail: `Pressed ${key}.` };
}

function keyToCode(key: string): string {
  if (key === ' ') return 'Space';
  if (key.length === 1 && /[a-z]/i.test(key)) return `Key${key.toUpperCase()}`;
  if (key.length === 1 && /[0-9]/.test(key)) return `Digit${key}`;
  return key;
}

/**
 * Finds text on the page, including inside web components, and scrolls the
 * first match into view the way Ctrl+F does, so the next observation shows it
 * and what is around it.
 */
export function findText(query: string, limit = 5): ActionResult {
  const needle = query.toLowerCase().trim();
  if (!needle) return fail('Empty search text.');

  const hits: string[] = [];
  let first: Element | null = null;
  const walk = (node: Node): void => {
    if (hits.length >= limit) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? '';
      if (!raw.toLowerCase().includes(needle)) return;
      const context = raw.replace(/\s+/g, ' ').trim();
      if (!context) return;
      hits.push(context.slice(0, 300));
      first ??= node.parentElement;
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE && NON_TEXT_TAGS.has((node as Element).tagName)) return;
    for (const child of renderedChildren(node)) walk(child);
  };
  if (document.body) walk(document.body);

  if (!hits.length) return { ok: false, detail: `"${query}" does not appear in the visible page text.` };
  if (first) scrollIntoView(first);
  return { ok: true, detail: `Found ${hits.length} match(es), scrolled to the first:\n${hits.map((h) => `- ${h}`).join('\n')}` };
}

export function scrollProgress(): number {
  const pane = windowScrolls() ? null : paneAtCenter();
  const scrollable = pane
    ? pane.scrollHeight - pane.clientHeight
    : document.documentElement.scrollHeight - window.innerHeight;
  if (scrollable <= 0) return 1;
  return Math.min(1, Math.max(0, (pane ? pane.scrollTop : window.scrollY) / scrollable));
}

function centerOf(el: Element): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function mouseAt(target: EventTarget, type: string, at: { x: number; y: number }, buttons = 0): void {
  const init: MouseEventInit = { bubbles: true, cancelable: true, view: window, clientX: at.x, clientY: at.y, button: 0, buttons };
  target.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, { ...init, isPrimary: true }) : new MouseEvent(type, init));
}

/**
 * Page-script hover, for when the debugger is not attached. Script listeners
 * see it; a CSS :hover rule does not, which only trusted input can trigger.
 */
export function hoverElement(el: Element, label: string): ActionResult {
  scrollIntoView(el);
  const at = centerOf(el);
  for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouseAt(el, type, at);
  return { ok: true, detail: `Hovered over ${label} (page-script events; a CSS-only hover effect may not show).` };
}

/** Page-script drag: HTML5 drag events with a shared DataTransfer, then the mouse sequence script libraries listen for. */
export function dragElement(from: Element, to: Element, label: string): ActionResult {
  scrollIntoView(from);
  const a = centerOf(from);
  const b = centerOf(to);
  // ponytail: plain mouse events where DragEvent is missing (jsdom); Chrome always has it.
  const Drag = typeof DragEvent === 'function' ? DragEvent : MouseEvent;
  const dataTransfer = typeof DataTransfer === 'function' ? new DataTransfer() : null;
  const drag = (target: Element, type: string, at: { x: number; y: number }) =>
    target.dispatchEvent(new Drag(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, dataTransfer }));
  mouseAt(from, 'pointerdown', a, 1);
  mouseAt(from, 'mousedown', a, 1);
  drag(from, 'dragstart', a);
  drag(to, 'dragenter', b);
  drag(to, 'dragover', b);
  drag(to, 'drop', b);
  drag(from, 'dragend', b);
  mouseAt(document, 'mousemove', { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, 1);
  mouseAt(document, 'mousemove', b, 1);
  mouseAt(to, 'pointerup', b);
  mouseAt(to, 'mouseup', b);
  return { ok: true, detail: `Dragged ${label}.` };
}

export type MediaCommand = 'play' | 'pause' | 'seek' | 'mute' | 'unmute';

/** Plays, pauses, seeks or mutes the page's main video (the largest visible one), or its first audio. */
export async function controlMedia(command: MediaCommand, seconds?: number): Promise<ActionResult> {
  const media = Array.from(document.querySelectorAll<HTMLMediaElement>('video, audio'));
  const area = (m: HTMLMediaElement) => {
    const rect = m.getBoundingClientRect();
    return m instanceof HTMLVideoElement ? rect.width * rect.height : 0;
  };
  const main = media.sort((x, y) => area(y) - area(x))[0];
  if (!main) return fail('There is no video or audio on this page.');
  const clock = (s: number) => {
    const t = Math.max(0, Math.floor(s));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  let blocked = false;
  switch (command) {
    case 'play':
      // Chrome's autoplay rule can refuse a play() no one clicked for; say so rather than claim it plays.
      await main.play()?.catch(() => (blocked = true));
      break;
    case 'pause':
      main.pause();
      break;
    case 'seek':
      if (seconds === undefined || !Number.isFinite(seconds)) return fail('seek needs seconds, e.g. 95 for 1:35.');
      main.currentTime = Math.max(0, seconds);
      break;
    case 'mute':
      main.muted = true;
      break;
    case 'unmute':
      main.muted = false;
      break;
  }
  const kind = main instanceof HTMLVideoElement ? 'video' : 'audio';
  const length = Number.isFinite(main.duration) ? ` of ${clock(main.duration)}` : '';
  const state = main.paused ? 'paused' : 'playing';
  const why = blocked ? ' Chrome would not start it without a click on the page; click its play button instead.' : '';
  return { ok: !blocked, detail: `The ${kind} is ${state} at ${clock(main.currentTime)}${length}${main.muted ? ', muted' : ''}.${why}` };
}
