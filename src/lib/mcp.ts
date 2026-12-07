/**
 * Connectors: MCP servers reached over the Streamable HTTP transport, whose
 * tools are handed to the agent beside its own. Only what the agent needs is
 * here: list tools and call them. No listening stream, no resumability, no
 * OAuth (a token goes in the connector's headers).
 */
import type { JsonSchemaProperty, ToolSchema } from './types.ts';

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'qwen-browser-agent', version: '0.2.0' };
const STORAGE_KEY = 'connectors';
/** A server whose cursor never runs out must not hang the agent's start. */
const MAX_PAGES = 10;
/** A local model's context is the scarce resource; one tool result must not fill it. */
const MAX_TEXT = 20000;
/** An HTTP token. fetch throws on anything else, which would fail every request to the connector. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export interface Connector {
  id: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  enabled: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface ToolOutput {
  text: string;
  /** Base64 image data, in the form Ollama takes for `images`. */
  images: string[];
  isError: boolean;
}

export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpError';
  }
}

interface RpcMessage {
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

export class McpClient {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private nextId = 1;
  private sessionId: string | null = null;
  /** The version the server agreed to in initialize; sent on every request after it. */
  private protocolVersion: string | null = null;
  private ready: Promise<void> | null = null;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.url = url;
    this.headers = headers;
  }

  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, signal);
      for (const raw of Array.isArray(result.tools) ? result.tools : []) {
        if (typeof raw?.name !== 'string' || !raw.name) continue;
        tools.push({
          name: raw.name,
          description: typeof raw.description === 'string' ? raw.description : typeof raw.title === 'string' ? raw.title : '',
          inputSchema: isObject(raw.inputSchema) ? raw.inputSchema : {},
          readOnly: raw.annotations?.readOnlyHint === true,
        });
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput> {
    return flattenResult(await this.request('tools/call', { name, arguments: args }, signal));
  }

  /** Initializes on first use, so a connector the agent never touches costs no round trip. */
  private async request(method: string, params: Record<string, unknown>, signal?: AbortSignal, retry = true): Promise<Record<string, any>> {
    this.ready ??= this.initialize(signal).catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    await this.ready;
    return this.rpc(method, params, signal, retry);
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    this.sessionId = null;
    this.protocolVersion = null;
    const result = await this.rpc(
      'initialize',
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      signal,
      false,
    );
    this.protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION;
    const res = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
    await this.check(res);
    await res.body?.cancel();
  }

  private async rpc(method: string, params: Record<string, unknown>, signal: AbortSignal | undefined, retry: boolean): Promise<Record<string, any>> {
    const id = this.nextId++;
    const session = this.sessionId;
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, signal);

    // A 404 on a live session means the server forgot it (restart, idle timeout): start a new one, once.
    if (res.status === 404 && session && retry) {
      await res.body?.cancel();
      if (this.sessionId === session) this.ready = null; // a concurrent call may already be re-initializing
      return this.request(method, params, signal, false);
    }

    const assigned = res.headers.get('mcp-session-id');
    if (assigned) this.sessionId = assigned;
    await this.check(res);

    const message = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      ? await readEventStream(res, id)
      : await readJson(res, this.url);
    if (message.error) throw new McpError(`${message.error.message} (${message.error.code})`);
    return isObject(message.result) ? message.result : {};
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    try {
      return await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new McpError(`Could not reach ${this.url} (${detail}).`);
    }
  }

  /** A 401 or 403 is nearly always the token in the connector's headers, so say so. */
  private async check(res: Response): Promise<void> {
    if (res.ok) return;
    const text = (await res.text().catch(() => '')).slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw new McpError(`${this.url} rejected the connector's headers (HTTP ${res.status}); check its token. ${text}`.trim());
    }
    throw new McpError(`${this.url} returned HTTP ${res.status}: ${text}`.trim());
  }
}

async function readJson(res: Response, url: string): Promise<RpcMessage> {
  const text = await res.text();
  const parsed = parseMessage(text);
  if (!parsed) throw new McpError(`${url} sent a reply that is not a JSON-RPC message: ${text.slice(0, 300)}`);
  return parsed;
}

/**
 * Reads server-sent events until the response to `id` arrives. The server may
 * send its own notifications and requests first, and may hold the stream open
 * after answering, so reading stops as soon as the answer is in hand.
 */
async function readEventStream(res: Response, id: number): Promise<RpcMessage> {
  if (!res.body) throw new McpError('The server answered with an empty event stream.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      // A last event may end without its blank line; the appended newlines dispatch it.
      buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        // ponytail: splits on \n and \r\n only; a bare \r line end is legal SSE but not seen from MCP servers.
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
        else if (!line && data.length) {
          const message = parseMessage(data.join('\n'));
          data = [];
          // A server request carries a method and an id of its own, which can equal ours.
          if (message && message.id === id && message.method === undefined) return message;
        }
      }
      if (done) throw new McpError(`The server closed the event stream without answering request ${id}.`);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseMessage(text: string): RpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function flattenResult(result: Record<string, any>): ToolOutput {
  const texts: string[] = [];
  const images: string[] = [];
  for (const item of Array.isArray(result.content) ? result.content : []) {
    if (item?.type === 'text' && typeof item.text === 'string') texts.push(item.text);
    else if (item?.type === 'image' && typeof item.data === 'string') images.push(item.data);
    else if (item?.type === 'resource' && typeof item.resource?.text === 'string') texts.push(item.resource.text);
    else texts.push(`[${item?.type ?? 'unknown'} content]`);
  }
  let text = texts.join('\n');
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…[truncated]`;
  return { text, images, isError: result.isError === true };
}

export interface ConnectorToolset {
  tools: ToolSchema[];
  has(name: string): boolean;
  readOnly(name: string): boolean;
  label(name: string): string;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput>;
  /** One line per connector that could not list its tools, e.g. 'Notion: <message>'. */
  errors: string[];
}

export async function loadToolset(connectors: Connector[], signal?: AbortSignal): Promise<ConnectorToolset> {
  const enabled = connectors.filter((c) => c.enabled);
  const clients = enabled.map((c) => new McpClient(c.url, c.headers));
  // Settled one by one: a dead server must not take the other connectors' tools with it.
  const listed = await Promise.allSettled(clients.map((client) => client.listTools(signal)));
  signal?.throwIfAborted();

  const entries = new Map<string, { client: McpClient; tool: McpTool; label: string }>();
  const tools: ToolSchema[] = [];
  const errors: string[] = [];
  listed.forEach((outcome, i) => {
    const connector = enabled[i]!;
    if (outcome.status === 'rejected') {
      const reason: unknown = outcome.reason;
      errors.push(`${connector.name}: ${reason instanceof Error ? reason.message : String(reason)}`);
      return;
    }
    for (const tool of outcome.value) {
      const name = uniqueName(`${slug(connector.name)}__${tool.name}`, entries);
      entries.set(name, { client: clients[i]!, tool, label: `${connector.name} · ${tool.name}` });
      tools.push({
        type: 'function',
        function: {
          name,
          description: `[${connector.name}] ${tool.description.trim().slice(0, 500)}`.trim(),
          parameters: toParameters(tool.inputSchema),
        },
      });
    }
  });

  return {
    tools,
    errors,
    has: (name) => entries.has(name),
    readOnly: (name) => entries.get(name)?.tool.readOnly === true,
    label: (name) => entries.get(name)?.label ?? name,
    async call(name, args, callSignal) {
      const entry = entries.get(name);
      if (!entry) throw new McpError(`No connector has a tool called ${name}.`);
      return entry.client.callTool(entry.tool.name, args, callSignal);
    },
  };
}

/** Lowercase and capped, so a long connector name leaves room for the tool name in 64 characters. */
function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'connector';
}

/** Tool names must match [A-Za-z0-9_-]{1,64}; a clash after truncation gets a numeric suffix. */
function uniqueName(raw: string, taken: Map<string, unknown>): string {
  const base = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 63 - String(n).length)}_${n}`;
  return name;
}

/** Ollama wants an object at the top; nested schemas pass through as the server wrote them. */
function toParameters(schema: Record<string, unknown>): ToolSchema['function']['parameters'] {
  return {
    type: 'object',
    properties: (isObject(schema.properties) ? schema.properties : {}) as Record<string, JsonSchemaProperty>,
    required: Array.isArray(schema.required) ? (schema.required as string[]) : undefined,
  };
}

/**
 * Connectors carry tokens in their headers, so they live in storage.local:
 * storage.sync would copy them to every machine the profile signs in on.
 */
export async function loadConnectors(): Promise<Connector[]> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return coerceConnectors(stored?.[STORAGE_KEY]);
}

export async function saveConnectors(list: Connector[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: coerceConnectors(list) });
}

/** Storage is not trusted: an entry without an id, a name and an http(s) URL is dropped. */
function coerceConnectors(input: unknown): Connector[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((raw: unknown): Connector[] => {
    if (!isObject(raw)) return [];
    const { id, name, url, headers, enabled } = raw;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim()) return [];
    if (typeof url !== 'string' || !isHttpUrl(url)) return [];
    return [
      {
        id,
        name: name.trim(),
        url: url.trim(),
        headers: isObject(headers)
          ? Object.fromEntries(Object.entries(headers).filter(([key, value]) => HEADER_NAME.test(key) && typeof value === 'string'))
          : {},
        enabled: enabled !== false,
      },
    ];
  });
}

function isHttpUrl(text: string): boolean {
  try {
    const { protocol } = new URL(text.trim());
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** One "Name: value" per line, as typed on the options page. Lines that are not a header are skipped. */
export function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const name = line.slice(0, colon).trim();
    if (HEADER_NAME.test(name)) headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
