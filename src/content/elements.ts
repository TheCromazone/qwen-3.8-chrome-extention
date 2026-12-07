/**
 * Builds the numbered element index the agent acts on. The model never sees
 * selectors or coordinates it has to invent — it picks a `ref` from this list,
 * and the content script resolves the ref back to a live node.
 */
import { isVisible, renderedParent, renderedText } from './extract.ts';
import type { InteractiveElement } from '../lib/types.ts';

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="searchbox"]',
  '[role="textbox"]',
  '[contenteditable="true"]',
  '[onclick]',
  '[tabindex]:not([tabindex="-1"])',
  '[draggable="true"]',
  // Pictures that are not inside a link: something to hover or drag (avatars, tiles).
  'img[alt]:not([alt=""])',
].join(',');

/** A picture too small to aim at, or one whose link already stands for it. */
function redundantImage(el: Element, rect: { width: number; height: number }): boolean {
  return el.tagName === 'IMG' && (rect.width < 24 || rect.height < 24 || el.closest('a[href],button,[role="button"],[role="link"]') !== null);
}

/**
 * The smallest visible element whose text, alt text, label or title contains
 * `query`. For targets the index does not number, such as a drop zone or a
 * plain box: hover and drag accept them by their visible text.
 */
export function findByText(doc: Document, query: string): Element | null {
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle || !doc.body) return null;
  const hits = new Set<Element>();
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement && (node.textContent ?? '').replace(/\s+/g, ' ').toLowerCase().includes(needle)) hits.add(node.parentElement);
  }
  for (const el of doc.body.querySelectorAll('[alt],[aria-label],[title]')) {
    const label = ['alt', 'aria-label', 'title'].map((a) => el.getAttribute(a) ?? '').join(' ').toLowerCase();
    if (label.includes(needle)) hits.add(el);
  }
  // ponytail: top document only; shadow roots and frames are reached through refs.
  let best: Element | null = null;
  let bestArea = Infinity;
  for (const el of hits) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || !isVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area > 0 && area < bestArea) {
      best = el;
      bestArea = area;
    }
  }
  return best;
}

/** Live ref -> element map, rebuilt on every observation. */
const registry = new Map<number, Element>();
let nextRef = 1;

export function resolveRef(ref: number): Element | null {
  const el = registry.get(ref);
  if (!el) return null;
  // A SPA re-render can detach the node between observation and action.
  return el.isConnected ? el : null;
}

export function clearRegistry(): void {
  registry.clear();
}

/** Computed cursors, kept for one indexing pass: every element is asked once, and its children ask again. */
const cursors = new Map<Element, string>();

function cursorOf(el: Element): string {
  let cursor = cursors.get(el);
  if (cursor === undefined) {
    cursor = el.ownerDocument.defaultView?.getComputedStyle?.(el).cursor ?? '';
    cursors.set(el, cursor);
  }
  return cursor;
}

/**
 * A box with no semantics that still takes clicks: an answer card, a div
 * "button". A framework listener leaves no attribute to find, so the pointer
 * cursor is the evidence. The cursor is inherited, so only the outermost such
 * box counts, and one that wraps other controls is a container, not a control.
 * ponytail: cursor heuristic; a clickable box styled with the default arrow is missed and needs hover or a screenshot.
 */
function takesClicks(el: Element): boolean {
  if (cursorOf(el) !== 'pointer') return false;
  const parent = renderedParent(el);
  if (parent && cursorOf(parent) === 'pointer') return false;
  // A label is clicked through its control, which is listed (or stands in for it, below).
  if (el.tagName === 'LABEL' && (el as HTMLLabelElement).control) return false;
  return el.closest(INTERACTIVE_SELECTOR) === null && el.querySelector(INTERACTIVE_SELECTOR) === null;
}

/** Matching elements in document order, including those inside open shadow roots. */
function collectCandidates(root: Document | ShadowRoot, out: Array<{ el: Element; pointer: boolean }>): Array<{ el: Element; pointer: boolean }> {
  for (const el of root.querySelectorAll('*')) {
    if (el.matches(INTERACTIVE_SELECTOR)) out.push({ el, pointer: false });
    else if (takesClicks(el)) out.push({ el, pointer: true });
    if (el.shadowRoot) collectCandidates(el.shadowRoot, out);
  }
  return out;
}

function isChoiceInput(el: Element): el is HTMLInputElement {
  return el.tagName === 'INPUT' && /^(radio|checkbox)$/i.test(el.getAttribute('type') ?? '');
}

/**
 * What a person clicks when a page draws its own radio or checkbox: the real
 * input is invisible or a pixel wide, and its label, or failing that the
 * clickable box around it, is the thing on screen.
 */
function choiceStandIn(input: HTMLInputElement): Element | null {
  const label = input.labels?.[0] ?? input.closest('label');
  if (label) return label;
  let node = renderedParent(input);
  for (let depth = 0; node && depth < 3; depth++, node = renderedParent(node)) {
    if (cursorOf(node) === 'pointer') return node;
  }
  return null;
}

/** The control a stand-in was listed for, so a click on the label still knows the input is disabled. */
function controlOf(el: Element): Element {
  return (el.tagName === 'LABEL' && (el as HTMLLabelElement).control) || el;
}

/**
 * Numbers the page's controls for the model. A long page has more than `limit`
 * of them, and the first `limit` in DOM order are mostly header and menu, so
 * the ones nearest the viewport are chosen instead and listed in page order.
 * `stats.truncated` reports that some were left out.
 */
export function indexInteractiveElements(doc: Document, limit = 150, stats?: { truncated: boolean }): InteractiveElement[] {
  clearRegistry();
  cursors.clear();
  groups.clear();
  nextRef = 1;

  const view = doc.defaultView;
  const viewportHeight = view?.innerHeight ?? 0;
  const viewportWidth = view?.innerWidth ?? 0;
  const empty = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  const rectOf = (el: Element): typeof empty => el.getBoundingClientRect?.() ?? empty;

  const candidates = collectCandidates(doc, []).map(({ el, pointer }, order) => {
    const rect = rectOf(el);
    const distance = rect.bottom < 0 ? -rect.bottom : rect.top > viewportHeight ? rect.top - viewportHeight : 0;
    return { el, pointer, rect, order, distance };
  });
  // Nearest first; the expensive visibility and naming checks then run only
  // until the list is full. Without layout every distance is 0: page order.
  candidates.sort((a, b) => a.distance - b.distance || a.order - b.order);

  const chosen: Array<(typeof candidates)[number] & { name: string; target: Element }> = [];
  for (const candidate of candidates) {
    if (chosen.length >= limit) {
      if (stats) stats.truncated = true;
      break;
    }
    const { el } = candidate;
    let { rect } = candidate;
    // `target` is what gets clicked and measured; `el` is what the entry describes.
    let target = el;
    if (isChoiceInput(el)) {
      const standIn = choiceStandIn(el);
      const standInRect = standIn ? rectOf(standIn) : empty;
      // "A pixel wide" needs layout to judge; a parsed document has none and keeps the input.
      const tiny = standInRect.width * standInRect.height > 0 && (rect.width < 8 || rect.height < 8);
      // Parked at left: -9999px, the other way to hide one: no scroll ever reaches it.
      const offPage = rect.right + (view?.scrollX ?? 0) < 0 || rect.bottom + (view?.scrollY ?? 0) < 0;
      if (standIn && (tiny || offPage || !isVisible(el) || !isVisibleChain(el))) {
        target = standIn;
        rect = standInRect;
      }
    }
    if (!isVisible(target) || !isVisibleChain(target) || redundantImage(el, rect)) continue;
    const name = accessibleName(el);
    // Unlabelled zero-size controls are noise the model cannot use.
    if (!name && rect.width * rect.height === 0) continue;
    chosen.push({ ...candidate, rect, name, target });
  }
  chosen.sort((a, b) => a.order - b.order);

  return chosen.map(({ el, pointer, rect, name, target }) => {
    const ref = nextRef++;
    registry.set(ref, target);
    return {
      ref,
      tag: el.tagName.toLowerCase(),
      role: pointer ? 'clickable' : inferRole(el),
      name: name.slice(0, 160),
      value: readValue(el),
      group: groupLabel(el),
      href: resolvedHref(el),
      sensitive: isSensitiveField(el) || undefined,
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      inViewport:
        rect.top < viewportHeight && rect.top + rect.height > 0 && rect.left < viewportWidth && rect.left + rect.width > 0,
      disabled: isDisabled(el),
    };
  });
}

/** An element's aria-labelledby or aria-label, and nothing else. */
function ariaName(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => (root.getElementById?.(id) ?? el.ownerDocument.getElementById(id))?.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text;
  }
  return el.getAttribute('aria-label')?.trim() ?? '';
}

/** Group labels found in one indexing pass, by the group's first option. */
const groups = new Map<Element, string>();

/**
 * The question a radio or checkbox answers, so a "Yes" under one question can
 * be told from the "Yes" under the next. Its fieldset's legend or its ARIA
 * group's label; failing those, the text just above the group's first option,
 * which is where a form with no markup for it puts the question.
 */
function groupLabel(el: Element): string | undefined {
  const role = inferRole(el);
  if (role !== 'radio' && role !== 'checkbox') return undefined;
  const clip = (text: string) => (text.length > 120 ? `${text.slice(0, 119)}…` : text) || undefined;

  const legend = el.closest('fieldset')?.querySelector('legend');
  const legendText = legend ? renderedText(legend, 200) : '';
  if (legendText) return clip(legendText);
  const ariaGroup = el.closest('[role="radiogroup"],[role="group"]');
  const ariaText = ariaGroup ? ariaName(ariaGroup) : '';
  if (ariaText) return clip(ariaText);

  const root = el.getRootNode() as Document | ShadowRoot;
  const name = el.getAttribute('name');
  // Same type as well as name: a framework's hidden twin of a checkbox shares its name and is not a second option.
  const sameName = name && el.tagName === 'INPUT' ? root.querySelectorAll(`input[type="${role}"][name="${cssEscape(name)}"]`) : null;
  // A checkbox on its own ("I agree") has no question above it, only whatever came before.
  const first =
    sameName && (role === 'radio' || sameName.length > 1)
      ? sameName[0]!
      : el.tagName !== 'INPUT' && role === 'radio'
        ? (ariaGroup ?? el.parentElement)?.querySelector('[role="radio"]')
        : null;
  if (!first) return undefined;
  if (!groups.has(first)) groups.set(first, textBefore(first, root));
  return clip(groups.get(first)!);
}

/** The block of text that ends just before `first`, unless that text belongs to another control. */
function textBefore(first: Element, root: Document | ShadowRoot): string {
  const doc = first.ownerDocument;
  // The body, not the document: walking back past it reaches the <title>.
  const walker = doc.createTreeWalker(root === doc ? (doc.body ?? root) : root, NodeFilter.SHOW_TEXT);
  // From the option's own label, so text inside it ahead of the input is not taken for the question.
  walker.currentNode = first.closest('label') ?? first;
  for (let node = walker.previousNode(); node; node = walker.previousNode()) {
    const parent = node.parentElement;
    if (!parent || !node.textContent?.trim() || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName)) continue;
    // The previous question's last option, not a heading for this one.
    if (parent.closest('label,button,a,select,option,[role="radio"],[role="checkbox"],[role="option"]')) return '';
    const block = parent.closest('p,li,td,th,dt,dd,h1,h2,h3,h4,h5,h6,div,section');
    return block && !block.contains(first) ? renderedText(block, 200) : node.textContent.replace(/\s+/g, ' ').trim();
  }
  return '';
}

function isVisibleChain(el: Element): boolean {
  let node = renderedParent(el);
  let depth = 0;
  while (node && depth++ < 40) {
    if (!isVisible(node)) return false;
    node = renderedParent(node);
  }
  return true;
}

/** Approximates the accessible-name computation: enough of it to address a control. */
export function accessibleName(el: Element): string {
  // IDs and labels resolve within the element's own tree: a shadow root has its own.
  const root = el.getRootNode() as Document | ShadowRoot;
  const aria = ariaName(el);
  if (aria) return aria;

  const id = el.getAttribute('id');
  if (id) {
    const label = root.querySelector(`label[for="${cssEscape(id)}"]`);
    const text = label?.textContent?.replace(/\s+/g, ' ').trim();
    if (text) return text;
  }

  const wrappingLabel = el.closest('label');
  if (wrappingLabel) {
    const text = wrappingLabel.textContent?.replace(/\s+/g, ' ').trim();
    if (text) return text;
  }

  // Rendered text, so a web component's label in its shadow tree or a slot counts.
  const own = renderedText(el);
  if (own) return own;

  for (const attr of ['placeholder', 'title', 'alt', 'name', 'value']) {
    const value = el.getAttribute(attr)?.trim();
    if (value) return value;
  }

  const img = el.querySelector('img[alt]')?.getAttribute('alt')?.trim();
  if (img) return img;

  return '';
}

function cssEscape(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

/** The absolute destination of a link, when it is an ordinary web URL. */
function resolvedHref(el: Element): string | undefined {
  const raw = el.getAttribute('href');
  if (!raw || el.tagName !== 'A') return undefined;
  try {
    const url = new URL(raw, el.ownerDocument.baseURI);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year',
]);

/**
 * Fields the agent must never fill: passwords and payment details. Checked
 * against the live node, not the model's description of it, so a stale index
 * or a persuasive page cannot get around it.
 */
export function isSensitiveField(el: Element): boolean {
  if (el.tagName !== 'INPUT') return false;
  const type = (el.getAttribute('type') ?? 'text').toLowerCase();
  if (type === 'password') return true;
  const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase().trim();
  return SENSITIVE_AUTOCOMPLETE.has(autocomplete);
}

export function inferRole(el: Element): string {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') return 'link';
  if (tag === 'button' || tag === 'summary') return 'button';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'password') return 'password';
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
    if (type === 'range') return 'slider';
    return 'textbox';
  }
  if (el.getAttribute('contenteditable') === 'true') return 'textbox';
  if (tag === 'img') return 'img';
  return 'generic';
}

function readValue(el: Element): string | undefined {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'password') return undefined; // never surface secrets to the model
    if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? 'checked' : 'unchecked';
    return el.value.slice(0, 120) || undefined;
  }
  if (el instanceof HTMLTextAreaElement) return el.value.slice(0, 120) || undefined;
  if (el instanceof HTMLSelectElement) return el.value || undefined;

  // A control the page draws itself says what state it is in through ARIA.
  const checked = el.getAttribute('aria-checked');
  if (checked) return checked === 'true' ? 'checked' : checked === 'mixed' ? 'partly checked' : 'unchecked';
  const pressed = el.getAttribute('aria-pressed');
  if (pressed) return pressed === 'true' ? 'pressed' : 'not pressed';
  if (el.getAttribute('aria-selected') === 'true') return 'selected';
  const expanded = el.getAttribute('aria-expanded');
  if (expanded) return expanded === 'true' ? 'expanded' : 'collapsed';
  // ponytail: with no ARIA, a class named for the state is the only sign a person's
  // eyes would have. A page that marks its choice by colour alone reads as unchosen
  // here; a screenshot shows it.
  const classes = el.getAttribute('class') ?? '';
  const STATE = '(selected|checked|active|chosen)';
  if (new RegExp(`(^|[\\s_-])${STATE}($|[\\s_-])`, 'i').test(classes) && !new RegExp(`(^|[\\s_-])(not|un|de|in)[-_]${STATE}`, 'i').test(classes)) {
    return 'selected';
  }
  return undefined;
}

/** Disabled, on the element itself or on the input its label stands in for. */
export function isDisabled(target: Element): boolean {
  const el = controlOf(target);
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return 'disabled' in el && Boolean((el as { disabled?: boolean }).disabled);
}

/**
 * Renders the index into the compact listing the model reads. Links that leave
 * the current site say so, so the model can tell a same-site step from an exit.
 */
export function formatElements(elements: InteractiveElement[], pageHost?: string): string {
  if (!elements.length) return '(no interactive elements found)';
  const lines: string[] = [];
  let group: string | undefined;
  for (const el of elements) {
    // Options are listed under the question they answer, named once.
    if (el.group !== group && el.group) lines.push(`Options for "${el.group}":`);
    group = el.group;
    const linkHost = el.href ? safeHost(el.href) : null;
    const flags = [
      el.inViewport ? null : 'offscreen',
      el.disabled ? 'disabled' : null,
      el.sensitive ? 'sensitive: never filled by the agent' : null,
      el.value ? `value="${el.value}"` : null,
      linkHost && pageHost && linkHost !== pageHost ? `leaves site: ${linkHost}` : null,
    ].filter(Boolean);
    const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`${el.group ? '  ' : ''}[${el.ref}] ${el.role} "${el.name || '(unlabelled)'}"${suffix}`);
  }
  return lines.join('\n');
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}
