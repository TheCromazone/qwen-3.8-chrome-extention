import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { decideMode, guessMode, readMode } from '../src/lib/route.ts';
import { DEFAULT_SETTINGS } from '../src/lib/types.ts';
import { startMockOllama, type MockOllama } from './helpers/mock-ollama.ts';

let mock: MockOllama | null = null;
afterEach(async () => {
  await mock?.close();
  mock = null;
});

describe('guessMode', () => {
  test('settles obvious tasks without the model', () => {
    for (const text of [
      'find the cheapest round trip flight to Las Vegas January 8th to 10th',
      'open kayak.com and search for flights',
      'click the Reply button and put the draft in there',
      'go to amazon and add a kettle to the cart',
      'Please sign in to my account',
      'do it in the messaging window',
    ]) {
      assert.equal(guessMode(text), 'agent', text);
    }
  });

  test('settles obvious questions without the model', () => {
    for (const text of [
      'what year did the observatory first come online?',
      'summarize this page',
      'Draft a reply to this message',
      'is the upper ridge trail open',
      'how much does it weigh',
      'tell me the key points',
    ]) {
      assert.equal(guessMode(text), 'ask', text);
    }
  });

  test('leaves the ambiguous middle to the model', () => {
    assert.equal(guessMode('the lamp on this page'), null);
    assert.equal(guessMode('cheapest flight to vegas'), null);
  });
});

describe('decideMode', () => {
  test('asks the model with a two-value grammar when the pattern cannot tell', async () => {
    mock = await startMockOllama({ script: [{ content: '{"mode":"agent"}' }] });
    const mode = await decideMode('cheapest flight to vegas', { ...DEFAULT_SETTINGS, ollamaUrl: mock.url }, null);
    assert.equal(mode, 'agent');
    const request = mock.requests[0]!;
    assert.deepEqual((request.format as { properties: { mode: { enum: string[] } } }).properties.mode.enum, ['ask', 'agent']);
    assert.equal(request.tools, undefined);
    // Ollama reloads the model when num_ctx changes: 14s for the router, then
    // 23s more for the request after it, measured on a 27B model.
    assert.equal(request.options?.num_ctx, DEFAULT_SETTINGS.numCtx, 'the router must not change the context size');
  });

  test('reads the choice from a reply no grammar shaped', () => {
    assert.equal(readMode('```json\n{"mode": "agent"}\n```'), 'agent');
    assert.equal(readMode('<think>the user might ask, but</think>{"mode":"agent"}'), 'agent');
    assert.equal(readMode('{"mode": "agent'), 'agent', 'cut short by the token cap');
    assert.equal(readMode('agent'), 'agent');
    assert.equal(readMode('{"mode":"ask"}'), 'ask');
    assert.equal(readMode(''), 'ask');
  });

  test('tells the model how the previous message was handled, for follow-ups', async () => {
    mock = await startMockOllama({ script: [{ content: '{"mode":"agent"}' }] });
    const mode = await decideMode('the same for the 12th', { ...DEFAULT_SETTINGS, ollamaUrl: mock.url }, null, undefined, {
      text: 'find the cheapest flight to vegas on the 8th',
      mode: 'agent',
    });
    assert.equal(mode, 'agent');
    const routed = mock.requests[0]!.messages.at(-1)!.content;
    assert.match(routed, /Previous message, handled as a task \("agent"\): find the cheapest flight/);
    assert.match(routed, /Message to route: the same for the 12th$/);
  });

  test('does not call the model for a clear question', async () => {
    mock = await startMockOllama({ script: [] });
    const mode = await decideMode('what is this page about?', { ...DEFAULT_SETTINGS, ollamaUrl: mock.url }, null);
    assert.equal(mode, 'ask');
    assert.equal(mock.requests.length, 0);
  });

  test('falls back to answering when the model is unreachable', async () => {
    const mode = await decideMode('the lamp on this page', { ...DEFAULT_SETTINGS, ollamaUrl: 'http://127.0.0.1:1' }, null);
    assert.equal(mode, 'ask');
  });
});
