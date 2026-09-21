/**
 * The agent's presence in the page: a cursor that glides to each target, a
 * highlight around it, and a "Take over task" pill. Everything lives in a
 * closed shadow root on one host element, so no site's CSS reaches it, and
 * the host is pointer-events: none so it never eats a click — except the pill.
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
  .pill { position: fixed; top: 10px; left: 50%; transform: translateX(-50%); pointer-events: auto; cursor: pointer;
    display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 999px; border: 1px solid rgba(255,255,255,.15);
    background: #1b1b1f; color: #fff; font: 13px/1.2 system-ui, sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.35);
    transition: transform 200ms ease, opacity 200ms ease; }
  .pill:hover { transform: translateX(-50%) scale(1.03); }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #7b92ff; animation: breathe 1.4s ease-in-out infinite; }
  .pill.is-paused .dot { background: #f0b429; animation: none; }
  @keyframes breathe { 0%,100% { opacity: .4; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .cursor, .highlight, .pill { transition: none; } .ring.is-pulsing, .caret.is-on, .pill .dot { animation: none; } }
`;

const ARROW =
  '<svg viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg"><path d="M2 2 L2 20 L7 15 L11 24 L14 22.5 L10 14 L17 14 Z" fill="#fff" stroke="#1b1b1f" stroke-width="1.5" stroke-linejoin="round"/></svg>';

interface Parts {
  host: HTMLElement;
  cursor: HTMLElement;
  ring: HTMLElement;
  highlight: HTMLElement;
  caret: HTMLElement;
  pill: HTMLElement;
  pillText: HTMLElement;
}

let parts: Parts | null = null;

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
  const pill = document.createElement('button');
  pill.className = 'pill';
  pill.type = 'button';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const pillText = document.createElement('span');
  pillText.textContent = 'Take over task';
  pill.append(dot, pillText);
  pill.addEventListener('click', takeover);

  root.append(style, highlight, ring, caret, cursor, pill);
  document.documentElement.append(host);
  document.addEventListener('keydown', onKey, true);
  parts = { host, cursor, ring, highlight, caret, pill, pillText };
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
    return;
  }
  const p = mount();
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
      p.pill.classList.toggle('is-paused', op.on);
      p.pillText.textContent = op.on ? 'Paused — you are in control' : 'Take over task';
      break;
  }
}
