/**
 * The agent driving a page through the debugger: the cursor is moved first,
 * clicks and text go through trusted input, the debugger is released when the
 * run ends, and the user can take over by dismissing Chrome's bar or through
 * the checkpoint the panel implements for pause.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, type AgentRunOptions } from '../src/lib/agent.ts';
import { DEFAULT_SETTINGS, type ModelCapabilities, type Settings } from '../src/lib/types.ts';
import { installFakeChrome, type FakeChrome } from './helpers/fake-chrome.ts';
import { startMockOllama, type MockOllama } from './helpers/mock-ollama.ts';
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

const FORM = `<html><head><title>Search</title></head><body><main>
  <p>${'Prose so the page has a body. '.repeat(10)}</p>
  <label for="q">Search the shop</label><input id="q" type="text" />
  <button>Search</button>
</main></body></html>`;

const PAGES = { 'https://a.test/': FORM };
const call = (name: string, args: Record<string, unknown>) => ({ function: { name, arguments: args } });
const settings = (overrides: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...overrides });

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
    settings: settings({ ollamaUrl: present(mock, 'mock').url }),
    capabilities: CAPABLE,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('visible input through the debugger', () => {
  test('types and clicks through trusted input, moving the cursor first', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('type_text', { ref: 1, text: 'kettle', submit: true })] },
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });

    await runAgent(runOptions('search', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => false });

    const methods = chrome.debuggerCommands.map((c) => c.method);
    assert.ok(methods.includes('Input.insertText'), 'text went through the debugger');
    assert.equal(methods.filter((m) => m === 'Input.dispatchKeyEvent').length, 2, 'Enter was pressed once (down + up)');
    assert.ok(methods.filter((m) => m === 'Input.dispatchMouseEvent').length >= 6, 'both the field and the button were clicked');
    assert.equal(chrome.attached, false, 'the debugger is detached when the run ends');
  });

  test('a detach by the user stops the run as a take-over', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('finish', { summary: 'never' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });
    const fake = chrome;
    let clicks = 0;
    const result = await runAgent(runOptions('click twice', { inputMode: 'debugger' }), {
      onStep: (s) => {
        if (s.kind === 'tool_call' && ++clicks === 1) fake.fireDetach();
      },
      requestConfirmation: async () => false,
    });
    assert.equal(result.stopped, true);
    assert.match(result.summary, /took over/i);
  });

  test('the checkpoint can stop the run between steps', async () => {
    mock = await startMockOllama({
      script: [{ toolCalls: [call('click', { ref: 2 })] }, { toolCalls: [call('finish', { summary: 'x' })] }],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });
    let calls = 0;
    const result = await runAgent(runOptions('click'), {
      onStep: () => {},
      requestConfirmation: async () => false,
      checkpoint: async () => (++calls === 2 ? 'stop' : 'continue'),
    });
    assert.equal(result.stopped, true);
    assert.equal(calls, 2);
  });

  test('says so once and carries on with page-script input when the tab cannot be attached', async () => {
    mock = await startMockOllama({
      script: [{ toolCalls: [call('click', { ref: 2 })] }, { toolCalls: [call('finish', { summary: 'ok' })] }],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/', debuggerAttachFails: true });
    const notes: string[] = [];
    const result = await runAgent(runOptions('click', { inputMode: 'debugger' }), {
      onStep: (s) => {
        if (s.kind === 'message') notes.push(s.text);
      },
      requestConfirmation: async () => false,
    });
    assert.equal(result.succeeded, true);
    assert.equal(notes.filter((n) => /page-script input/.test(n)).length, 1);
    assert.equal(chrome.debuggerCommands.length, 0);
  });
});
