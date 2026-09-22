/**
 * Trusted input through the DevTools protocol. A click dispatched from a
 * content script is `isTrusted: false` and plenty of sites ignore it; a click
 * delivered by chrome.debugger is indistinguishable from the user's. The price
 * is Chrome's "started debugging this browser" bar while a task runs.
 *
 * When the tab cannot be attached the driver reports `mode: 'dom'` and does
 * nothing; the agent then uses the content-script actions as before.
 */

export interface InputDriver {
  mode: 'debugger' | 'dom';
  click(x: number, y: number): Promise<void>;
  insertText(text: string): Promise<void>;
  /** A trusted key press. False for a key this driver has no code for; the caller falls back to page-script events. */
  pressKey(key: string): Promise<boolean>;
  /** Selects everything in the focused field, so the next insertText replaces it. */
  selectAll(): Promise<void>;
  /**
   * A PNG of this tab as base64, whether or not it is the one on screen, so the
   * user can be on another tab while the agent looks at its own. Null in DOM mode.
   */
  screenshot(): Promise<string | null>;
  detach(): Promise<void>;
  /** Fires once if Chrome or the user detaches the debugger while a task runs. */
  onDetached(listener: () => void): void;
}

/**
 * Windows virtual key codes for the keys a browsing task presses. Arrow keys
 * and Enter are how a suggestion list is driven, and a site only acts on them
 * when they are trusted.
 */
const KEY_CODES: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

/** What models write for a key, mapped to the DOM key name. */
const KEY_ALIASES: Record<string, string> = {
  return: 'Enter', esc: 'Escape', space: ' ', spacebar: ' ', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft',
  right: 'ArrowRight', del: 'Delete', pgup: 'PageUp', pgdn: 'PageDown',
};

export function normalizeKey(key: string): string {
  const trimmed = key.trim();
  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  return Object.keys(KEY_CODES).find((name) => name.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
}

/** A driver that does nothing, for runs that use page-script input. */
export const DOM_INPUT: InputDriver = {
  mode: 'dom',
  click: async () => {},
  insertText: async () => {},
  pressKey: async () => false,
  selectAll: async () => {},
  screenshot: async () => null,
  detach: async () => {},
  onDetached: () => {},
};

export async function attachInputDriver(tabId: number): Promise<InputDriver> {
  const target = { tabId };
  const listeners: Array<() => void> = [];
  let mode: InputDriver['mode'] = 'debugger';

  const onDetach = (source: { tabId?: number }) => {
    if (source.tabId !== tabId || mode === 'dom') return;
    mode = 'dom';
    chrome.debugger.onDetach.removeListener(onDetach);
    for (const fn of listeners) fn();
  };

  try {
    await chrome.debugger.attach(target, '1.3');
    chrome.debugger.onDetach.addListener(onDetach);
  } catch {
    mode = 'dom';
  }

  const send = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (mode === 'dom') return undefined;
    return chrome.debugger.sendCommand(target, method, params);
  };

  return {
    get mode() {
      return mode;
    },
    async click(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    async insertText(text) {
      await send('Input.insertText', { text });
    },
    async pressKey(name) {
      const key = normalizeKey(name);
      const code = KEY_CODES[key];
      if (code === undefined || mode === 'dom') return false;
      const base = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
      const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
      // keyDown with text is what makes Enter submit and Space toggle; rawKeyDown is a bare key.
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      return true;
    },
    async selectAll() {
      // The editing command does the selecting; the modifier makes the page's
      // own key handlers (rich editors) see the shortcut they expect.
      const modifiers = /mac/i.test(globalThis.navigator?.platform ?? '') ? 4 : 2;
      const base = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers, commands: ['selectAll'] };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    },
    async screenshot() {
      const result = (await send('Page.captureScreenshot', { format: 'png' })) as { data?: unknown } | undefined;
      return typeof result?.data === 'string' && result.data ? result.data : null;
    },
    async detach() {
      if (mode === 'dom') return;
      mode = 'dom';
      chrome.debugger.onDetach.removeListener(onDetach);
      await chrome.debugger.detach(target).catch(() => undefined);
    },
    onDetached(listener) {
      listeners.push(listener);
    },
  };
}
