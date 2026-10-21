/**
 * Trusted input through the DevTools protocol. A click dispatched from a
 * content script is `isTrusted: false` and plenty of sites ignore it; a click
 * delivered by chrome.debugger is indistinguishable from the user's. The price
 * is Chrome's "started debugging this browser" bar while a task runs.
 *
 * When the tab cannot be attached the driver reports `mode: 'dom'` and does
 * nothing; the agent then uses the content-script actions as before.
 */

export interface PageDialog {
  type: string;
  message: string;
  defaultPrompt?: string;
}

export interface InputDriver {
  mode: 'debugger' | 'dom';
  click(x: number, y: number): Promise<void>;
  insertText(text: string): Promise<void>;
  /** A trusted key press. False for a key this driver has no code for; the caller falls back to page-script events. */
  pressKey(key: string): Promise<boolean>;
  /** Selects everything in the focused field, so the next insertText replaces it. */
  selectAll(): Promise<void>;
  /** Moves the mouse onto a point without pressing. False in DOM mode; the caller uses page-script events. */
  hover(x: number, y: number): Promise<boolean>;
  /** Presses at one point, moves, and releases at another; HTML5 drag and drop included. False in DOM mode. */
  drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<boolean>;
  /** Moves the driver to another tab, for a task that opened or switched to one. */
  retarget(tabId: number): Promise<void>;
  /** The JavaScript dialog the page has open, if any. Always null in DOM mode. */
  dialog(): PageDialog | null;
  /** Presses OK (accept) or Cancel on the open dialog, typing `text` into a prompt first. False when none is open. */
  answerDialog(accept: boolean, text?: string): Promise<boolean>;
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
  hover: async () => false,
  drag: async () => false,
  retarget: async () => {},
  dialog: () => null,
  answerDialog: async () => false,
  screenshot: async () => null,
  detach: async () => {},
  onDetached: () => {},
};

export async function attachInputDriver(tabId: number): Promise<InputDriver> {
  const target = { tabId };
  const listeners: Array<() => void> = [];
  let mode: InputDriver['mode'] = 'debugger';

  const onDetach = (source: { tabId?: number }) => {
    if (source.tabId !== target.tabId || mode === 'dom') return;
    mode = 'dom';
    chrome.debugger.onDetach.removeListener(onDetach);
    for (const fn of listeners) fn();
  };

  /** The alert, confirm or prompt the page has open; nothing on it runs until it is answered. */
  let openDialog: PageDialog | null = null;
  let wakeOnDialog: Array<() => void> = [];
  const onEvent = (source: { tabId?: number }, method: string, params?: object) => {
    if (source.tabId !== target.tabId) return;
    if (method === 'Page.javascriptDialogOpening') {
      const p = params as { type?: string; message?: string; defaultPrompt?: string };
      openDialog = { type: p.type ?? 'alert', message: p.message ?? '', defaultPrompt: p.defaultPrompt };
      for (const wake of wakeOnDialog) wake();
      wakeOnDialog = [];
    } else if (method === 'Page.javascriptDialogClosed') {
      openDialog = null;
    }
  };

  const attach = async () => {
    try {
      await chrome.debugger.attach(target, '1.3');
      chrome.debugger.onDetach.addListener(onDetach);
      chrome.debugger.onEvent.addListener(onEvent);
      mode = 'debugger';
      // The Page domain is what reports dialogs.
      await chrome.debugger.sendCommand(target, 'Page.enable', {}).catch(() => undefined);
    } catch {
      mode = 'dom';
    }
  };
  await attach();

  const send = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (mode === 'dom') return undefined;
    // An input event that opens a dialog does not complete until the dialog
    // closes; the step returns as soon as it opens, so the model can answer it.
    if (method.startsWith('Input.')) {
      if (openDialog) return undefined;
      let wake = () => {};
      const opened = new Promise<undefined>((resolve) => (wake = () => resolve(undefined)));
      wakeOnDialog.push(wake);
      try {
        return await Promise.race([chrome.debugger.sendCommand(target, method, params), opened]);
      } finally {
        wakeOnDialog = wakeOnDialog.filter((w) => w !== wake);
      }
    }
    return chrome.debugger.sendCommand(target, method, params);
  };
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
    send('Input.dispatchMouseEvent', { type, x, y, ...extra });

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
    async hover(x, y) {
      if (mode === 'dom') return false;
      await mouse('mouseMoved', x, y);
      return true;
    },
    async drag(from, to) {
      if (mode === 'dom') return false;
      // An HTML5 drag never starts from synthetic mouse events alone; Chrome
      // hands the drag to us instead, and it is dropped with drag events.
      let data: unknown = null;
      const onEvent = (source: { tabId?: number }, method: string, params?: object) => {
        if (source.tabId === target.tabId && method === 'Input.dragIntercepted') data = (params as { data?: unknown })?.data;
      };
      chrome.debugger.onEvent.addListener(onEvent);
      await send('Input.setInterceptDrags', { enabled: true }).catch(() => undefined);
      try {
        await mouse('mouseMoved', from.x, from.y);
        await mouse('mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1 });
        const steps = 10;
        for (let i = 1; i <= steps; i++) {
          const x = from.x + ((to.x - from.x) * i) / steps;
          const y = from.y + ((to.y - from.y) * i) / steps;
          await mouse('mouseMoved', x, y, { button: 'left', buttons: 1 });
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        if (data) {
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await send('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
          }
        }
        await mouse('mouseReleased', to.x, to.y, { button: 'left', buttons: 0, clickCount: 1 });
      } finally {
        await send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
        chrome.debugger.onEvent.removeListener(onEvent);
      }
      return true;
    },
    async retarget(next) {
      // Same tab: only worth another try when the first attach failed, as it
      // does on a new-tab page the task has since navigated away from.
      if (next === target.tabId && mode === 'debugger') return;
      if (mode === 'debugger') {
        chrome.debugger.onDetach.removeListener(onDetach);
        chrome.debugger.onEvent.removeListener(onEvent);
        await chrome.debugger.detach(target).catch(() => undefined);
      }
      target.tabId = next;
      openDialog = null;
      await attach();
    },
    dialog: () => openDialog,
    async answerDialog(accept, text) {
      if (mode === 'dom' || !openDialog) return false;
      await chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: text } : {}) });
      openDialog = null;
      return true;
    },
    async screenshot() {
      const result = (await send('Page.captureScreenshot', { format: 'png' })) as { data?: unknown } | undefined;
      return typeof result?.data === 'string' && result.data ? result.data : null;
    },
    async detach() {
      if (mode === 'dom') return;
      mode = 'dom';
      chrome.debugger.onDetach.removeListener(onDetach);
      chrome.debugger.onEvent.removeListener(onEvent);
      await chrome.debugger.detach(target).catch(() => undefined);
    },
    onDetached(listener) {
      listeners.push(listener);
    },
  };
}
