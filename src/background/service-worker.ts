/**
 * The service worker is deliberately thin. An MV3 worker is torn down after
 * roughly 30 seconds idle, so nothing long-running lives here — the agent loop
 * runs in the side panel document instead. This opens the panel, offers the
 * right-click entries, and shows task status on the toolbar icon.
 */

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => {
    console.error('Could not set side panel behaviour', error);
  });
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'qwen-selection', title: 'Ask Qwen about "%s"', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'qwen-page', title: 'Summarize this page with Qwen', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'qwen-image', title: 'Ask Qwen about this image', contexts: ['image'] });
  });
});

/**
 * Right-click entry points. The panel is opened inside the click (Chrome only
 * allows that during a user gesture) and picks the prompt up from session
 * storage; the panel always runs it as a question, never through the router,
 * because selected text is page content and must not be able to start a task.
 * An image is only attached; the user says what to ask about it.
 */
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.windowId === undefined) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => undefined);
  const at = Date.now();
  if (info.menuItemId === 'qwen-image' && info.srcUrl) {
    void chrome.storage.session.set({ pendingPrompt: { imageUrl: info.srcUrl, windowId: tab.windowId, at } });
    return;
  }
  const selection = (info.selectionText ?? '').trim().slice(0, 2000);
  const prompt = info.menuItemId === 'qwen-selection' && selection ? `Explain this: "${selection}"` : 'Summarize this page';
  void chrome.storage.session.set({ pendingPrompt: { prompt, windowId: tab.windowId, at } });
});

/**
 * "q <message>" in the address bar, like typing @gemini there. The text is the
 * user's own, so the panel routes it like anything typed into it. The panel
 * must be opened inside the event, before any await, so the window comes from
 * focus tracking rather than a lookup.
 */
let focusedWindow: number | undefined;
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE) focusedWindow = id;
});
void chrome.windows.getLastFocused().then((w) => (focusedWindow ??= w.id), () => undefined);

chrome.omnibox.setDefaultSuggestion({ description: 'Ask Qwen: %s' });
chrome.omnibox.onInputEntered.addListener((text) => {
  const prompt = text.trim();
  if (!prompt) return;
  const store = (windowId: number) =>
    void chrome.storage.session.set({ pendingPrompt: { prompt, mode: 'auto', windowId, at: Date.now() } });
  if (focusedWindow !== undefined) {
    chrome.sidePanel.open({ windowId: focusedWindow }).catch(() => undefined);
    store(focusedWindow);
    return;
  }
  // A worker that just woke for this event has no focus yet: the prompt waits for the panel.
  void chrome.windows.getLastFocused().then((w) => w.id !== undefined && store(w.id));
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId === undefined) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch((error) => {
    console.error('Could not open side panel', error);
  });
});

/**
 * Task status on the toolbar icon and, at the moments that need the user, a
 * toast. The panel posts these; the worker only has to be alive to receive
 * a message, which Chrome guarantees.
 */
type Status = 'idle' | 'running' | 'waiting' | 'done' | 'stopped';
const BADGE: Record<Status, { text: string; color: string }> = {
  idle: { text: '', color: '#3b5bdb' },
  running: { text: '…', color: '#3b5bdb' },
  waiting: { text: '!', color: '#f0b429' },
  done: { text: '✓', color: '#146c2e' },
  stopped: { text: '', color: '#3b5bdb' },
};
let clearTimer: ReturnType<typeof setTimeout> | undefined;

chrome.runtime.onMessage.addListener((message: { type?: string; status?: Status; title?: string; tabId?: number }) => {
  if (message?.type !== 'qwen-status' || !message.status) return;
  const badge = BADGE[message.status];
  // With a tabId the badge marks the tab the agent is working in, and only that one.
  const scope = message.tabId !== undefined ? { tabId: message.tabId } : {};
  void chrome.action.setBadgeBackgroundColor({ color: badge.color, ...scope });
  void chrome.action.setBadgeText({ text: badge.text, ...scope });
  clearTimeout(clearTimer);
  if (message.status === 'done') clearTimer = setTimeout(() => void chrome.action.setBadgeText({ text: '', ...scope }), 10_000);

  if (message.status === 'waiting' || message.status === 'done') {
    const title = (message.title ?? '').slice(0, 60) || 'Qwen task';
    chrome.notifications.create(
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title,
        message: message.status === 'waiting' ? 'Waiting for your help' : 'Done',
        silent: true,
      },
      () => void chrome.runtime.lastError, // a blocked notification is not an error worth logging
    );
  }
});
