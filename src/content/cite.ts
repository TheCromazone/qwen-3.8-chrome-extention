/**
 * Scroll-to-citation, as glic's AnnotationHandler.scrollTo does for Gemini: an
 * answer quotes a phrase from the page, and clicking it scrolls the page there
 * and highlights the passage. The highlight uses the CSS Custom Highlight API
 * and an adopted stylesheet, so the page's own DOM is never modified.
 */
import { NON_TEXT_TAGS, renderedChildren } from './extract.ts';

const HIGHLIGHT = 'qwen-cite';
let styled = false;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

/** Curly quotes and dashes the model straightens, or the page curls, compare equal. */
function fold(ch: string): string {
  if (/[‘’ʼ′]/.test(ch)) return "'";
  if (/[“”″]/.test(ch)) return '"';
  if (/[‐-―−]/.test(ch)) return '-';
  const lower = ch.toLowerCase();
  return lower.length === 1 ? lower : ch;
}

/** Quote marks are dropped on both sides: a model quoting a quotation often leaves them out. */
const QUOTE = /^["']$/;

function normalize(text: string): string {
  return [...text.replace(/\s+/g, ' ').trim()].map(fold).filter((ch) => !QUOTE.test(ch)).join('');
}

/** Shorter forms of the phrase to fall back on when the model misquoted its end. */
function candidates(phrase: string): string[] {
  const full = normalize(phrase).replace(/^["'.,;:…\s]+|["'.,;:…\s]+$/g, '');
  const words = full.split(' ');
  const out = [full];
  if (words.length > 8) out.push(words.slice(0, 8).join(' '));
  if (words.length > 5) out.push(words.slice(0, 5).join(' '));
  return out.filter((c) => c.length >= 4);
}

/**
 * A Range over the first occurrence of `phrase` in the rendered text under
 * `root`, matching across element boundaries ("<b>free</b> shipping") and
 * runs of whitespace. Null when it is not there.
 */
export function locatePhrase(root: Node, phrase: string): Range | null {
  const texts: Text[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      texts.push(node as Text);
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE && NON_TEXT_TAGS.has((node as Element).tagName)) return;
    for (const child of renderedChildren(node)) walk(child);
  };
  walk(root);

  // One flat, folded string, and for each of its characters the text node and offset it came from.
  let flat = '';
  const origin: Array<[Text, number]> = [];
  let spaced = true;
  for (const node of texts) {
    const data = node.data;
    for (let i = 0; i < data.length; i++) {
      const space = /\s/.test(data[i]!);
      if ((space && spaced) || QUOTE.test(fold(data[i]!))) continue;
      flat += space ? ' ' : fold(data[i]!);
      origin.push([node, i]);
      spaced = space;
    }
  }

  for (const needle of candidates(phrase)) {
    const at = flat.indexOf(needle);
    if (at === -1) continue;
    const [startNode, startOffset] = origin[at]!;
    let [endNode, endOffset] = origin[at + needle.length - 1]!;
    // A range cannot cross into a shadow root or a frame; keep it in the start node's tree.
    if (endNode.getRootNode() !== startNode.getRootNode()) [endNode, endOffset] = [startNode, startNode.length - 1];
    const range = (startNode.ownerDocument ?? document).createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset + 1);
    return range;
  }
  return null;
}

export function highlightPhrase(phrase: string): { ok: boolean; detail: string } {
  const range = document.body ? locatePhrase(document.body, phrase) : null;
  if (!range) return { ok: false, detail: `"${phrase}" is not on this page any more.` };
  range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });

  const css = globalThis.CSS as (typeof CSS & { highlights?: Map<string, unknown> }) | undefined;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (css?.highlights && HighlightCtor && range.startContainer.ownerDocument === document) {
    if (!styled) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(`::highlight(${HIGHLIGHT}) { background-color: #ffe066; color: #1b1b1f; }`);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      styled = true;
    }
    css.highlights.set(HIGHLIGHT, new HighlightCtor(range));
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => css.highlights?.delete(HIGHLIGHT), 10_000);
  }
  return { ok: true, detail: 'Scrolled to the passage.' };
}
