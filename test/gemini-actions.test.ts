/**
 * The actions Gemini in Chrome's actor and AiOverlayTools have that the agent
 * lacked: following a search result, asking the user mid-task, notes that
 * outlive trimming, trusted input that follows the agent across tabs, hover,
 * drag, JavaScript dialogs, closing its own tabs and searching the web.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, type AgentRunOptions } from '../src/lib/agent.ts';
import { compactMessages } from '../src/lib/context.ts';
import { isSearchResultsPage } from '../src/lib/safety.ts';
import { findByText } from '../src/content/elements.ts';
import { dragElement, hoverElement } from '../src/content/actions.ts';
import { DEFAULT_SETTINGS, type AgentStep, type ChatMessage, type ModelCapabilities } from '../src/lib/types.ts';
import { installFakeChrome, type FakeChrome } from './helpers/fake-chrome.ts';
import { startMockOllama, type MockOllama } from './helpers/mock-ollama.ts';
import { withDom } from './helpers/dom.ts';
import { present } from './helpers/present.ts';

const CAPABLE: ModelCapabilities = {
  model: 'qwen3.8:27b',
  vision: false,
  tools: true,
  thinking: false,
  raw: ['completion', 'tools'],
  contextLength: 262144,
  parameterSize: '27B',
};

const pad = `<p>${'Some ordinary page prose to make this the main content. '.repeat(10)}</p>`;
const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${pad}${body}</main></body></html>`;

const PAGES = {
  'https://duckduckgo.com/?q=ollama': page('ollama at DuckDuckGo', '<a href="https://github.com/ollama/ollama">ollama/ollama on GitHub</a>'),
  'https://shop.test/': page('Shop', '<a href="https://github.com/ollama/ollama">Our code</a><a href="/next">Next</a>'),
  'https://shop.test/next': page('Next', '<button onclick="confirm(\'Leave?\')">Leave</button>'),
  'https://github.com/ollama/ollama': page('ollama/ollama', '<p>MIT License</p><a href="/x">x</a>'),
  'https://wiki.test/': page('Wiki', '<a href="/a">A</a>'),
  'https://wiki.test/k2': page('K2', '<button>Edit</button>'),
};

const call = (name: string, args: Record<string, unknown> = {}) => ({ function: { name, arguments: args } });

let chrome: FakeChrome | null = null;
let mock: MockOllama | null = null;
afterEach(async () => {
  chrome?.restore();
  chrome = null;
  await mock?.close();
  mock = null;
});

function runOptions(task: string, overrides: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    task,
    tabId: 1,
    settings: { ...DEFAULT_SETTINGS, ollamaUrl: present(mock, 'mock').url },
    capabilities: CAPABLE,
    signal: new AbortController().signal,
    ...overrides,
  };
}

const toolResults = (m: MockOllama) => m.requests.at(-1)!.messages.filter((x) => x.role === 'tool').map((x) => x.content);

describe('search results', () => {
  test('recognises the engines people use, and nothing else', () => {
    assert.ok(isSearchResultsPage('https://duckduckgo.com/?q=ollama&t=h_'));
    assert.ok(isSearchResultsPage('https://www.google.com/search?q=x'));
    assert.ok(isSearchResultsPage('https://www.bing.com/search?q=x'));
    assert.ok(!isSearchResultsPage('https://duckduckgo.com/'));
    assert.ok(!isSearchResultsPage('https://google.com.evil.test/search?q=x'));
    assert.ok(!isSearchResultsPage('https://shop.test/search?q=kettle'));
  });

  test('a result on another site is put to the user, not refused', async () => {
    mock = await startMockOllama({ script: [{ toolCalls: [call('click', { ref: 1 })] }, { toolCalls: [call('finish', { summary: 'MIT' })] }] });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://duckduckgo.com/?q=ollama' });
    const asked: string[] = [];
    await runAgent(runOptions('find the license of the ollama repo'), {
      onStep: () => {},
      requestConfirmation: async (reason) => (asked.push(reason), true),
    });
    assert.deepEqual(asked, ['open github.com']);
    assert.equal(chrome.tabs[0]?.url, 'https://github.com/ollama/ollama');
  });

  test('the same link on an ordinary page is still refused without asking', async () => {
    mock = await startMockOllama({ script: [{ toolCalls: [call('click', { ref: 1 })] }, { toolCalls: [call('finish', { summary: 'no' })] }] });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    await runAgent(runOptions('look around'), {
      onStep: () => {},
      requestConfirmation: async () => {
        throw new Error('a page-supplied site must not prompt');
      },
    });
    assert.equal(chrome.tabs[0]?.url, 'https://shop.test/');
  });
});

describe('asking the user mid-task', () => {
  test('the question reaches the user and the answer reaches the model; a site named in it joins the task', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('ask_user', { question: 'Which wiki?' })] },
        { toolCalls: [call('navigate', { url: 'https://wiki.test/k2' })] },
        { toolCalls: [call('finish', { summary: 'done' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    const questions: string[] = [];
    const result = await runAgent(runOptions('look it up'), {
      onStep: () => {},
      requestConfirmation: async () => {
        throw new Error('a site the user named must not prompt');
      },
      askUser: async (q) => (questions.push(q), 'use wiki.test'),
    });
    assert.deepEqual(questions, ['Which wiki?']);
    assert.match(toolResults(mock)[0]!, /The user answered: use wiki\.test/);
    assert.equal(chrome.tabs[0]?.url, 'https://wiki.test/k2');
    assert.equal(result.summary, 'done');
    assert.ok(mock.requests[0]!.tools?.some((t) => t.function.name === 'ask_user'));
  });

  test('without someone to ask, the tool is not offered', async () => {
    mock = await startMockOllama({ script: [{ toolCalls: [call('finish', { summary: 'ok' })] }] });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    await runAgent(runOptions('x'), { onStep: () => {}, requestConfirmation: async () => false });
    assert.ok(!mock.requests[0]!.tools?.some((t) => t.function.name === 'ask_user'));
  });
});

describe('notes', () => {
  test('are acknowledged distinctly, so writing several is not taken for being stuck', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('note', { text: 'kettle $54' })] },
        { toolCalls: [call('note', { text: 'pan $38' })] },
        { toolCalls: [call('note', { text: 'lamp $89' })] },
        { toolCalls: [call('finish', { summary: '$181' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    const result = await runAgent(runOptions('add up prices'), { onStep: () => {}, requestConfirmation: async () => false });
    assert.equal(result.summary, '$181');
    assert.deepEqual(toolResults(mock), ['Noted (1 so far).', 'Noted (2 so far).', 'Noted (3 so far).']);
  });

  test('survive the trimming that cuts old observations down', () => {
    const big = 'x'.repeat(20000);
    const messages: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'task' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'note', arguments: { text: 'kettle $54' } } }] },
      { role: 'tool', content: `Page now: Kettle\n${big}` },
      { role: 'tool', content: `Page now: Pan\n${big}` },
      { role: 'tool', content: `Page now: Lamp\n${big}` },
      { role: 'tool', content: `Page now: Chair\n${big}` },
    ];
    const trimmed = compactMessages(messages, 8000);
    assert.ok(JSON.stringify(trimmed).includes('kettle $54'));
    assert.ok(trimmed.some((m) => m.content.includes('[earlier observation trimmed')));
  });
});

describe('tabs', () => {
  test('trusted input follows the agent into a tab it opened', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('open_tab', { url: 'https://shop.test/next' })] },
        { toolCalls: [call('click', { ref: 1 })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    await runAgent(runOptions('next', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => true });
    const clicks = chrome.debuggerCommands.filter((c) => c.method === 'Input.dispatchMouseEvent');
    assert.ok(clicks.length >= 3);
    assert.ok(clicks.every((c) => c.tabId !== 1), 'the click went to the new tab, not the one the task started on');
  });

  test("closes its own tabs freely and the user's only when they agree", async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('close_tab')] },
        { toolCalls: [call('open_tab', { url: 'https://shop.test/next' })] },
        { toolCalls: [call('close_tab')] },
        { toolCalls: [call('close_tab', { index: 1 })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/', extraTabs: ['https://wiki.test/'] });
    const asked: string[] = [];
    // Declines the first ask (the start tab), allows the second (the wiki tab).
    const requestConfirmation = async (reason: string) => asked.push(reason) > 1;
    await runAgent(runOptions('tidy up'), { onStep: () => {}, requestConfirmation });
    const [refused, , closed, other] = toolResults(mock);
    assert.match(refused!, /did not agree to close that tab/);
    assert.match(closed!, /Closed the tab and went back/);
    assert.match(other!, /Closed the tab "Wiki"/);
    assert.equal(asked.length, 2, 'the tab the task opened closed without asking');
    assert.match(asked[1]!, /Closing "Wiki", a tab you had open/);
    assert.deepEqual(chrome.tabs.map((t) => t.url), ['https://shop.test/']);
  });

  test('goes forward, reloads, groups tabs and bookmarks the page', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('go_forward')] },
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('go_back')] },
        { toolCalls: [call('go_forward')] },
        { toolCalls: [call('reload')] },
        { toolCalls: [call('group_tabs', { indexes: '[0, 1]', title: 'Shopping' })] },
        { toolCalls: [call('bookmark')] },
        { toolCalls: [call('bookmark')] },
        { toolCalls: [call('bookmark', { remove: true })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/', extraTabs: ['https://wiki.test/'] });
    await runAgent(runOptions('organise'), { onStep: () => {}, requestConfirmation: async () => true });
    const [noForward, , , forward, reloaded, grouped, added, again, removed] = toolResults(mock);
    assert.match(noForward!, /no later page/);
    assert.match(forward!, /Went forward a page[\s\S]*shop\.test\/next/);
    assert.match(reloaded!, /Reloaded the page/);
    assert.deepEqual(chrome.reloads, [1]);
    assert.match(grouped!, /Grouped 2 tabs as "Shopping"/);
    assert.deepEqual(chrome.groups, [{ tabIds: [1, 2], title: 'Shopping' }]);
    assert.match(added!, /Bookmarked this page/);
    assert.match(again!, /already bookmarked/);
    assert.match(removed!, /Removed this page from the bookmarks/);
    assert.deepEqual(chrome.bookmarks, []);
  });
});

describe('dialogs', () => {
  test('an open dialog is reported instead of an observation, and answered through the debugger', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('click', { ref: 1 })] },
        { toolCalls: [call('handle_dialog', { accept: true })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/next' });
    const fake = chrome;
    // The click is what opens the page's confirm().
    const sent = fake.debuggerCommands.push.bind(fake.debuggerCommands);
    fake.debuggerCommands.push = (...items) => {
      const n = sent(...items);
      if (items.some((c) => (c.params as { type?: string }).type === 'mouseReleased')) fake.fireDialog('confirm', 'Leave?');
      return n;
    };
    await runAgent(runOptions('leave', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => true });
    const [afterClick, afterAnswer] = toolResults(mock);
    assert.match(afterClick!, /opened a confirm dialog/);
    assert.match(afterClick!, /Leave\?/);
    assert.doesNotMatch(afterClick!, /Interactive elements/);
    assert.ok(fake.debuggerCommands.some((c) => c.method === 'Page.handleJavaScriptDialog' && (c.params as { accept: boolean }).accept));
    assert.match(afterAnswer!, /Pressed OK on the confirm dialog/);
  });
});

describe('web search', () => {
  test("uses the user's default engine, whose site joins the task", async () => {
    mock = await startMockOllama({ script: [{ toolCalls: [call('search_web', { query: 'k2 height' })] }, { toolCalls: [call('finish', { summary: 'ok' })] }] });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    const steps: AgentStep[] = [];
    await runAgent(runOptions('how tall is k2'), { onStep: (s) => steps.push(s), requestConfirmation: async () => false });
    assert.deepEqual(chrome.searches, ['k2 height']);
    assert.match(toolResults(mock)[0]!, /Searched the web for "k2 height"/);
    assert.ok(!steps.some((s) => s.kind === 'blocked'), 'landing on the engine is not an off-site navigation');
  });
});

describe('hover and drag targets', () => {
  test('a ref of 0 next to text means the text: refs start at 1', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('drag', { ref: 0, text: 'Drag me', to_ref: 0, to_text: 'Drop here' })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    await runAgent(runOptions('drag it'), { onStep: () => {}, requestConfirmation: async () => false });
    const [result] = toolResults(mock);
    assert.doesNotMatch(result!, /ref 0/);
    assert.match(result!, /"Drag me"/);
  });

  test('finds the smallest element showing the text, including alt text', () => {
    const dom = withDom('<html><body><div id="box"><p id="p">Drag me to my target</p></div><img id="i" alt="User Avatar" style="width:40px;height:40px"></body></html>');
    try {
      // jsdom has no layout, so every rect is empty and nothing qualifies; give the nodes a size.
      for (const el of dom.document.querySelectorAll('*')) {
        (el as HTMLElement).getBoundingClientRect = () => ({ width: el.id === 'box' ? 200 : 50, height: 50, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
      }
      assert.equal(findByText(dom.document, 'drag me')?.id, 'p');
      assert.equal(findByText(dom.document, 'user avatar')?.id, 'i');
      assert.equal(findByText(dom.document, 'nowhere'), null);
    } finally {
      dom.restore();
    }
  });

  test('page-script hover and drag fire what script listeners wait for', () => {
    const dom = withDom('<html><body><div id="a">A</div><div id="b">B</div></body></html>');
    try {
      const seen: string[] = [];
      const a = dom.document.getElementById('a')!;
      const b = dom.document.getElementById('b')!;
      a.addEventListener('mouseover', () => seen.push('hover'));
      a.addEventListener('dragstart', () => seen.push('dragstart'));
      b.addEventListener('drop', () => seen.push('drop'));
      assert.ok(hoverElement(a, '[1]').ok);
      assert.ok(dragElement(a, b, 'A onto B').ok);
      assert.deepEqual(seen, ['hover', 'dragstart', 'drop']);
    } finally {
      dom.restore();
    }
  });
});
