import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import {
  McpClient,
  McpError,
  loadConnectors,
  loadToolset,
  parseHeaders,
  saveConnectors,
  type Connector,
} from '../src/lib/mcp.ts';

const LONG = 'x'.repeat(80);

interface Seen {
  method: string;
  params: Record<string, any> | undefined;
  headers: IncomingHttpHeaders;
}

interface MockMcp {
  url: string;
  seen: Seen[];
  /** Makes the server forget a session, as a restart would. */
  expire: (session: string) => void;
  close: () => Promise<void>;
}

/**
 * A stand-in MCP server. initialize hands out sessions s1, s2...; tools/list
 * comes in two pages, the first as JSON and the second as an event stream;
 * tools/call answers on an event stream. Every event stream opens with a
 * notification and a server request reusing the client's id, splits the answer
 * across two writes, and is never closed, so the client has to stop by itself.
 */
async function startMockMcp(): Promise<MockMcp> {
  const seen: Seen[] = [];
  const expired = new Set<string>();
  let sessions = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ method: msg.method, params: msg.params, headers: req.headers });
      const session = req.headers['mcp-session-id'];

      if (req.headers.authorization === 'Bearer bad') return void res.writeHead(401).end('invalid token');
      if (typeof session === 'string' && expired.has(session)) return void res.writeHead(404).end('no such session');

      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `s${++sessions}` });
        return void res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
          }),
        );
      }
      if (msg.method === 'notifications/initialized') return void res.writeHead(202).end();
      if (!session) return void res.writeHead(400).end('missing Mcp-Session-Id');

      if (msg.method === 'tools/list' && !msg.params?.cursor) {
        return json(res, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'search_pages',
                description: 'Search pages.',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
                annotations: { readOnlyHint: true },
              },
            ],
            nextCursor: 'p2',
          },
        });
      }
      if (msg.method === 'tools/list') {
        return stream(res, msg.id, {
          tools: [
            { name: 'pages.create', title: 'Create a page', inputSchema: { type: 'object' } },
            { name: LONG, description: 'Long.', inputSchema: { type: 'object' } },
          ],
        });
      }
      if (msg.method === 'tools/call' && msg.params?.name === 'fail') {
        return json(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool: fail' } });
      }
      if (msg.method === 'tools/call') {
        const args = msg.params?.arguments ?? {};
        return stream(res, msg.id, {
          content: [
            { type: 'text', text: `called ${msg.params?.name}` },
            { type: 'image', data: 'aW1n', mimeType: 'image/png' },
            { type: 'resource', resource: { uri: 'mem://a', text: 'resource body' } },
            { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
            { type: 'text', text: JSON.stringify(args) },
          ],
          isError: args.broken === true,
        });
      }
      res.writeHead(400).end();
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('mock server did not bind a port');

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    seen,
    expire: (s) => void expired.add(s),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function json(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function stream(res: ServerResponse, id: number, result: unknown): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const notice = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } };
  res.write(`event: message\ndata: ${JSON.stringify(notice)}\n\n`);
  res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n\n`);
  // The answer as two data lines (rejoined with '\n', still valid JSON), CRLF line ends, cut mid-line.
  const body = JSON.stringify({ jsonrpc: '2.0', id, result });
  const comma = body.indexOf(',');
  const event = `id: 1\r\ndata: ${body.slice(0, comma + 1)}\r\ndata: ${body.slice(comma + 1)}\r\n\r\n`;
  const cut = Math.floor(event.length / 2);
  res.write(event.slice(0, cut));
  setTimeout(() => res.write(event.slice(cut)), 20);
}

async function withMock(fn: (mock: MockMcp) => Promise<void>): Promise<void> {
  const mock = await startMockMcp();
  try {
    await fn(mock);
  } finally {
    await mock.close();
  }
}

const methods = (mock: MockMcp, method: string) => mock.seen.filter((s) => s.method === method);

describe('McpClient against a mock server', { timeout: 20000 }, () => {
  test('initializes on first use and sends the session on every later request', () =>
    withMock(async (mock) => {
      const client = new McpClient(mock.url, { Authorization: 'Bearer good' });
      assert.equal(mock.seen.length, 0, 'constructing a client must not touch the server');

      await client.listTools();
      assert.deepEqual(
        mock.seen.map((s) => s.method),
        ['initialize', 'notifications/initialized', 'tools/list', 'tools/list'],
      );
      const [init, ...rest] = mock.seen;
      assert.equal(init?.headers['mcp-session-id'], undefined);
      assert.equal(init?.params?.protocolVersion, '2025-06-18');
      assert.deepEqual(init?.params?.clientInfo, { name: 'qwen-browser-agent', version: '0.2.0' });
      for (const s of rest) {
        assert.equal(s.headers['mcp-session-id'], 's1');
        assert.equal(s.headers['mcp-protocol-version'], '2025-06-18');
      }
      for (const s of mock.seen) {
        assert.equal(s.headers.authorization, 'Bearer good');
        assert.equal(s.headers.accept, 'application/json, text/event-stream');
        assert.equal(s.headers['content-type'], 'application/json');
      }

      await client.callTool('search_pages', { query: 'q' });
      assert.equal(methods(mock, 'initialize').length, 1, 'one session serves every call');
      assert.equal(methods(mock, 'tools/call')[0]?.headers['mcp-session-id'], 's1');
    }));

  test('follows nextCursor across a JSON page and an event-stream page', () =>
    withMock(async (mock) => {
      const tools = await new McpClient(mock.url).listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['search_pages', 'pages.create', LONG],
      );
      const pages = methods(mock, 'tools/list');
      assert.equal(pages[0]?.params?.cursor, undefined);
      assert.equal(pages[1]?.params?.cursor, 'p2');
      assert.equal(tools[0]?.readOnly, true);
      assert.equal(tools[1]?.readOnly, false);
      assert.equal(tools[1]?.description, 'Create a page', 'the title stands in for a missing description');
      assert.deepEqual(tools[0]?.inputSchema, {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      });
    }));

  test('flattens tool content into text, images and the error flag', () =>
    withMock(async (mock) => {
      const client = new McpClient(mock.url);
      assert.deepEqual(await client.callTool('search_pages', { query: 'q' }), {
        text: 'called search_pages\nresource body\n[audio content]\n{"query":"q"}',
        images: ['aW1n'],
        isError: false,
      });
      assert.equal((await client.callTool('search_pages', { broken: true })).isError, true);
    }));

  test('turns a JSON-RPC error into an McpError', () =>
    withMock(async (mock) => {
      await assert.rejects(
        () => new McpClient(mock.url).callTool('fail', {}),
        (error: unknown) => {
          assert.ok(error instanceof McpError);
          assert.equal(error.message, 'Unknown tool: fail (-32602)');
          return true;
        },
      );
    }));

  test('starts a new session, once, when the server has forgotten the old one', () =>
    withMock(async (mock) => {
      const client = new McpClient(mock.url);
      await client.listTools();
      mock.expire('s1');

      const out = await client.callTool('search_pages', {});
      assert.match(out.text, /^called search_pages/);
      assert.equal(methods(mock, 'initialize').length, 2);
      assert.deepEqual(
        methods(mock, 'tools/call').map((s) => s.headers['mcp-session-id']),
        ['s1', 's2'],
      );
    }));

  test('says the connector headers were rejected on a 401', () =>
    withMock(async (mock) => {
      await assert.rejects(
        () => new McpClient(mock.url, { Authorization: 'Bearer bad' }).listTools(),
        (error: unknown) => {
          assert.ok(error instanceof McpError);
          assert.match(error.message, /rejected the connector's headers \(HTTP 401\)/);
          return true;
        },
      );
    }));
});

describe('loadToolset', { timeout: 20000 }, () => {
  test('names tools per connector, unique and within 64 characters, and survives a dead connector', () =>
    withMock(async (mock) => {
      const connectors: Connector[] = [
        { id: '1', name: 'Notion', url: mock.url, headers: {}, enabled: true },
        { id: '2', name: 'Notion', url: mock.url, headers: {}, enabled: true },
        { id: '3', name: 'Broken', url: 'http://127.0.0.1:1/mcp', headers: {}, enabled: true },
        { id: '4', name: 'Off', url: 'http://127.0.0.1:1/mcp', headers: {}, enabled: false },
      ];
      const toolset = await loadToolset(connectors);
      const names = toolset.tools.map((t) => t.function.name);

      assert.deepEqual(names.slice(0, 2), ['notion__search_pages', 'notion__pages_create']);
      assert.deepEqual(names.slice(3, 5), ['notion__search_pages_2', 'notion__pages_create_2']);
      assert.equal(new Set(names).size, 6);
      for (const name of names) assert.match(name, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(names[2]?.length, 64);
      assert.equal(names[5]?.length, 64);

      assert.equal(toolset.errors.length, 1, 'a disabled connector is never contacted');
      assert.match(toolset.errors[0] ?? '', /^Broken: Could not reach http:\/\/127\.0\.0\.1:1\/mcp \(/);

      assert.equal(toolset.has('notion__pages_create'), true);
      assert.equal(toolset.has('click'), false);
      assert.equal(toolset.readOnly('notion__search_pages'), true);
      assert.equal(toolset.readOnly('notion__pages_create'), false);
      assert.equal(toolset.label('notion__pages_create'), 'Notion · pages.create');

      const schema = toolset.tools[0]?.function;
      assert.equal(schema?.description, '[Notion] Search pages.');
      assert.deepEqual(schema?.parameters, { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] });
      assert.deepEqual(toolset.tools[1]?.function.parameters, { type: 'object', properties: {}, required: undefined });

      const out = await toolset.call('notion__pages_create', { title: 'T' });
      assert.match(out.text, /^called pages\.create\n/, 'the server sees its own tool name, not the agent-facing one');
    }));

  test('is empty when no connector is enabled', async () => {
    const toolset = await loadToolset([
      { id: '1', name: 'Off', url: 'http://127.0.0.1:1/mcp', headers: {}, enabled: false },
    ]);
    assert.deepEqual(toolset.tools, []);
    assert.deepEqual(toolset.errors, []);
    assert.equal(toolset.has('off__anything'), false);
  });
});

describe('connector storage', () => {
  test('drops malformed entries, keeps the rest, and round-trips a save', async () => {
    const store: Record<string, unknown> = {};
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (items: Record<string, unknown>) => void Object.assign(store, items),
        },
      },
    };
    try {
      assert.deepEqual(await loadConnectors(), [], 'nothing stored yet');

      store.connectors = [
        { id: 'a', name: ' Notion ', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer t', 'Bad Name': 'x', n: 1 }, enabled: true },
        { id: 'b', name: 'FTP', url: 'ftp://example.com', headers: {}, enabled: true },
        { id: '', name: 'No id', url: 'https://x.test', headers: {}, enabled: true },
        { id: 'c', name: 'Bad url', url: 'not a url', headers: {}, enabled: true },
        { id: 'e', name: '  ', url: 'https://x.test', headers: {}, enabled: true },
        'junk',
        null,
        { id: 'd', name: 'Defaults', url: 'http://localhost:3000/mcp', headers: ['x'] },
      ];
      assert.deepEqual(await loadConnectors(), [
        { id: 'a', name: 'Notion', url: 'https://mcp.notion.com/mcp', headers: { Authorization: 'Bearer t' }, enabled: true },
        { id: 'd', name: 'Defaults', url: 'http://localhost:3000/mcp', headers: {}, enabled: true },
      ]);

      const list: Connector[] = [{ id: 'z', name: 'Linear', url: 'https://mcp.linear.app/mcp', headers: { 'X-Key': 'k' }, enabled: false }];
      await saveConnectors(list);
      assert.deepEqual(await loadConnectors(), list);
    } finally {
      delete (globalThis as any).chrome;
    }
  });
});

describe('parseHeaders', () => {
  test('reads one header per line and skips blank and malformed lines', () => {
    const text = 'Authorization: Bearer abc:def\n\n  X-Team : core \r\nnot a header\n: no name\nBad Name: x\nX-Empty:';
    assert.deepEqual(parseHeaders(text), { Authorization: 'Bearer abc:def', 'X-Team': 'core', 'X-Empty': '' });
  });
});
