/**
 * The agent's presence in the page: a cursor that glides to each target and a
 * highlight around it, plus a sparkle on the tab title. Everything lives in a
 * closed shadow root on one host element, so no site's CSS reaches it, and
 * the host is pointer-events: none so it never eats a click. Escape hands the
 * page back to the user; the buttons for that live in the side panel.
 */

export type OverlayOp =
  | { kind: 'show' }
  | { kind: 'move'; x: number; y: number; width?: number; height?: number }
  | { kind: 'pulse' }
  | { kind: 'typing'; on: boolean }
  | { kind: 'paused'; on: boolean }
  | { kind: 'hide' };

const HOST_TAG = 'qwen-agent-overlay';

const STYLE = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 13px/1.2 system-ui, sans-serif; }
  .cursor { position: fixed; left: 0; top: 0; width: 22px; height: 26px; transform: translate(-100px, -100px);
    transition: transform 350ms cubic-bezier(.2,.8,.2,1); filter: drop-shadow(0 1px 2px rgba(0,0,0,.45)); }
  .cursor svg { width: 100%; height: 100%; }
  .ring { position: fixed; left: 0; top: 0; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-radius: 50%;
    border: 2px solid #3b5bdb; opacity: 0; transform: scale(.4); }
  .ring.is-pulsing { animation: pulse 320ms ease-out; }
  @keyframes pulse { 0% { opacity: .9; transform: scale(.4); } 100% { opacity: 0; transform: scale(1.6); } }
  .highlight { position: fixed; border: 2px solid #3b5bdb; border-radius: 6px; box-shadow: 0 0 0 4px rgba(59,91,219,.18);
    opacity: 0; transition: all 250ms ease; }
  .highlight.is-on { opacity: 1; }
  .caret { position: fixed; width: 2px; height: 16px; background: #3b5bdb; opacity: 0; }
  .caret.is-on { animation: blink 900ms steps(2) infinite; }
  @keyframes blink { 50% { opacity: 1; } }
  :host(.is-paused) .cursor, :host(.is-paused) .highlight { opacity: .35; }
  @media (prefers-reduced-motion: reduce) { .cursor, .highlight { transition: none; } .ring.is-pulsing, .caret.is-on { animation: none; } }
`;

const ARROW =
  '<svg viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg"><path d="M2 2 L2 20 L7 15 L11 24 L14 22.5 L10 14 L17 14 Z" fill="#fff" stroke="#1b1b1f" stroke-width="1.5" stroke-linejoin="round"/></svg>';

interface Parts {
  host: HTMLElement;
  cursor: HTMLElement;
  ring: HTMLElement;
  highlight: HTMLElement;
  caret: HTMLElement;
}

let parts: Parts | null = null;

/** The tab-strip marker: the title gets a sparkle while the agent works here. */
export const TITLE_MARK = '✦ ';
let markedTitle: string | null = null;

function markTitle(): void {
  if (markedTitle !== null || document.title.startsWith(TITLE_MARK)) return;
  markedTitle = document.title;
  document.title = `${TITLE_MARK}${document.title}`;
}

function unmarkTitle(): void {
  if (markedTitle === null) return;
  if (document.title === `${TITLE_MARK}${markedTitle}`) document.title = markedTitle;
  markedTitle = null;
}

function mount(): Parts {
  if (parts?.host.isConnected) return parts;
  const host = document.createElement(HOST_TAG);
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = STYLE;

  const cursor = document.createElement('div');
  cursor.className = 'cursor';
  cursor.innerHTML = ARROW;
  const ring = document.createElement('div');
  ring.className = 'ring';
  const highlight = document.createElement('div');
  highlight.className = 'highlight';
  const caret = document.createElement('div');
  caret.className = 'caret';

  root.append(style, highlight, ring, caret, cursor);
  document.documentElement.append(host);
  document.addEventListener('keydown', onKey, true);
  parts = { host, cursor, ring, highlight, caret };
  return parts;
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && parts?.host.isConnected) takeover();
}

function takeover(): void {
  try {
    void chrome.runtime.sendMessage({ type: 'qwen-takeover' });
  } catch {
    /* the extension context is gone; nothing to tell */
  }
}

export function applyOverlay(op: OverlayOp): void {
  if (op.kind === 'hide') {
    parts?.host.remove();
    document.removeEventListener('keydown', onKey, true);
    parts = null;
    unmarkTitle();
    return;
  }
  const p = mount();
  markTitle();
  switch (op.kind) {
    case 'show':
      break;
    case 'move': {
      p.cursor.style.transform = `translate(${op.x}px, ${op.y}px)`;
      p.ring.style.left = `${op.x}px`;
      p.ring.style.top = `${op.y}px`;
      p.caret.style.left = `${op.x}px`;
      p.caret.style.top = `${op.y - 8}px`;
      if (op.width && op.height) {
        p.highlight.style.left = `${op.x - op.width / 2 - 3}px`;
        p.highlight.style.top = `${op.y - op.height / 2 - 3}px`;
        p.highlight.style.width = `${op.width + 6}px`;
        p.highlight.style.height = `${op.height + 6}px`;
        p.highlight.classList.add('is-on');
      } else {
        p.highlight.classList.remove('is-on');
      }
      break;
    }
    case 'pulse':
      p.ring.classList.remove('is-pulsing');
      void p.ring.offsetWidth; // restart the animation
      p.ring.classList.add('is-pulsing');
      break;
    case 'typing':
      p.caret.classList.toggle('is-on', op.on);
      break;
    case 'paused':
      p.host.classList.toggle('is-paused', op.on);
      break;
  }
}
