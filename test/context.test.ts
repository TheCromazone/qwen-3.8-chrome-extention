import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { compactMessages, estimateTokens } from '../src/lib/context.ts';
import type { ChatMessage } from '../src/lib/types.ts';
import { present } from './helpers/present.ts';

const page = (n: number): string => `Page now: Step ${n}\nURL: https://shop.test/${n}\n\n${'Lots of page text. '.repeat(300)}`;

function conversation(steps: number): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are a browser agent.' },
    { role: 'user', content: 'Task: find the lamp.' },
    { role: 'user', content: `Starting page: Shop\n${'Intro text. '.repeat(200)}` },
  ];
  for (let i = 1; i <= steps; i++) {
    messages.push({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'click', arguments: { ref: i } } }] });
    messages.push({ role: 'tool', tool_name: 'click', content: page(i), images: i === 2 ? ['AAAA'] : undefined });
  }
  return messages;
}

describe('compactMessages', () => {
  test('leaves a conversation that fits alone', () => {
    const messages = conversation(2);
    assert.equal(compactMessages(messages, 1_000_000), messages);
  });

  test('stubs older observations, keeps the newest three whole, and never touches the prefix', () => {
    const messages = conversation(8);
    const out = compactMessages(messages, estimateTokens(messages) - 1, 3);

    assert.equal(out[0], messages[0]);
    assert.equal(out[1], messages[1]);
    const tools = out.filter((m) => m.role === 'tool');
    assert.equal(tools.length, 8, 'no message is dropped, only shortened');
    assert.ok(tools.slice(-3).every((m) => m.content.includes('Lots of page text')), 'the last three are whole');
    assert.ok(tools.slice(0, 5).every((m) => m.content.includes('[earlier observation trimmed')), 'older ones are stubs');
    assert.match(tools[0]!.content, /^Page now: Step 1\n/, 'a stub keeps its first line so the model knows what happened');
    assert.equal(tools[1]!.images, undefined, 'a stubbed observation loses its screenshot');
    assert.ok(estimateTokens(out) < estimateTokens(messages) / 2);
  });

  test('goes down to one whole observation, and stubs the starting page, when it has to', () => {
    const messages = conversation(8);
    const out = compactMessages(messages, 600, 3);
    const whole = out.filter((m) => m.role === 'tool' && !m.content.includes('trimmed'));
    assert.equal(whole.length, 1, 'only the newest observation is whole');
    assert.ok(out[2]!.content.includes('[earlier observation trimmed'), 'the starting page is stubbed too');
    assert.equal(out[1]!.content, 'Task: find the lamp.', 'the task is never stubbed');
  });

  test('a stub keeps where the action landed, not just what it did', () => {
    const messages = conversation(6);
    messages.push({
      role: 'tool',
      tool_name: 'click',
      content: `Clicked [4].\n\nPage now: Lamps\nURL: https://shop.test/lamps (0% down the page)\n\n${'Lamp text. '.repeat(400)}`,
    });
    messages.push({ role: 'tool', tool_name: 'observe', content: page(7) }, { role: 'tool', tool_name: 'observe', content: page(8) }, { role: 'tool', tool_name: 'observe', content: page(9) });
    const out = compactMessages(messages, estimateTokens(messages) - 1, 3);
    const stub = present(out.find((m) => m.content.startsWith('Clicked [4].')), 'the stubbed click');
    assert.equal(
      stub.content,
      'Clicked [4].\nPage now: Lamps\nURL: https://shop.test/lamps (0% down the page)\n[earlier observation trimmed to save context]',
    );
  });

  test('counts screenshots as expensive', () => {
    const withImage: ChatMessage[] = [{ role: 'tool', content: 'x', images: ['AAAA'] }];
    const without: ChatMessage[] = [{ role: 'tool', content: 'x' }];
    assert.ok(estimateTokens(withImage) > estimateTokens(without) + 1000);
  });
});
