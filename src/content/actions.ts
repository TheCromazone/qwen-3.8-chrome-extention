/**
 * The actions the agent can take on a page. Everything is expressed against a
 * `ref` from the element index, and every action dispatches the same event
 * sequence a real user would produce so framework-bound inputs update.
 */
import { isSensitiveField, resolveRef } from './elements.ts';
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

export function scrollIntoView(el: Element): void {
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
}

export function clickRef(ref: number): ActionResult {
  const el = resolveRef(ref);
  if (!el) return missing(ref);
  if ('disabled' in el && (el as { disabled?: boolean }).disabled) {
    return fail(`Element ${ref} is disabled and cannot be clicked.`);
  }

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

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNativeValue(el, text);
  } else if (el.getAttribute('contenteditable') === 'true') {
    el.textContent = text;
  } else {
    return fail(`Element ${ref} is a ${el.tagName.toLowerCase()}, which does not accept typed text.`);
  }

  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  el.dispatchEvent(new Event('change', { bubbles: true }));

  if (submit) {
    const enter: KeyboardEventInit = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13 } as KeyboardEventInit;
    el.dispatchEvent(new KeyboardEvent('keydown', enter));
    el.dispatchEvent(new KeyboardEvent('keyup', enter));
    // Plain Enter does not submit every form, so ask the form directly too.
    const form = (el as HTMLInputElement).form;
    if (form) form.requestSubmit?.();
  }

  return { ok: true, detail: `Typed ${JSON.stringify(text.slice(0, 80))} into [${ref}]${submit ? ' and submitted' : ''}.` };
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
