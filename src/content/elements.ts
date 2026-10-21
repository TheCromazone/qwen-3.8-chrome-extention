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

/** Matching elements in document order, including those inside open shadow roots. */
function collectCandidates(root: Document | ShadowRoot, out: Element[]): Element[] {
  for (const el of root.querySelectorAll('*')) {
    if (el.matches(INTERACTIVE_SELECTOR)) out.push(el);
    if (el.shadowRoot) collectCandidates(el.shadowRoot, out);
  }
  return out;
}

/**
 * Numbers the page's controls for the model. A long page has more than `limit`
 * of them, and the first `limit` in DOM order are mostly header and menu, so
 * the ones nearest the viewport are chosen instead and listed in page order.
 * `stats.truncated` reports that some were left out.
 */
export function indexInteractiveElements(doc: Document, limit = 150, stats?: { truncated: boolean }): InteractiveElement[] {
  clearRegistry();
  nextRef = 1;

  const view = doc.defaultView;
  const viewportHeight = view?.innerHeight ?? 0;
  const viewportWidth = view?.innerWidth ?? 0;
  const empty = { top: 0, left: 0, bottom: 0, width: 0, height: 0 };

  const candidates = collectCandidates(doc, []).map((el, order) => {
    const rect = el.getBoundingClientRect?.() ?? empty;
    const distance = rect.bottom < 0 ? -rect.bottom : rect.top > viewportHeight ? rect.top - viewportHeight : 0;
    return { el, rect, order, distance };
  });
  // Nearest first; the expensive visibility and naming checks then run only
  // until the list is full. Without layout every distance is 0: page order.
  candidates.sort((a, b) => a.distance - b.distance || a.order - b.order);

  const chosen: Array<(typeof candidates)[number] & { name: string }> = [];
  for (const candidate of candidates) {
    if (chosen.length >= limit) {
      if (stats) stats.truncated = true;
      break;
    }
    const { el, rect } = candidate;
    if (!isVisible(el) || !isVisibleChain(el) || redundantImage(el, rect)) continue;
    const name = accessibleName(el);
    // Unlabelled zero-size controls are noise the model cannot use.
    if (!name && rect.width * rect.height === 0) continue;
    chosen.push({ ...candidate, name });
  }
  chosen.sort((a, b) => a.order - b.order);

  return chosen.map(({ el, rect, name }) => {
    const ref = nextRef++;
    registry.set(ref, el);
    return {
      ref,
      tag: el.tagName.toLowerCase(),
      role: inferRole(el),
      name: name.slice(0, 160),
      value: readValue(el),
      href: resolvedHref(el),
      sensitive: isSensitiveField(el) || undefined,
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      inViewport:
        rect.top < viewportHeight && rect.top + rect.height > 0 && rect.left < viewportWidth && rect.left + rect.width > 0,
      disabled: isDisabled(el),
    };
  });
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
  const byId = (id: string) => root.getElementById?.(id) ?? el.ownerDocument.getElementById(id);

  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => byId(id)?.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text;
  }

  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel?.trim()) return ariaLabel.trim();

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
  return undefined;
}

function isDisabled(el: Element): boolean {
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return 'disabled' in el && Boolean((el as { disabled?: boolean }).disabled);
}

/**
 * Renders the index into the compact listing the model reads. Links that leave
 * the current site say so, so the model can tell a same-site step from an exit.
 */
export function formatElements(elements: InteractiveElement[], pageHost?: string): string {
  if (!elements.length) return '(no interactive elements found)';
  return elements
    .map((el) => {
      const linkHost = el.href ? safeHost(el.href) : null;
      const flags = [
        el.inViewport ? null : 'offscreen',
        el.disabled ? 'disabled' : null,
        el.sensitive ? 'sensitive: never filled by the agent' : null,
        el.value ? `value="${el.value}"` : null,
        linkHost && pageHost && linkHost !== pageHost ? `leaves site: ${linkHost}` : null,
      ].filter(Boolean);
      const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
      return `[${el.ref}] ${el.role} "${el.name || '(unlabelled)'}"${suffix}`;
    })
    .join('\n');
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}
