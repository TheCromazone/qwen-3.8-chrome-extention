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
    assert.ok(methods.filter((m) => m === 'Input.dispatchMouseEvent').length >= 6, 'both the field and the button were clicked');
    assert.equal(chrome.attached, false, 'the debugger is detached when the run ends');

    // The click drops the caret wherever it lands, inside any text already in
    // the field; selecting all after it is what makes the insert replace that text.
    const keys = chrome.debuggerCommands.map((c, i) => ({ i, ...(c.params as { key?: string; commands?: string[]; type?: string }) }));
    const insertAt = methods.indexOf('Input.insertText');
    const lastClick = methods.lastIndexOf('Input.dispatchMouseEvent', insertAt);
    const selectAll = keys.find((k) => k.commands?.includes('selectAll'));
    assert.ok(selectAll && selectAll.i > lastClick && selectAll.i < insertAt, 'select-all sits between the click and the insert');
    assert.deepEqual(
      keys.filter((k) => k.i > insertAt && k.key === 'Enter').map((k) => k.type),
      ['keyDown', 'keyUp'],
      'Enter was pressed once after the text',
    );
  });

  test('gives a date picker its value instead of typing, which would leave it empty', async () => {
    mock = await startMockOllama({
      script: [{ toolCalls: [call('type_text', { ref: 1, text: '01/08/2027' })] }, { toolCalls: [call('finish', { summary: 'ok' })] }],
    });
    chrome = installFakeChrome({
      pages: {
        'https://a.test/': `<html><head><title>Book</title></head><body><main>
          <p>${'Choose your dates. '.repeat(15)}</p>
          <label for="d">Depart</label><input id="d" type="date" />
        </main></body></html>`,
      },
      startUrl: 'https://a.test/',
    });

    await runAgent(runOptions('depart on 8 January', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => false });

    assert.ok(!chrome.debuggerCommands.some((c) => c.method === 'Input.insertText'), 'no trusted typing into the picker');
    const result = present(mock.requests[1]?.messages.at(-1), 'the type_text result').content;
    assert.match(result, /Typed "2027-01-08" into \[1\]/);
  });

  test('presses keys through the debugger, so a suggestion list responds to them', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('press_key', { key: 'down' })] },
        { toolCalls: [call('press_key', { key: 'F13' })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });

    await runAgent(runOptions('pick a suggestion', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => false });

    const keys = chrome.debuggerCommands
      .filter((c) => c.method === 'Input.dispatchKeyEvent')
      .map((c) => c.params as { type: string; key: string; windowsVirtualKeyCode: number });
    assert.deepEqual(
      keys.map((k) => [k.type, k.key, k.windowsVirtualKeyCode]),
      [
        ['rawKeyDown', 'ArrowDown', 40],
        ['keyUp', 'ArrowDown', 40],
      ],
      'a key the driver has no code for falls back to page-script events instead',
    );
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

describe('plan first', () => {
  test('asks the model for a plan, shows it, and only acts once the user starts the task', async () => {
    mock = await startMockOllama({
      script: [
        { content: 'I will open the shop and read the departments, then report them.' },
        { toolCalls: [call('finish', { summary: 'Kitchen and Lighting.' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });
    const kinds: string[] = [];
    const result = await runAgent(runOptions('list departments', { plan: true }), {
      onStep: (s) => kinds.push(s.kind),
      requestConfirmation: async () => false,
      confirmPlan: async (plan) => plan.includes('open the shop'),
    });
    assert.equal(kinds[0], 'plan');
    assert.equal(mock.requests[0]?.tools, undefined, 'the plan call offers no tools');
    assert.match(String(mock.requests[0]?.messages.at(-1)?.content), /two sentences/i);
    assert.ok(
      mock.requests[1]?.messages.some((m) => m.role === 'assistant' && m.content.includes('open the shop')),
      'the plan is in the conversation the actions follow',
    );
    assert.equal(result.succeeded, true);
  });

  test('cancelling the plan ends the run without acting', async () => {
    mock = await startMockOllama({ script: [{ content: 'Plan.' }, { toolCalls: [call('click', { ref: 2 })] }] });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://a.test/' });
    const result = await runAgent(runOptions('x', { plan: true }), {
      onStep: () => {},
      requestConfirmation: async () => false,
      confirmPlan: async () => false,
    });
    assert.equal(result.stopped, true);
    assert.equal(mock.requests.length, 1, 'no action call was made');
  });
});
