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
  /* The pill: a frosted capsule with a thin light travelling around its edge while the agent works. */
  .pill { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); pointer-events: auto; cursor: pointer;
    isolation: isolate; overflow: hidden; display: inline-flex; align-items: center; gap: 9px; padding: 9px 16px 9px 12px;
    border-radius: 999px; border: 0; color: #f4f4f6; background: transparent;
    font: 500 12.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; letter-spacing: .01em;
    box-shadow: 0 12px 32px rgba(0,0,0,.28), 0 1px 2px rgba(0,0,0,.25);
    animation: pill-in 380ms cubic-bezier(.2,.8,.2,1) both; transition: transform 220ms cubic-bezier(.2,.8,.2,1); }
  .pill::before { content: ''; position: absolute; inset: -70%; z-index: -2;
    background: conic-gradient(from 0deg, rgba(255,255,255,.10) 0 62%, rgba(178,190,255,.95) 78%, rgba(255,255,255,.10) 90% 100%);
    animation: pill-orbit 3.2s linear infinite; }
  .pill::after { content: ''; position: absolute; inset: 1px; z-index: -1; border-radius: 999px;
    background: rgba(22, 22, 27, .78); backdrop-filter: blur(16px) saturate(150%); -webkit-backdrop-filter: blur(16px) saturate(150%);
    box-shadow: inset 0 1px 0 rgba(255,255,255,.08); }
  .pill:hover { transform: translateX(-50%) translateY(-1px); }
  .pill:active { transform: translateX(-50%) translateY(0) scale(.99); }
  .pill .mark { width: 16px; height: 16px; display: grid; place-items: center; color: #b2beff; }
  .pill .mark svg { width: 14px; height: 14px; }
  .pill.is-paused::before { animation-play-state: paused; opacity: .35; }
  .pill.is-paused .mark { color: #f0b429; }
  @keyframes pill-orbit { to { transform: rotate(360deg); } }
  @keyframes pill-in { from { opacity: 0; transform: translateX(-50%) translateY(-10px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }
  @media (prefers-reduced-motion: reduce) { .cursor, .highlight, .pill { transition: none; animation: none; } .ring.is-pulsing, .caret.is-on, .pill::before { animation: none; } }
`;

const ARROW =
  '<svg viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg"><path d="M2 2 L2 20 L7 15 L11 24 L14 22.5 L10 14 L17 14 Z" fill="#fff" stroke="#1b1b1f" stroke-width="1.5" stroke-linejoin="round"/></svg>';

/** A four-point sparkle, the mark on the pill. */
const SPARKLE =
  '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M8 1 C8.6 5 11 7.4 15 8 C11 8.6 8.6 11 8 15 C7.4 11 5 8.6 1 8 C5 7.4 7.4 5 8 1 Z" fill="currentColor"/></svg>';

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
  pill.title = 'Pause the agent and take control of this page (Esc)';
  const mark = document.createElement('span');
  mark.className = 'mark';
  mark.innerHTML = SPARKLE;
  const pillText = document.createElement('span');
  pillText.textContent = 'Take over task';
  pill.append(mark, pillText);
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
      p.pillText.textContent = op.on ? 'Paused · you are in control' : 'Take over task';
      break;
  }
}
