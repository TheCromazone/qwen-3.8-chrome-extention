/**
 * Everything that touches a tab. Runs in the side panel document rather than
 * the service worker: an MV3 worker is torn down after ~30s idle, which would
 * kill a long agent run mid-step.
 */
import type { ContentCommand, Focused, Located, PageAction, SettleResult, Target } from '../content/page-agent.ts';
import type { ActionResult } from '../content/actions.ts';
import type { OverlayOp } from '../content/overlay.ts';
import type { Region } from '../content/region.ts';
import type { Observation, PageContext, TranscriptCue } from './types.ts';
import { isBlockedUrl } from './safety.ts';

const CONTENT_SCRIPT = 'content/page-agent.js';

export class TabError extends Error {}

export async function activeTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new TabError('No active tab. Open a page and try again.');
  return tab;
}

/**
 * Injects the content script if it is not already there. Injection is
 * idempotent — the script guards against installing its listener twice — but a
 * ping first avoids a redundant round trip on every step.
 */
export async function ensureContentScript(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && isBlockedUrl(tab.url)) {
    throw new TabError(
      `This page (${tab.url.split(':')[0]}:) is off limits to extensions. Open a normal web page and try again.`,
    );
  }

  const alive = await send<{ ok: boolean }>(tabId, { command: 'ping' }, 4000).catch((error: unknown) => {
    // A script that is there but silent is a frozen page; injecting again would hang the same way.
    if (error instanceof PageUnresponsive) throw error;
    return null;
  });
  if (alive?.ok) return;

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT] });
  } catch (error) {
    throw new TabError(
      `Could not attach to this tab: ${error instanceof Error ? error.message : String(error)}. ` +
        `Chrome blocks extensions on its own pages and on the Web Store.`,
    );
  }
}

/** The page took no messages: a JavaScript dialog is open, or its script is stuck. */
export class PageUnresponsive extends TabError {}

/**
 * One message to the content script. A page showing alert() or confirm() runs
 * no script until the dialog is answered, so without a deadline the step would
 * wait forever. Region selection waits on the user and has none.
 */
async function send<T>(tabId: number, message: ContentCommand, timeoutMs = message.command === 'region' ? 0 : 30000): Promise<T> {
  const reply = chrome.tabs.sendMessage(tabId, message);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const response = timeoutMs
    ? await Promise.race([
        reply,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new PageUnresponsive(`The page stopped responding for ${Math.round(timeoutMs / 1000)}s; it may be showing a dialog or be busy.`)),
            timeoutMs,
          );
        }),
      ]).finally(() => clearTimeout(timer))
    : await reply;
  if (response && typeof response === 'object' && 'error' in response) {
    throw new TabError(String((response as { error: unknown }).error));
  }
  return response as T;
}

export async function readPage(tabId: number, charBudget: number, includeTranscript: boolean): Promise<PageContext> {
  await ensureContentScript(tabId);
  return send<PageContext>(tabId, { command: 'extract', charBudget, includeTranscript });
}

export async function observePage(tabId: number, textBudget = 3000): Promise<Observation> {
  await ensureContentScript(tabId);
  return send<Observation>(tabId, { command: 'observe', textBudget });
}

/** Waits for the page's DOM to stop changing before it is observed. */
export async function settlePage(tabId: number, maxMs = 5000): Promise<SettleResult> {
  await ensureContentScript(tabId);
  return send<SettleResult>(tabId, { command: 'settle', maxMs });
}

export async function performAction(tabId: number, action: PageAction): Promise<ActionResult> {
  await ensureContentScript(tabId);
  return send<ActionResult>(tabId, { command: 'act', action });
}

/** Scrolls an element into view and reports where it is, for debugger input. A number is a ref. */
export async function locateElement(tabId: number, target: number | Target, focus = false, scroll = true): Promise<Located> {
  await ensureContentScript(tabId);
  return send<Located>(tabId, { command: 'locate', target: typeof target === 'number' ? { ref: target } : target, focus, scroll });
}

/** Closes a tab the task opened. */
export async function closeTab(tabId: number): Promise<void> {
  await chrome.tabs.remove(tabId);
}

/**
 * Searches with the user's own default search engine, in this tab, and
 * returns where that landed: the engine is the user's choice, so its host is
 * one the task may use.
 */
export async function searchWeb(tabId: number, text: string): Promise<string | undefined> {
  await chrome.search.query({ text, tabId });
  await waitForLoad(tabId);
  return (await chrome.tabs.get(tabId)).url;
}

/** The element that has focus, which is where a key press lands. */
export async function focusedElement(tabId: number): Promise<Focused> {
  await ensureContentScript(tabId);
  return send<Focused>(tabId, { command: 'focused' });
}

/** Drives the in-page cursor and pill. Never throws: a page that cannot show it is not a failed action. */
export async function overlay(tabId: number, op: OverlayOp): Promise<void> {
  try {
    await ensureContentScript(tabId);
    await send(tabId, { command: 'overlay', op });
  } catch {
    /* off-limits page or a strict CSP; the action still runs */
  }
}

/** Plays the tab's video from `seconds` and brings the tab forward. */
export async function seekVideo(tabId: number, seconds: number): Promise<void> {
  await ensureContentScript(tabId);
  await send(tabId, { command: 'seek', seconds });
  await chrome.tabs.update(tabId, { active: true });
}

/** Scrolls the tab to a phrase an answer cited, highlights it, and brings the tab forward. */
export async function highlightOnPage(tabId: number, phrase: string): Promise<{ ok: boolean; detail: string }> {
  await ensureContentScript(tabId);
  await chrome.tabs.update(tabId, { active: true });
  return send<{ ok: boolean; detail: string }>(tabId, { command: 'highlight', text: phrase });
}

/**
 * Lets the user drag over part of the page, then returns that part as a base64
 * JPEG, or null if they pressed Escape. The capture is of the visible tab, so
 * the rectangle is scaled from CSS pixels to the image's own pixels.
 */
export async function captureRegion(tabId: number): Promise<string | null> {
  await ensureContentScript(tabId);
  const tab = await chrome.tabs.update(tabId, { active: true });
  const { region } = await send<{ region: Region | null }>(tabId, { command: 'region' });
  if (!region || tab?.windowId === undefined) return null;
  const shot = await captureScreenshot(tab.windowId, 'png');
  const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${shot}`)).blob());
  const scale = bitmap.width / region.viewportWidth;
  const width = Math.max(1, Math.round(region.width * scale));
  const height = Math.max(1, Math.round(region.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')!.drawImage(bitmap, Math.round(region.x * scale), Math.round(region.y * scale), width, height, 0, 0, width, height);
  return blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 }));
}

/** Any image the browser can decode, re-encoded as JPEG base64 for the model: a page image, a paste, a drop. */
export async function imageToBase64(source: Blob | string, maxSide = 1600): Promise<string> {
  const blob = typeof source === 'string' ? await (await fetch(source)).blob() : source;
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 }));
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function readTranscript(tabId: number): Promise<TranscriptCue[] | null> {
  const context = await readPage(tabId, 1, true);
  return context.transcript;
}

export async function navigateTab(tabId: number, url: string): Promise<void> {
  await chrome.tabs.update(tabId, { url });
  await waitForLoad(tabId);
}

/** Steps back one history entry, used to undo a navigation that left the task's scope. */
export async function goBack(tabId: number): Promise<void> {
  await chrome.tabs.goBack(tabId);
  await waitForLoad(tabId, 8000);
}

export async function goForward(tabId: number): Promise<void> {
  await chrome.tabs.goForward(tabId);
  await waitForLoad(tabId, 8000);
}

export async function reloadTab(tabId: number): Promise<void> {
  await chrome.tabs.reload(tabId);
  await waitForLoad(tabId);
}

/** Groups tabs under one title in the tab strip. */
export async function groupTabs(tabIds: number[], title: string): Promise<void> {
  const groupId = await chrome.tabs.group({ tabIds });
  await chrome.tabGroups.update(groupId, { title });
}

/** Bookmarks a page, or removes every bookmark of it. False when there was nothing to change. */
export async function setBookmark(url: string, title: string, on: boolean): Promise<boolean> {
  const existing = await chrome.bookmarks.search({ url });
  if (on) {
    if (existing.length) return false;
    await chrome.bookmarks.create({ url, title });
    return true;
  }
  await Promise.all(existing.map((b) => chrome.bookmarks.remove(b.id)));
  return existing.length > 0;
}

export async function openTab(url: string): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.create({ url, active: true });
  if (tab.id) await waitForLoad(tab.id);
  return tab;
}

export async function listTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ lastFocusedWindow: true });
}

export async function focusTab(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (!tab) throw new TabError(`Tab ${tabId} is gone.`);
  return tab;
}

/**
 * Resolves when the tab finishes loading, or after `timeoutMs`. A timeout is
 * not an error: plenty of pages never reach `complete` because of long-polling,
 * and the next observation will show whatever did render.
 */
export function waitForLoad(tabId: number, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      // Give client-side rendering a beat to paint after load.
      setTimeout(resolve, 350);
    };

    const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') finish();
    };

    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);

    // The load may already be finished before the listener was attached.
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === 'complete') finish();
      },
      () => finish(),
    );
  });
}

/** Captures the visible viewport as base64, for models that can see. JPEG is a fifth of the size and reads the same to a model. */
export async function captureScreenshot(windowId: number, format: 'png' | 'jpeg' = 'png'): Promise<string> {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, format === 'jpeg' ? { format, quality: 80 } : { format });
  const comma = dataUrl.indexOf(',');
  if (comma === -1) throw new TabError('Screenshot capture returned an unexpected format.');
  return dataUrl.slice(comma + 1);
}
