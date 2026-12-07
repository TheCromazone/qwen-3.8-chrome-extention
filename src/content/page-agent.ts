/**
 * Content-script entry point. Injected on demand by the service worker; answers
 * extraction, observation and action commands over chrome.runtime messaging.
 */
import { extractReadableText, getSelectionText, readableTextNear, trimToBudget } from './extract.ts';
import { accessibleName, findByText, indexInteractiveElements, inferRole, isDisabled, isSensitiveField, resolveRef } from './elements.ts';
import { fetchTranscript, isYouTubeWatchPage } from './youtube.ts';
import {
  clickRef,
  controlMedia,
  dragElement,
  findText,
  hoverElement,
  pressKey,
  reachable,
  scrollIntoView,
  scrollPage,
  scrollProgress,
  selectOption,
  takesValue,
  typeIntoRef,
  type ActionResult,
  type MediaCommand,
} from './actions.ts';
import { TITLE_MARK, applyOverlay, type OverlayOp } from './overlay.ts';
import { highlightPhrase } from './cite.ts';
import { selectRegion } from './region.ts';
import type { Observation, PageContext } from '../lib/types.ts';

export type ContentCommand =
  | { command: 'ping' }
  | { command: 'extract'; charBudget: number; includeTranscript: boolean }
  | { command: 'observe'; textBudget?: number }
  | { command: 'settle'; maxMs?: number; quietMs?: number }
  | { command: 'act'; action: PageAction }
  | { command: 'locate'; target: Target; focus?: boolean; scroll?: boolean }
  | { command: 'focused' }
  | { command: 'seek'; seconds: number }
  | { command: 'overlay'; op: OverlayOp }
  | { command: 'highlight'; text: string }
  | { command: 'region' };

/** The element a key press would land on, so Enter and Space can be gated like a submit or a click. */
export interface Focused {
  kind: 'editable' | 'control' | 'none';
  name: string;
  role: string;
}

export interface SettleResult {
  /** False when the page was still changing when the cap was hit. */
  settled: boolean;
  waitedMs: number;
}

/** Where an element is right now, for debugger input. */
export type Located =
  | {
      ok: true;
      center: { x: number; y: number };
      rect: { x: number; y: number; width: number; height: number };
      sensitive: boolean;
      /** A date, time or colour picker: typing does not reach it, it is given its value. */
      takesValue: boolean;
      /** Its centre is inside the viewport, where trusted input can reach it. */
      inView: boolean;
      /** Checked on the live node: the page may have enabled it since it was listed. */
      disabled: boolean;
      /** Something else is on top of its centre, so a click there would not reach it. */
      covered: boolean;
    }
  | { ok: false; detail: string };

/** An element by its number in the index, or by its visible text when it has none. */
export interface Target {
  ref?: number;
  text?: string;
}

export type PageAction =
  | { kind: 'click'; ref: number }
  | { kind: 'type'; ref: number; text: string; submit?: boolean }
  | { kind: 'select'; ref: number; value: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'top' | 'bottom'; amount?: number }
  | { kind: 'press'; key: string }
  | { kind: 'find'; text: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'hover'; target: Target }
  | { kind: 'drag'; from: Target; to: Target }
  | { kind: 'media'; command: MediaCommand; seconds?: number };

const MARKER = '__qwenBrowserAgentInstalled';

declare global {
  interface Window {
    [MARKER]?: boolean;
  }
}

// executeScript can run this file more than once on the same frame; a second
// listener would answer every message twice.
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage && !window[MARKER]) {
  window[MARKER] = true;
  chrome.runtime.onMessage.addListener((message: ContentCommand, _sender, sendResponse) => {
    handleCommand(message).then(sendResponse, (error: unknown) =>
      sendResponse({ error: error instanceof Error ? error.message : String(error) }),
    );
    return true; // keeps the message channel open for the async response
  });
}

/** Exported so tests can drive the same code path the message listener uses. */
export async function handleCommand(message: ContentCommand): Promise<unknown> {
  switch (message.command) {
    case 'ping':
      return { ok: true };
    case 'extract':
      return extract(message.charBudget, message.includeTranscript);
    case 'observe':
      return observe(message.textBudget ?? 3000);
    case 'settle':
      return settle(message.maxMs ?? 5000, message.quietMs ?? 300);
    case 'act':
      return act(message.action);
    case 'locate':
      return locate(message.target, message.focus ?? false, message.scroll ?? true);
    case 'focused':
      return focused();
    case 'seek': {
      // A cited [m:ss] in an answer plays the video from there.
      const video = document.querySelector('video');
      if (!video) return { ok: false };
      video.currentTime = Math.max(0, message.seconds);
      void video.play?.()?.catch(() => undefined);
      return { ok: true };
    }
    case 'overlay':
      applyOverlay(message.op);
      return { ok: true };
    case 'highlight':
      return highlightPhrase(message.text);
    case 'region':
      return { region: await selectRegion() };
    default:
      return { error: `Unknown command: ${(message as { command: string }).command}` };
  }
}

/**
 * Where an element is right now, for debugger input: scrolled into view,
 * measured, and (for typing) focused with its text selected so inserted text
 * replaces it. The sensitivity check runs on the live node, so a stale index
 * cannot route text into a password field.
 */
function locate(target: Target, focus: boolean, scroll: boolean): Located {
  const el = resolveTarget(target);
  if (!el) return { ok: false, detail: missingTarget(target) };
  if (scroll) scrollIntoView(el);
  const rect = el.getBoundingClientRect();
  if (focus) {
    (el as HTMLElement).focus?.({ preventScroll: true });
    if ('select' in el && typeof (el as HTMLInputElement).select === 'function') (el as HTMLInputElement).select();
  }
  // A label is clicked near its left edge, where the drawn box is: its middle is
  // often a link ("I agree to the terms"), and a click there follows the link.
  const center = { x: rect.left + (el.tagName === 'LABEL' ? Math.min(14, rect.width / 2) : rect.width / 2), y: rect.top + rect.height / 2 };
  const view = el.ownerDocument.defaultView;
  return {
    ok: true,
    center,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    sensitive: isSensitiveField(el),
    takesValue: takesValue(el),
    inView: center.x >= 0 && center.y >= 0 && center.x <= (view?.innerWidth ?? 0) && center.y <= (view?.innerHeight ?? 0),
    disabled: isDisabled(el),
    // An element with no box has no centre to click either (a parsed document has no boxes at all, and is left alone).
    covered:
      (rect.width * rect.height === 0 && el.ownerDocument.documentElement.getBoundingClientRect().height > 0) ||
      !reachable(el, center.x, center.y),
  };
}

function focused(): Focused {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { kind: 'none', name: '', role: '' };
  const type = (el.getAttribute('type') ?? 'text').toLowerCase();
  const editable =
    el.tagName === 'INPUT'
      ? !/^(button|submit|reset|checkbox|radio|file|image|range|color)$/.test(type)
      : el.tagName === 'TEXTAREA' || Boolean((el as HTMLElement).isContentEditable) || el.closest('[contenteditable]:not([contenteditable="false"])') !== null;
  return { kind: editable ? 'editable' : 'control', name: accessibleName(el), role: inferRole(el) };
}

async function extract(charBudget: number, includeTranscript: boolean): Promise<PageContext> {
  const raw = extractReadableText(document);
  const { text, truncated } = trimToBudget(raw, charBudget);

  let transcript = null;
  if (includeTranscript && isYouTubeWatchPage(location.href)) {
    try {
      transcript = await fetchTranscript(location.href);
    } catch {
      transcript = null; // a missing transcript is not a failed extraction
    }
  }

  return {
    url: location.href,
    title: document.title,
    text,
    selection: getSelectionText(document),
    transcript,
    truncated,
    originalLength: raw.length,
  };
}

/** Most interactive elements an observation lists. */
const ELEMENT_LIMIT = 150;

function observe(textBudget: number): Observation {
  const stats = { truncated: false };
  const elements = indexInteractiveElements(document, ELEMENT_LIMIT, stats);
  const { text } = readableTextNear(document, textBudget);
  return {
    url: location.href,
    // The overlay marks the title while the agent works; that is not the page's.
    title: document.title.startsWith(TITLE_MARK) ? document.title.slice(TITLE_MARK.length) : document.title,
    elements,
    text,
    scrollProgress: scrollProgress(),
    notice: stats.truncated
      ? `Only the ${ELEMENT_LIMIT} elements nearest the visible part of the page are listed; scroll to reach others.`
      : undefined,
  };
}

/**
 * Waits until the DOM has stopped changing: two structural fingerprints taken
 * `quietMs` apart that match. Without this the agent perceives a half-rendered
 * page and picks an element that is about to move or vanish, and the failure
 * looks like model flakiness rather than the timing bug it is.
 */
export async function settle(maxMs: number, quietMs: number): Promise<SettleResult> {
  const start = Date.now();
  let previous = fingerprint();
  while (Date.now() - start < maxMs) {
    await new Promise((resolve) => setTimeout(resolve, quietMs));
    const current = fingerprint();
    if (current === previous && document.readyState !== 'loading') {
      return { settled: true, waitedMs: Date.now() - start };
    }
    previous = current;
  }
  return { settled: false, waitedMs: Date.now() - start };
}

/**
 * A cheap structural summary of the page. Element count and text length catch
 * content arriving or leaving; attribute-only churn such as a spinner's class
 * toggling is deliberately ignored, or a busy page would never settle.
 */
function fingerprint(): string {
  const text = document.body?.textContent?.length ?? 0;
  return `${location.href}|${deepCount(document)}|${text}`;
}

/** Elements in the page including open shadow roots, where web components render late. */
function deepCount(root: Document | ShadowRoot): number {
  let count = 0;
  for (const el of root.querySelectorAll('*')) {
    count += 1;
    if (el.shadowRoot) count += deepCount(el.shadowRoot);
  }
  return count;
}

function resolveTarget(target: Target): Element | null {
  if (target.ref !== undefined) return resolveRef(target.ref);
  return target.text ? findByText(document, target.text) : null;
}

function missingTarget(target: Target): string {
  return target.ref !== undefined
    ? `No element with ref ${target.ref} on the current page. Observe it again before acting.`
    : `Nothing visible on the page shows the text "${target.text ?? ''}".`;
}

function describeTarget(target: Target): string {
  return target.ref !== undefined ? `[${target.ref}]` : `"${target.text ?? ''}"`;
}

async function act(action: PageAction): Promise<ActionResult> {
  switch (action.kind) {
    case 'click':
      return clickRef(action.ref);
    case 'type':
      return typeIntoRef(action.ref, action.text, action.submit ?? false);
    case 'select':
      return selectOption(action.ref, action.value);
    case 'scroll':
      return scrollPage(action.direction, action.amount);
    case 'press':
      return pressKey(action.key);
    case 'find':
      return findText(action.text);
    case 'wait':
      await new Promise((resolve) => setTimeout(resolve, Math.min(10000, Math.max(0, action.ms))));
      return { ok: true, detail: `Waited ${action.ms}ms.` };
    case 'hover': {
      const el = resolveTarget(action.target);
      return el ? hoverElement(el, describeTarget(action.target)) : { ok: false, detail: missingTarget(action.target) };
    }
    case 'drag': {
      const from = resolveTarget(action.from);
      const to = resolveTarget(action.to);
      if (!from) return { ok: false, detail: missingTarget(action.from) };
      if (!to) return { ok: false, detail: missingTarget(action.to) };
      return dragElement(from, to, `${describeTarget(action.from)} onto ${describeTarget(action.to)}`);
    }
    case 'media':
      return controlMedia(action.command, action.seconds);
    default:
      return { ok: false, detail: `Unknown action: ${JSON.stringify(action)}` };
  }
}

