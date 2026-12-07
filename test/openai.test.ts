import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { OllamaError, collectStream } from '../src/lib/ollama.ts';
import { OpenAIClient } from '../src/lib/openai.ts';
import type { ChatChunk, ToolSchema } from '../src/lib/types.ts';

interface Captured {
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
}

/** A stand-in OpenAI-compatible server; `respond` decides what each request gets. */
async function serve(respond: (req: Captured, res: ServerResponse) => unknown) {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const captured = {
        url: req.url ?? '',
        headers: req.headers,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
      };
      requests.push(captured);
      void respond(captured, res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    // A trailing slash, as a user would paste it.
    url: `http://127.0.0.1:${port}/v1/`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const sse = (...events: Array<Record<string, unknown> | string>): string =>
  events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');

const delta = (d: Record<string, unknown>, finish_reason: string | null = null) => ({
  id: 'x',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta: d, finish_reason }],
});

function stream(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(body);
}

/** Writes the body a few bytes at a time, so lines (and characters) split across network reads. */
async function streamSplit(res: ServerResponse, body: string, size: number): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const bytes = Buffer.from(body);
  for (let i = 0; i < bytes.length && !res.destroyed; i += size) {
    res.write(bytes.subarray(i, i + size));
    await new Promise((resolve) => setImmediate(resolve));
  }
  res.end();
}

async function drain(gen: AsyncGenerator<ChatChunk>): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  for await (const chunk of gen) chunks.push(chunk);
  return chunks;
}

const clickTool: ToolSchema = {
  type: 'function',
  function: { name: 'click', description: 'Click an element.', parameters: { type: 'object', properties: { ref: { type: 'integer' } } } },
};

describe('OpenAIClient', () => {
  test('translates an Ollama request into OpenAI shape', async () => {
    const server = await serve((_req, res) => stream(res, sse(delta({ content: 'ok' }, 'stop'), '[DONE]')));
    try {
      await collectStream(
        new OpenAIClient(server.url, 'sk-test').chat({
          model: 'qwen/qwen3-27b',
          tools: [clickTool],
          think: 'low',
          keep_alive: '30m',
          format: { type: 'object', properties: { tool: { type: 'string' } } },
          options: { temperature: 0.2, num_predict: 20, top_p: 0.9, num_ctx: 65536 },
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'look', images: ['iVBORw0KGgo', '/9j/4AAQ'] },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { function: { name: 'click', arguments: { ref: 7 } } },
                { function: { name: 'scroll', arguments: { direction: 'down' } } },
              ],
            },
            { role: 'tool', tool_name: 'click', content: 'clicked', images: ['/9j/shot'] },
            { role: 'tool', tool_name: 'scroll', content: 'scrolled' },
            { role: 'assistant', content: 'ok', thinking: 'hmm' },
            { role: 'assistant', content: 'checking', tool_calls: [{ function: { name: 'take_screenshot', arguments: {} } }] },
            { role: 'tool', tool_name: 'take_screenshot', content: 'done' },
          ],
        }),
      );

      const [req] = server.requests;
      assert.equal(req?.url, '/v1/chat/completions', 'trailing slash stripped, /v1 kept');
      assert.equal(req?.headers.authorization, 'Bearer sk-test');
      const body = req?.body;
      assert.equal(body.model, 'qwen/qwen3-27b');
      assert.equal(body.stream, true);
      assert.equal(body.stream_options, undefined, 'some servers reject it');
      assert.deepEqual(body.tools, [clickTool]);
      assert.deepEqual(body.response_format, {
        type: 'json_schema',
        json_schema: { name: 'reply', schema: { type: 'object', properties: { tool: { type: 'string' } } }, strict: false },
      });
      assert.equal(body.temperature, 0.2);
      assert.equal(body.max_tokens, 20);
      assert.equal(body.top_p, 0.9);
      assert.equal(body.reasoning_effort, 'low', 'the effort setting reaches the server');
      assert.equal(body.enable_thinking, undefined);
      for (const key of ['options', 'think', 'keep_alive', 'format', 'num_ctx']) assert.equal(body[key], undefined, key);

      const screenshot = (text: string, url: string) => ({
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image_url', image_url: { url } },
        ],
      });
      assert.deepEqual(body.messages, [
        { role: 'system', content: 'sys' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo' } },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'click', arguments: '{"ref":7}' } },
            { id: 'call_2', type: 'function', function: { name: 'scroll', arguments: '{"direction":"down"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'clicked' },
        { role: 'tool', tool_call_id: 'call_2', content: 'scrolled' },
        // After the run of tool results, not between them.
        screenshot('Screenshot from the previous tool call.', 'data:image/jpeg;base64,/9j/shot'),
        { role: 'assistant', content: 'ok' },
        {
          role: 'assistant',
          content: 'checking',
          tool_calls: [{ id: 'call_3', type: 'function', function: { name: 'take_screenshot', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_3', content: 'done' },
      ]);

      await collectStream(new OpenAIClient(server.url).chat({ model: 'm', format: 'json', messages: [{ role: 'user', content: 'hi' }] }));
      const second = server.requests[1];
      assert.equal(second?.headers.authorization, undefined, 'no key, no header');
      assert.deepEqual(second?.body.response_format, { type: 'json_object' });
      assert.deepEqual(second?.body.messages, [{ role: 'user', content: 'hi' }]);
      assert.equal(second?.body.tools, undefined);
    } finally {
      await server.close();
    }
  });

  test('asks again without a field the server refuses, and stops sending it', async () => {
    // Colibrì's Qwen3.8 engine: thinking switches taken, grammar constraints refused by name.
    const server = await serve((req, res) =>
      req.body.response_format
        ? res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"response_format: grammar constraints are not supported"}}')
        : stream(res, sse(delta({ content: '{"mode":"agent"}' }, 'stop'), '[DONE]')),
    );
    try {
      const route = () =>
        collectStream(
          new OpenAIClient(server.url).chat({
            model: 'qwen3.8-flash-next',
            think: false,
            format: { type: 'object' },
            options: { num_predict: 20 },
            messages: [{ role: 'user', content: 'route' }],
          }),
        );
      assert.equal((await route()).content, '{"mode":"agent"}');
      assert.equal(server.requests.length, 2, 'refused once, then answered');
      const retry = server.requests[1]?.body;
      assert.equal(retry.response_format, undefined);
      assert.equal(retry.enable_thinking, false, 'only the named field is dropped');
      assert.equal(retry.max_tokens, 20);

      await route();
      assert.equal(server.requests.length, 3, 'the refusal is remembered for this server and model');
      assert.equal(server.requests[2]?.body.response_format, undefined);
    } finally {
      await server.close();
    }
  });

  test('a refusal that names no field drops them all, and the cap with the thinking switch', async () => {
    const server = await serve((req, res) =>
      'enable_thinking' in req.body
        ? res.writeHead(400).end('{"error":{"message":"Unrecognized request argument"}}')
        : stream(res, sse(delta({ content: 'plan' }, 'stop'), '[DONE]')),
    );
    try {
      const collected = await collectStream(
        new OpenAIClient(server.url).chat({ model: 'm', think: false, options: { num_predict: 160 }, messages: [{ role: 'user', content: 'plan' }] }),
      );
      assert.equal(collected.content, 'plan');
      const retry = server.requests[1]?.body;
      assert.equal(retry.enable_thinking, undefined);
      assert.equal(retry.max_tokens, undefined, 'a model that will think anyway is not cut off mid-thought');
    } finally {
      await server.close();
    }
  });

  test('a refusal with nothing optional to drop is reported, not retried', async () => {
    const server = await serve((_req, res) => res.writeHead(400).end('{"error":{"message":"images are not supported"}}'));
    try {
      await assert.rejects(
        () => collectStream(new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })),
        /images are not supported/,
      );
      assert.equal(server.requests.length, 1);
      // And one that survives the retry is not remembered against the server.
      await assert.rejects(() =>
        collectStream(new OpenAIClient(server.url).chat({ model: 'm', think: 'low', messages: [{ role: 'user', content: 'hi' }] })),
      );
      await assert.rejects(() =>
        collectStream(new OpenAIClient(server.url).chat({ model: 'm', think: 'low', messages: [{ role: 'user', content: 'hi' }] })),
      );
      assert.equal(server.requests[3]?.body.reasoning_effort, 'low', 'still sent: the refusal was about something else');
    } finally {
      await server.close();
    }
  });

  test('streams content and reasoning tokens through collectStream', async () => {
    const body =
      ': keep-alive\n\n' +
      'event: message\n' +
      sse(
        delta({ role: 'assistant', content: '' }),
        delta({ reasoning_content: 'the page ' }),
        delta({ reasoning: 'says 2019' }),
        delta({ content: 'It was ' }),
        delta({ content: 'founded in 2019 — café.' }),
        delta({}, 'stop'),
        '[DONE]',
      );
    const server = await serve((_req, res) => streamSplit(res, body, 5));
    try {
      const tokens: string[] = [];
      const collected = await collectStream(
        new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'when?' }] }),
        (token, kind) => {
          if (kind === 'content') tokens.push(token);
        },
      );
      assert.equal(collected.content, 'It was founded in 2019 — café.', 'multibyte characters split across reads survive');
      assert.equal(collected.thinking, 'the page says 2019');
      assert.equal(collected.doneReason, 'stop');
      assert.deepEqual(tokens, ['It was ', 'founded in 2019 — café.']);
      assert.deepEqual(collected.toolCalls, []);
    } finally {
      await server.close();
    }
  });

  test('assembles tool calls from fragments split mid-line across network writes', async () => {
    const call = (index: number, fn: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      delta({ tool_calls: [{ index, ...extra, function: fn }] });
    const body = sse(
      call(0, { name: 'click', arguments: '' }, { id: 'call_abc', type: 'function' }),
      call(0, { arguments: '{"re' }),
      call(0, { arguments: 'f": 7}' }),
      call(1, { name: 'type_text', arguments: '{"ref":3,' }, { id: 'call_def', type: 'function' }),
      call(1, { arguments: '"text":"hi"}' }),
      call(2, { name: 'scroll', arguments: '{broken' }),
      delta({}, 'tool_calls'),
      '[DONE]',
    );
    const server = await serve((_req, res) => streamSplit(res, body, 7));
    try {
      const chunks = await drain(new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'go' }] }));
      assert.equal(chunks.length, 1, 'fragments are not yielded one by one');
      const [final] = chunks;
      assert.equal(final?.done, true);
      assert.equal(final?.done_reason, 'tool_calls');
      assert.deepEqual(final?.message?.tool_calls, [
        { function: { name: 'click', arguments: { ref: 7 } } },
        { function: { name: 'type_text', arguments: { ref: 3, text: 'hi' } } },
        { function: { name: 'scroll', arguments: {} } },
      ]);
    } finally {
      await server.close();
    }
  });

  test('yields exactly one done chunk however the stream ends', async () => {
    const endings = [
      sse(delta({ content: 'hi' }), '[DONE]'),
      sse(delta({ content: 'hi' }), delta({}, 'stop'), '[DONE]'),
      sse(delta({ content: 'hi' }, 'length'), '[DONE]'),
      sse(delta({ content: 'hi' })).trimEnd(), // connection closed, no terminator at all
    ];
    let n = 0;
    const server = await serve((_req, res) => stream(res, endings[n++] ?? ''));
    try {
      const reasons: Array<string | undefined> = [];
      for (let i = 0; i < endings.length; i++) {
        const chunks = await drain(new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
        const dones = chunks.filter((c) => c.done);
        assert.equal(dones.length, 1, `ending ${i}`);
        assert.equal(chunks.at(-1)?.done, true, `ending ${i}: done comes last`);
        assert.equal(chunks.filter((c) => !c.done).map((c) => c.message?.content).join(''), 'hi', `ending ${i}`);
        reasons.push(dones[0]?.done_reason);
      }
      assert.deepEqual(reasons, ['stop', 'stop', 'length', 'stop']);
    } finally {
      await server.close();
    }
  });

  test('reads a non-streamed JSON completion from a server that ignores stream: true', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Clicking.',
                reasoning_content: 'it is the button',
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref":2}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      );
    });
    try {
      const chunks = await drain(new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'go' }] }));
      assert.equal(chunks.length, 2);
      assert.deepEqual(chunks[0]?.message, { role: 'assistant', content: 'Clicking.', thinking: 'it is the button' });
      assert.equal(chunks[1]?.done_reason, 'tool_calls');
      assert.deepEqual(chunks[1]?.message?.tool_calls, [{ function: { name: 'click', arguments: { ref: 2 } } }]);
    } finally {
      await server.close();
    }
  });

  test('turns non-2xx responses and error events into OllamaError http', async () => {
    const replies: Array<(res: ServerResponse) => void> = [
      (res) => res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Invalid API key"}}'),
      (res) => res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Too many tokens: 70000 requested"}}'),
      (res) =>
        res.writeHead(400).end(`{"error":{"message":"${'x'.repeat(500)} This model's maximum context length is 32768 tokens."}}`),
      (res) => stream(res, sse(delta({ content: 'par' }), { error: { message: 'upstream provider failed' } })),
    ];
    let n = 0;
    const server = await serve((_req, res) => replies[n++]?.(res));
    const overflow = /exceed_context_size|context size|context length|maximum context/i;
    const ask = () => collectStream(new OpenAIClient(server.url).chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
    const rejectsWith = (check: (error: OllamaError) => void) => (error: unknown) => {
      assert.ok(error instanceof OllamaError);
      assert.equal(error.kind, 'http');
      check(error);
      return true;
    };
    try {
      await assert.rejects(ask, rejectsWith((e) => {
        assert.match(e.message, /returned 401: .*Invalid API key/);
        assert.doesNotMatch(e.message, overflow);
      }));
      await assert.rejects(ask, rejectsWith((e) => {
        assert.match(e.message, /Too many tokens/, 'original text kept');
        assert.match(e.message, overflow);
      }));
      await assert.rejects(ask, rejectsWith((e) => assert.match(e.message, overflow, 'the phrase past the 400-character cut still counts')));
      await assert.rejects(ask, rejectsWith((e) => assert.match(e.message, /upstream provider failed/)));
    } finally {
      await server.close();
    }
  });

  test('listModels reads data[].id', async () => {
    const server = await serve((_req, res) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ object: 'list', data: [{ id: 'qwen/qwen3-27b', object: 'model' }, { id: 'llama-3.3-70b' }] }),
      ),
    );
    try {
      const models = await new OpenAIClient(server.url, 'sk-or').listModels();
      assert.deepEqual(models, [
        { name: 'qwen/qwen3-27b', size: 0, parameterSize: null },
        { name: 'llama-3.3-70b', size: 0, parameterSize: null },
      ]);
      assert.equal(server.requests[0]?.url, '/v1/models');
      assert.equal(server.requests[0]?.headers.authorization, 'Bearer sk-or');
    } finally {
      await server.close();
    }
  });

  test('says how to fix an unreachable server; capabilities and warm need no server', async () => {
    const client = new OpenAIClient('http://127.0.0.1:1/v1');
    await assert.rejects(
      () => client.listModels(),
      (error: unknown) => {
        assert.ok(error instanceof OllamaError);
        assert.equal(error.kind, 'unreachable');
        assert.match(error.message, /^Could not reach http:\/\/127\.0\.0\.1:1\/v1 \(.+\)\. .*ends in \/v1\.$/);
        return true;
      },
    );
    assert.deepEqual(await client.capabilities('m'), {
      model: 'm',
      vision: true,
      tools: true,
      thinking: true,
      raw: ['openai-compatible'],
      contextLength: null,
      parameterSize: null,
    });
    assert.equal(await client.warm('m', '30m', 65536), false);
  });
});
