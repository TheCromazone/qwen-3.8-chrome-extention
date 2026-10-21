/**
 * Renders the model's markdown into DOM nodes. The model's words can be steered
 * by the page it read, and this document holds the debugger permission, so
 * nothing here goes through innerHTML: every piece of text is a text node,
 * links must be http(s) or mailto, and images are never loaded (a markdown
 * image is a request to a URL the page may have chosen, i.e. an exfiltration
 * channel), only linked.
 */

export interface MarkdownOptions {
  /** When set, [m:ss] citations become buttons that call it with the offset in seconds. */
  onSeek?: (seconds: number) => void;
  /** When set, a [[quoted phrase]] citation is a numbered button that calls it with the phrase. */
  onCite?: (phrase: string) => void;
  /** Numbers the [[phrase]] citations of one answer; set by renderMarkdown. */
  cites?: { count: number };
}

export function renderMarkdown(target: HTMLElement, source: string, options: MarkdownOptions = {}): void {
  const doc = target.ownerDocument;
  const fragment = doc.createDocumentFragment();
  renderBlocks(fragment, source.replace(/\r\n?/g, '\n').split('\n'), doc, { ...options, cites: { count: 0 } });
  target.replaceChildren(fragment);
}

const FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function renderBlocks(parent: Node, lines: string[], doc: Document, options: MarkdownOptions): void {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^\\s{0,3}${fence[1]![0] === '`' ? '`' : '~'}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence; past the end while an answer is still streaming
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      if (fence[2]) code.dataset.lang = fence[2];
      code.textContent = body.join('\n');
      pre.append(code);
      parent.appendChild(pre);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // Answers sit in a narrow panel; a level-one heading reads as h3.
      const node = doc.createElement(`h${Math.min(6, heading[1]!.length + 2)}`);
      inline(node, heading[2]!, doc, options);
      parent.appendChild(node);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      parent.appendChild(doc.createElement('hr'));
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(QUOTE.exec(lines[i++]!)![1]!);
      const quote = doc.createElement('blockquote');
      renderBlocks(quote, body, doc, options);
      parent.appendChild(quote);
      continue;
    }

    if (ITEM.test(line)) {
      const start = i;
      const first = ITEM.exec(line)!;
      const kind = (m: RegExpExecArray) => /\d/.test(m[2]!);
      while (i < lines.length) {
        const current = lines[i]!;
        const item = ITEM.exec(current);
        // A bullet list followed by a numbered one (or the reverse) is two lists.
        if (i > start && item && item[1]!.length <= first[1]!.length && kind(item) !== kind(first)) break;
        if (!current.trim()) {
          // A blank line continues the list only when an item or indented text follows it.
          const next = lines[i + 1];
          if (next !== undefined && (ITEM.test(next) || /^\s+\S/.test(next))) {
            i++;
            continue;
          }
          break;
        }
        if (i > start && !ITEM.test(current) && !/^\s+\S/.test(current)) {
          // Unindented text right under an item continues it, unless it starts a block of its own.
          const block = HEADING.test(current) || FENCE.test(current) || RULE.test(current) || QUOTE.test(current);
          if (block || !lines[i - 1]!.trim()) break;
        }
        i++;
      }
      parent.appendChild(list(lines.slice(start, i), doc, options));
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1]!)) {
      const rows = [line];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) rows.push(lines[i++]!);
      parent.appendChild(table(rows, doc, options));
      continue;
    }

    // A paragraph runs to the next blank line or block; single newlines are kept.
    const body: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !FENCE.test(lines[i]!) &&
      !HEADING.test(lines[i]!) &&
      !QUOTE.test(lines[i]!) &&
      !(body.length && (ITEM.test(lines[i]!) || RULE.test(lines[i]!)))
    ) {
      body.push(lines[i++]!.trim());
    }
    const p = doc.createElement('p');
    body.forEach((text, n) => {
      if (n) p.appendChild(doc.createElement('br'));
      inline(p, text, doc, options);
    });
    parent.appendChild(p);
  }
}

/** Builds nested lists from indentation: deeper items belong to the item above them. */
function list(lines: string[], doc: Document, options: MarkdownOptions): HTMLElement {
  interface Item {
    indent: number;
    ordered: boolean;
    number: number;
    lines: string[];
  }
  const items: Item[] = [];
  for (const line of lines) {
    const match = ITEM.exec(line);
    if (match) {
      items.push({
        indent: match[1]!.replace(/\t/g, '    ').length,
        ordered: /\d/.test(match[2]!),
        number: parseInt(match[2]!, 10),
        lines: [match[3]!],
      });
    } else if (items.length) {
      items[items.length - 1]!.lines.push(line.trim());
    }
  }

  const build = (from: number, to: number): HTMLElement => {
    const first = items[from]!;
    const node = doc.createElement(first.ordered ? 'ol' : 'ul');
    if (first.ordered && first.number !== 1 && Number.isFinite(first.number)) node.setAttribute('start', String(first.number));
    let k = from;
    while (k < to) {
      const item = items[k]!;
      let end = k + 1;
      while (end < to && items[end]!.indent > item.indent) end++;
      const li = doc.createElement('li');
      item.lines
        .filter((text) => text.trim())
        .forEach((text, n) => {
          if (n) li.appendChild(doc.createElement('br'));
          inline(li, text, doc, options);
        });
      if (end > k + 1) li.appendChild(build(k + 1, end));
      node.appendChild(li);
      k = end;
    }
    return node;
  };
  return build(0, items.length);
}

function table(rows: string[], doc: Document, options: MarkdownOptions): HTMLElement {
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((cell) => cell.trim());
  const wrap = doc.createElement('div');
  wrap.className = 'md-table';
  const node = doc.createElement('table');
  const head = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  for (const text of cells(rows[0]!)) {
    const th = doc.createElement('th');
    inline(th, text, doc, options);
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  const body = doc.createElement('tbody');
  for (const row of rows.slice(1)) {
    const tr = doc.createElement('tr');
    for (const text of cells(row)) {
      const td = doc.createElement('td');
      inline(td, text, doc, options);
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
  node.append(head, body);
  wrap.appendChild(node);
  return wrap;
}

/**
 * Code spans, bold, italic, strikethrough, links, bare URLs and [m:ss]
 * citations. Earlier alternatives win, so a code span's contents are never
 * read as emphasis or links.
 */
const INLINE = new RegExp(
  [
    /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.source, // 1-2 code
    /\*\*(?=\S)([\s\S]*?\S)\*\*/.source, // 3 bold
    /__(?=\S)([\s\S]*?\S)__(?!\w)/.source, // 4 bold
    /~~(?=\S)([\s\S]*?\S)~~/.source, // 5 strike
    /\*(?=[^\s*])([\s\S]*?[^\s*])\*/.source, // 6 italic
    /(?<!\w)_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/.source, // 7 italic
    /(!?)\[([^\]]*)\]\(\s*<?([^()\s<>]+)>?(?:\s+["'][^"']*["'])?\s*\)/.source, // 8-10 link or image
    /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/.source, // 11 timestamp
    /<((?:https?:\/\/|mailto:)[^>\s]+)>/.source, // 12 autolink
    /(https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"])/.source, // 13 bare URL
    /\[\[([^[\]\n]{3,240})\]\]/.source, // 14 cited phrase
  ].join('|'),
  'g',
);

/** Inside a link nothing is linked again, and a citation is plain text. */
interface InlineOptions extends MarkdownOptions {
  inLink?: boolean;
}

function inline(parent: Node, text: string, doc: Document, options: InlineOptions): void {
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) parent.appendChild(doc.createTextNode(text.slice(last, at)));
    last = at + match[0].length;

    if (match[2] !== undefined) {
      const code = doc.createElement('code');
      code.textContent = match[2].replace(/^ (.*) $/, '$1');
      parent.appendChild(code);
    } else if (match[3] !== undefined || match[4] !== undefined) {
      const strong = doc.createElement('strong');
      inline(strong, match[3] ?? match[4]!, doc, options);
      parent.appendChild(strong);
    } else if (match[5] !== undefined) {
      const del = doc.createElement('del');
      inline(del, match[5], doc, options);
      parent.appendChild(del);
    } else if (match[6] !== undefined || match[7] !== undefined) {
      const em = doc.createElement('em');
      inline(em, match[6] ?? match[7]!, doc, options);
      parent.appendChild(em);
    } else if (match[10] !== undefined) {
      // An image is linked, never fetched.
      const label = match[9] || (match[8] ? 'image' : match[10]);
      const a = options.inLink ? null : link(match[10], doc);
      if (a) inline(a, label, doc, { inLink: true });
      parent.appendChild(a ?? doc.createTextNode(options.inLink ? label : match[0]));
    } else if (match[11] !== undefined) {
      parent.appendChild(timestamp(match[11], doc, options));
    } else if (match[14] !== undefined) {
      parent.appendChild(citation(match[14], doc, options));
    } else {
      const url = (match[12] ?? match[13])!;
      const a = options.inLink ? null : link(url, doc);
      if (a) a.textContent = url;
      parent.appendChild(a ?? doc.createTextNode(match[0]));
    }
  }
  if (last < text.length) parent.appendChild(doc.createTextNode(text.slice(last)));
}

/** An empty link, or null for a scheme that is not http(s) or mailto (javascript:, data:, chrome:, file:...). */
function link(href: string, doc: Document): HTMLAnchorElement | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return null;
  const a = doc.createElement('a');
  a.href = url.href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.title = url.href;
  return a;
}

/** A small numbered chip; with a handler it scrolls the page to the quoted passage. The phrase is its tooltip. */
function citation(phrase: string, doc: Document, options: InlineOptions): Node {
  if (options.inLink) return doc.createTextNode(`“${phrase}”`);
  const n = options.cites ? ++options.cites.count : 1;
  const onCite = options.onCite;
  const chip = doc.createElement(onCite ? 'button' : 'span');
  chip.className = 'cite';
  chip.textContent = String(n);
  chip.title = `“${phrase}”`;
  if (onCite) {
    (chip as HTMLButtonElement).type = 'button';
    chip.setAttribute('aria-label', `Show source ${n} on the page: ${phrase}`);
    chip.addEventListener('click', () => onCite(phrase));
  }
  return chip;
}

function timestamp(text: string, doc: Document, options: InlineOptions): Node {
  if (!options.onSeek || options.inLink) return doc.createTextNode(`[${text}]`);
  const seconds = text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'ts';
  button.textContent = text;
  button.title = `Play the video from ${text}`;
  const seek = options.onSeek;
  button.addEventListener('click', () => seek(seconds));
  return button;
}
