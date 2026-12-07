/** Readable-text extraction. Pure DOM work, so it is testable against a parsed document. */

const BLOCKED_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO',
]);

/** Containers that usually hold chrome rather than content. */
const CHROME_SELECTORS = [
  'nav', 'header', 'footer', 'aside',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
  '[aria-hidden="true"]',
];

/** Table cells are not here: a row reads as one line, its cells joined with " | ". */
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'TR', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'DD', 'DT', 'BR', 'HR',
  'IFRAME',
  // Inline in HTML, but each is its own thing on screen: without a break a row of
  // answer labels reads as one word ("YesNoMaybe"), and so does a dropdown's list.
  'LABEL', 'BUTTON', 'OPTION',
]);

/**
 * A line standing where a picture is, for one big enough to be content: a
 * chart, a diagram, a scanned table. The text cannot say what it shows, but
 * leaving it out tells the model nothing is there. Thumbnails inside links
 * and icons are not content; without layout nothing has a size and none is marked.
 */
function pictureLine(el: Element): string | null {
  if (el.tagName !== 'IMG' && el.tagName !== 'CANVAS') return null;
  const rect = el.getBoundingClientRect?.();
  if (!rect || rect.width < 160 || rect.height < 90 || !isVisible(el)) return null;
  if (el.closest('a[href],button,[role="button"],[role="link"]')) return null;
  const kind = el.tagName === 'IMG' ? 'image' : 'canvas graphic';
  const label = ['alt', 'aria-label', 'title'].map((a) => el.getAttribute(a)?.trim()).find(Boolean) ?? renderedText(el, 200);
  return label ? `[${kind}: "${label}"]` : `[${kind} with no text description]`;
}

/**
 * Children as the page renders them: a shadow host shows its shadow tree, a
 * <slot> shows what was assigned to it, and a same-origin <iframe> shows its
 * document. Walking childNodes instead misses every web component's content
 * (Reddit, Salesforce, Material web components) and every framed page (course
 * sites, classic editors). A cross-origin frame has no document here: it stays out.
 */
export function renderedChildren(node: Node): Node[] {
  if (node.nodeType !== Node.ELEMENT_NODE) return Array.from(node.childNodes);
  const el = node as Element;
  if (el.tagName === 'IFRAME') {
    const body = (el as HTMLIFrameElement).contentDocument?.body;
    return body ? [body] : [];
  }
  if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
  if (el.tagName === 'SLOT') {
    const assigned = (el as HTMLSlotElement).assignedNodes?.({ flatten: true }) ?? [];
    if (assigned.length) return assigned;
  }
  return Array.from(el.childNodes);
}

/** The parent as rendered: a slotted node's slot, or a shadow root's host. */
export function renderedParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  return root && root !== el.ownerDocument && 'host' in root ? (root as ShadowRoot).host : null;
}

/** Elements whose text is never shown: code and inert markup, not SVG, whose <title> can name an icon button. */
export const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

/** Text of a subtree in rendered order, stopping once `max` characters are in hand. */
export function renderedText(node: Node, max = 400): string {
  let out = '';
  const walk = (n: Node): void => {
    if (out.length >= max) return;
    if (n.nodeType === Node.TEXT_NODE) {
      out += n.textContent ?? '';
      return;
    }
    if (n.nodeType === Node.ELEMENT_NODE && NON_TEXT_TAGS.has((n as Element).tagName)) return;
    for (const child of renderedChildren(n)) walk(child);
  };
  walk(node);
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Picks the densest plausible content container, falling back to body. This is
 * deliberately simpler than Readability: the model tolerates some navigation
 * noise far better than it tolerates a missing article.
 */
export function findMainContent(doc: Document): HTMLElement {
  const explicit = doc.querySelector<HTMLElement>('main, [role="main"], article');
  if (explicit && textLength(explicit) > 200) return explicit;

  const body = doc.body ?? doc.documentElement;
  let best: HTMLElement | null = null;
  let bestScore = 0;
  let bestLength = 0;

  for (const el of doc.querySelectorAll<HTMLElement>('div, section, article, main')) {
    const length = textLength(el);
    if (length < 200) continue;
    // Prefer prose over link farms.
    const linkChars = Array.from(el.querySelectorAll('a')).reduce((sum, a) => sum + (a.textContent?.length ?? 0), 0);
    const score = length * (1 - Math.min(0.9, linkChars / Math.max(length, 1)));
    if (score > bestScore) {
      bestScore = score;
      bestLength = length;
      best = el;
    }
  }

  // The density race only earns its keep on a long page, where chrome would eat
  // the budget. On a short page it is pure downside: one dense <div> (a notice,
  // a callout, an injected block) wins and everything around it silently
  // vanishes from the prompt. Likewise a winner holding under half the page's
  // text is one box among siblings, not "the article".
  // ponytail: short-page floor + half-of-body share guard; Readability-style sibling merging if a real site still loses its article.
  const bodyLength = textLength(body);
  if (!best || bodyLength < 2000 || bestLength < bodyLength / 2) return body;
  return best;
}

function textLength(el: Element): number {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

/**
 * Visibility check. `getComputedStyle` is unavailable in a bare DOM parser, so
 * fall back to inline style and the `hidden` attribute when it is missing.
 */
export function isVisible(el: Element): boolean {
  const view = el.ownerDocument?.defaultView;
  if (el instanceof (view?.HTMLElement ?? HTMLElement) && (el as HTMLElement).hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;

  if (typeof view?.getComputedStyle === 'function') {
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity !== '' && Number(style.opacity) === 0) return false;
  } else {
    const inline = el.getAttribute('style') ?? '';
    if (/display\s*:\s*none/i.test(inline) || /visibility\s*:\s*hidden/i.test(inline)) return false;
  }
  return true;
}

/** One line of extracted text and where it sits in the viewport (0, 0 when layout is unknown). */
interface TextLine {
  text: string;
  top: number;
  bottom: number;
}

/**
 * Walks the chosen container and emits readable lines, keeping heading and list
 * structure so the model can tell a section title from a sentence. With
 * `positions`, each line also records where its first text is on screen.
 */
function extractLines(doc: Document, positions: boolean): TextLine[] {
  const root = findMainContent(doc);

  const skip = new Set<Element>();
  for (const selector of CHROME_SELECTORS) {
    for (const el of doc.querySelectorAll(selector)) {
      // A chrome container that *is* (or contains) the main content must not
      // swallow the whole extraction — app-shell pages do this.
      if (el !== root && !el.contains(root)) skip.add(el);
    }
  }

  const lines: TextLine[] = [];
  let current = '';
  let top = 0;
  let bottom = 0;
  let measured = false;
  /** Where the frame being walked sits in the top viewport; a frame's rects are relative to its own. */
  let frameTop = 0;
  /** One range per document: a range cannot select a node in another frame's document. */
  const ranges = new Map<Document, Range | undefined>();

  const measure = (node: Node) => {
    measured = true;
    const owner = node.ownerDocument;
    if (!positions || !owner) return;
    if (!ranges.has(owner)) ranges.set(owner, owner.createRange?.());
    const range = ranges.get(owner);
    if (typeof range?.getBoundingClientRect !== 'function') return;
    try {
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      top = rect.top + frameTop;
      bottom = rect.bottom + frameTop;
    } catch {
      /* a node that cannot be measured keeps the last known position */
    }
  };

  const flush = () => {
    const line = current.replace(/\s+/g, ' ').trim();
    // A row of empty cells is only its separators: a spacer in a layout table.
    if (line && !/^[|\s]+$/.test(line)) lines.push({ text: line, top, bottom });
    current = '';
    measured = false;
  };

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      if (!measured && text.trim()) measure(node);
      current += text;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as Element;
    const picture = skip.has(el) ? null : pictureLine(el);
    if (picture) {
      flush();
      const rect = el.getBoundingClientRect();
      lines.push({ text: picture, top: rect.top + frameTop, bottom: rect.bottom + frameTop });
      return;
    }
    if (BLOCKED_TAGS.has(el.tagName) || skip.has(el) || !isVisible(el)) return;

    if (/^H[1-6]$/.test(el.tagName)) {
      flush();
      const text = renderedText(el, 2000);
      if (text) {
        measure(el);
        lines.push({ text: '', top, bottom }, { text: `${'#'.repeat(Number(el.tagName[1]))} ${text}`, top, bottom });
      }
      measured = false;
      return; // Heading text is already captured whole.
    }

    // Custom elements are almost always laid out as blocks; running their
    // text into the neighbours' would merge separate posts or cards.
    const block = BLOCK_TAGS.has(el.tagName) || el.tagName.includes('-');
    if (block) flush();
    if (el.tagName === 'LI') current += '- ';
    // Every cell after a row's first, so an empty cell still holds its column.
    if ((el.tagName === 'TD' || el.tagName === 'TH') && el.previousElementSibling) current += ' | ';

    const shift = positions && el.tagName === 'IFRAME' ? el.getBoundingClientRect().top : 0;
    frameTop += shift;
    for (const child of renderedChildren(el)) visit(child);
    frameTop -= shift;

    if (block) flush();
  };

  visit(root);
  flush();

  // Drop a blank line that follows another (or opens the text).
  return lines.filter((line, i) => line.text || lines[i - 1]?.text);
}

function joinLines(lines: TextLine[]): string {
  return lines
    .map((line) => line.text)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractReadableText(doc: Document): string {
  return joinLines(extractLines(doc, false));
}

/**
 * The page text an agent step sees: all of it when it fits, otherwise the part
 * on screen plus what follows, with the size of what was left out on either
 * side. Head-and-tail trimming is right for a question about a whole page and
 * wrong for an agent that scrolls: it would see the same text at every scroll
 * position. Without layout (a parsed document) it falls back to that trim.
 */
export function readableTextNear(doc: Document, budget: number): { text: string; truncated: boolean } {
  const lines = extractLines(doc, true);
  const full = joinLines(lines);
  if (full.length <= budget) return { text: full, truncated: false };

  const height = doc.defaultView?.innerHeight ?? 0;
  if (!height || !lines.some((line) => line.bottom > line.top)) return trimToBudget(full, budget);

  const onScreen = (line: TextLine) => line.bottom > 0 && line.top < height;
  const visible = lines.map((line, i) => (line.text && onScreen(line) ? i : -1)).filter((i) => i >= 0);
  const distance = (line: TextLine) => (line.bottom <= 0 ? -line.bottom : line.top >= height ? line.top - height : 0);
  // The median visible line, so one sticky element elsewhere in the DOM does
  // not drag the window away from what is actually being read.
  let start =
    visible[Math.floor(visible.length / 2)] ??
    lines.reduce((best, line, i) => (line.text && distance(line) < distance(lines[best]!) ? i : best), 0);
  while (start > 0 && onScreen(lines[start - 1]!)) start--;

  const cost = (i: number) => lines[i]!.text.length + 1;
  let used = 0;
  // A little of what is just above, so a sentence cut by the top edge stays whole.
  while (start > 0 && used + cost(start - 1) <= budget * 0.15) used += cost(--start);
  let end = start;
  used = 0;
  while (end < lines.length && used + cost(end) <= budget) used += cost(end++);
  while (start > 0 && used + cost(start - 1) <= budget) used += cost(--start);
  if (end === start) end = start + 1; // one line longer than the budget: clipped below

  const count = (from: number, to: number) => lines.slice(from, to).reduce((n, line) => n + line.text.length + 1, 0);
  const above = count(0, start);
  const below = count(end, lines.length);
  const text = [
    above ? `[… ${above} characters above; scroll up or use find_text to reach them …]` : '',
    joinLines(lines.slice(start, end)).slice(0, budget),
    below ? `[… ${below} characters below; scroll down or use find_text to reach them …]` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return { text, truncated: true };
}

/**
 * Trims to a character budget on a paragraph boundary, keeping the head and the
 * tail: conclusions live at the end, and lopping them off loses answers.
 */
export function trimToBudget(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false };
  const headBudget = Math.floor(budget * 0.7);
  const tailBudget = budget - headBudget;
  const head = cutAtBoundary(text.slice(0, headBudget));
  const tail = text.slice(text.length - tailBudget);
  const omitted = text.length - head.length - tail.length;
  return {
    text: `${head}\n\n[... ${omitted} characters of page text omitted ...]\n\n${tail}`,
    truncated: true,
  };
}

function cutAtBoundary(chunk: string): string {
  const lastBreak = chunk.lastIndexOf('\n');
  return lastBreak > chunk.length * 0.5 ? chunk.slice(0, lastBreak) : chunk;
}

export function getSelectionText(doc: Document): string | null {
  const text = doc.getSelection?.()?.toString().replace(/\s+/g, ' ').trim();
  return text ? text : null;
}
