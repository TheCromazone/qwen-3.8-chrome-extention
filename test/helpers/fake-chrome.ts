/**
 * A fake of the slice of the Chrome extension API the agent touches, backed by
 * a real jsdom page. `tabs.sendMessage` runs the actual content-script handler,
 * so an agent test exercises the whole path: tool call -> action -> observation.
 */
import { handleCommand, type ContentCommand } from '../../src/content/page-agent.ts';
import { resolveRef } from '../../src/content/elements.ts';
import { withDom, type DomHandle } from './dom.ts';

export interface FakeTab {
  id: number;
  url: string;
  title: string;
  windowId: number;
  status: string;
  active: boolean;
  /** The page this tab shows, keyed by URL. */
  html: string;
}

export interface FakeChromeOptions {
  /** URL -> HTML, so navigation can land on a different page. */
  pages: Record<string, string>;
  startUrl: string;
  /** Further tabs open in the same window, by URL. */
  extraTabs?: string[];
  screenshot?: string;
  /** Make chrome.debugger.attach reject, as when DevTools already holds the tab. */
  debuggerAttachFails?: boolean;
}

export interface FakeChrome {
  tabs: FakeTab[];
  /** Every CDP command the input driver sent, with the tab it went to. */
  debuggerCommands: Array<{ method: string; params: unknown; tabId: number }>;
  /** Whether chrome.debugger is attached to a tab right now. */
  readonly attached: boolean;
  /** The tab the debugger is attached to, or null. */
  readonly attachedTo: number | null;
  /** Simulates the user dismissing Chrome's debugging bar. */
  fireDetach: () => void;
  /** Simulates the page opening alert(), confirm() or prompt(). */
  fireDialog: (type: string, message: string) => void;
  /** Queries passed to chrome.search.query. */
  searches: string[];
  /** Tabs chrome.tabs.reload was called on. */
  reloads: number[];
  /** Tab groups made with chrome.tabs.group, titled by chrome.tabGroups.update. */
  groups: Array<{ tabIds: number[]; title: string }>;
  bookmarks: Array<{ id: string; url: string; title: string }>;
  restore: () => void;
}

/** What Chrome reports as a loaded tab's title, without mounting the page. */
function titleOf(html: string): string {
  return /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
}

export function installFakeChrome(options: FakeChromeOptions): FakeChrome {
  const tabs: FakeTab[] = [
    {
      id: 1,
      url: options.startUrl,
      title: titleOf(options.pages[options.startUrl] ?? ''),
      windowId: 10,
      status: 'complete',
      active: true,
      html: options.pages[options.startUrl] ?? '<html><body>Not found</body></html>',
    },
  ];

  let nextTabId = 2;
  let dom: DomHandle | null = null;
  let mountedTabId: number | null = null;
  const historyOf = new Map<number, string[]>();
  const forwardOf = new Map<number, string[]>();
  const reloads: number[] = [];
  const groups: Array<{ tabIds: number[]; title: string }> = [];
  const bookmarks: Array<{ id: string; url: string; title: string }> = [];
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};

  for (const url of options.extraTabs ?? []) {
    const html = options.pages[url] ?? `<html><head><title>Not found</title></head><body>No page at ${url}</body></html>`;
    tabs.push({ id: nextTabId++, url, title: titleOf(html), windowId: 10, status: 'complete', active: false, html });
  }

  /** Swaps the live jsdom document to the given tab's page. */
  const mount = (tab: FakeTab) => {
    if (mountedTabId === tab.id && dom) return;
    dom?.restore();
    dom = withDom(tab.html, tab.url);
    mountedTabId = tab.id;
    tab.title = dom.document.title;
  };

  const tabById = (id: number): FakeTab => {
    const tab = tabs.find((t) => t.id === id);
    if (!tab) throw new Error(`No tab ${id}`);
    return tab;
  };

  const navigate = (tab: FakeTab, url: string) => {
    historyOf.set(tab.id, [...(historyOf.get(tab.id) ?? []), tab.url]);
    tab.url = url;
    tab.html = options.pages[url] ?? `<html><head><title>Not found</title></head><body>No page at ${url}</body></html>`;
    tab.title = titleOf(tab.html);
    // Force a remount so the next observation sees the new document.
    if (mountedTabId === tab.id) {
      dom?.restore();
      dom = null;
      mountedTabId = null;
    }
  };

  const savedChrome = (globalThis as Record<string, unknown>).chrome;

  const debuggerCommands: Array<{ method: string; params: unknown; tabId: number }> = [];
  type DetachListener = (source: { tabId?: number }, reason: string) => void;
  type EventListener = (source: { tabId?: number }, method: string, params?: object) => void;
  const detachListeners: DetachListener[] = [];
  const eventListeners: EventListener[] = [];
  const state: { attachedTo: number | null } = { attachedTo: null };
  const searches: string[] = [];
  const listeners = <T>(list: T[]) => ({
    addListener(fn: T) {
      list.push(fn);
    },
    removeListener(fn: T) {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  });
  const emit = (method: string, params: object) => {
    for (const fn of [...eventListeners]) fn({ tabId: state.attachedTo ?? 1 }, method, params);
  };

  (globalThis as Record<string, unknown>).chrome = {
    runtime: { openOptionsPage() {}, sendMessage: async () => undefined },
    debugger: {
      async attach(target: { tabId: number }, _version: string) {
        if (options.debuggerAttachFails) throw new Error('Another debugger is already attached to the tab');
        state.attachedTo = target.tabId;
      },
      async detach() {
        state.attachedTo = null;
      },
      async sendCommand(target: { tabId: number }, method: string, params?: unknown) {
        debuggerCommands.push({ method, params: params ?? {}, tabId: target.tabId });
        if (method === 'Page.handleJavaScriptDialog') emit('Page.javascriptDialogClosed', { result: true });
        return {};
      },
      onDetach: listeners(detachListeners),
      onEvent: listeners(eventListeners),
    },
    search: {
      async query(info: { text: string; tabId: number }) {
        searches.push(info.text);
        const url = `https://search.test/search?q=${encodeURIComponent(info.text)}`;
        navigate(tabById(info.tabId), url);
      },
    },
    scripting: {
      async executeScript() {
        return [];
      },
    },
    tabGroups: {
      async update(groupId: number, props: { title: string }) {
        groups[groupId]!.title = props.title;
      },
    },
    bookmarks: {
      async search(query: { url: string }) {
        return bookmarks.filter((b) => b.url === query.url);
      },
      async create(props: { url: string; title: string }) {
        bookmarks.push({ id: String(bookmarks.length + 1), ...props });
      },
      async remove(id: string) {
        bookmarks.splice(bookmarks.findIndex((b) => b.id === id), 1);
      },
    },
    tabs: {
      async query(info: { active?: boolean }) {
        return info.active ? tabs.filter((t) => t.active) : tabs;
      },
      async get(id: number) {
        return { ...tabById(id) };
      },
      async update(id: number, props: { url?: string; active?: boolean }) {
        const tab = tabById(id);
        if (props.url) navigate(tab, props.url);
        if (props.active) {
          for (const t of tabs) t.active = t.id === id;
        }
        return { ...tab };
      },
      async remove(id: number) {
        const i = tabs.findIndex((t) => t.id === id);
        if (i >= 0) tabs.splice(i, 1);
      },
      async goBack(id: number) {
        const tab = tabById(id);
        const previous = historyOf.get(id)?.pop();
        if (!previous) return;
        forwardOf.set(id, [...(forwardOf.get(id) ?? []), tab.url]);
        tab.url = previous;
        tab.html = options.pages[previous] ?? '<html><body>Not found</body></html>';
        if (mountedTabId === id) {
          dom?.restore();
          dom = null;
          mountedTabId = null;
        }
      },
      async goForward(id: number) {
        const next = forwardOf.get(id)?.pop();
        if (!next) throw new Error('Cannot find a next page in history.');
        navigate(tabById(id), next);
      },
      async reload(id: number) {
        reloads.push(id);
      },
      async group(info: { tabIds: number[] }) {
        groups.push({ tabIds: info.tabIds, title: '' });
        return groups.length - 1;
      },
      async create(props: { url: string }) {
        const tab: FakeTab = {
          id: nextTabId++,
          url: props.url,
          title: titleOf(options.pages[props.url] ?? ''),
          windowId: 10,
          status: 'complete',
          active: true,
          html: options.pages[props.url] ?? '<html><body>Not found</body></html>',
        };
        for (const t of tabs) t.active = false;
        tabs.push(tab);
        return { ...tab };
      },
      async sendMessage(id: number, message: ContentCommand) {
        const tab = tabById(id);
        mount(tab);

        // jsdom does not follow links or run inline scripts, so resolve where a
        // click would go — an anchor's href, or a `data-nav` attribute standing
        // in for a script that sets location — and drive the navigation ourselves.
        const href =
          message.command === 'act' && message.action.kind === 'click'
            ? hrefOf(resolveRef(message.action.ref))
            : null;

        const result = await handleCommand(message);
        if (href) navigate(tab, href);
        return result;
      },
      async captureVisibleTab() {
        return `data:image/png;base64,${options.screenshot ?? 'aGk='}`;
      },
      onUpdated: {
        addListener() {},
        removeListener() {},
      },
    },
    storage: {
      sync: {
        async get() {
          return {};
        },
        async set() {},
      },
      local: {
        async get(key: string) {
          return { [key]: local[key] };
        },
        async set(values: Record<string, unknown>) {
          Object.assign(local, values);
        },
      },
      session: {
        async get(key: string) {
          return { [key]: session[key] };
        },
        async set(values: Record<string, unknown>) {
          Object.assign(session, values);
        },
        async remove(key: string) {
          delete session[key];
        },
      },
      onChanged: { addListener() {} },
    },
  };

  function hrefOf(element: Element | null): string | null {
    const href = element?.getAttribute('href') ?? element?.getAttribute('data-nav');
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return null;
    try {
      return new URL(href, tabById(mountedTabId ?? 1).url).toString();
    } catch {
      return null;
    }
  }

  return {
    tabs,
    debuggerCommands,
    searches,
    reloads,
    groups,
    bookmarks,
    get attached() {
      return state.attachedTo !== null;
    },
    get attachedTo() {
      return state.attachedTo;
    },
    fireDetach() {
      const tabId = state.attachedTo ?? 1;
      state.attachedTo = null;
      for (const fn of [...detachListeners]) fn({ tabId }, 'canceled_by_user');
    },
    fireDialog(type, message) {
      emit('Page.javascriptDialogOpening', { type, message, url: '' });
    },
    restore() {
      dom?.restore();
      (globalThis as Record<string, unknown>).chrome = savedChrome;
    },
  };
}
