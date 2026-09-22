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
  pressKey(key: 'Enter' | 'Tab' | 'Escape'): Promise<void>;
  /**
   * A PNG of this tab as base64, whether or not it is the one on screen, so the
   * user can be on another tab while the agent looks at its own. Null in DOM mode.
   */
  screenshot(): Promise<string | null>;
  detach(): Promise<void>;
  /** Fires once if Chrome or the user detaches the debugger while a task runs. */
  onDetached(listener: () => void): void;
}

const KEY_CODES: Record<'Enter' | 'Tab' | 'Escape', number> = { Enter: 13, Tab: 9, Escape: 27 };

/** A driver that does nothing, for runs that use page-script input. */
export const DOM_INPUT: InputDriver = {
  mode: 'dom',
  click: async () => {},
  insertText: async () => {},
  pressKey: async () => {},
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
    async pressKey(key) {
      const code = KEY_CODES[key];
      const base = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(key === 'Enter' ? { text: '\r' } : {}) });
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
