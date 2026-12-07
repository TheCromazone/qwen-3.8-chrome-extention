/**
 * Client for OpenAI-compatible servers (LM Studio, llama.cpp, vLLM, OpenRouter)
 * with the same surface as OllamaClient, so callers can swap one for the other.
 * Requests go out in OpenAI's shape and stream chunks come back in Ollama's.
 */
import type { ChatChunk, ChatMessage, ChatRequest, ModelCapabilities, ToolCall } from './types.ts';
import { OllamaError, normalizeBaseUrl, type ListedModel } from './ollama.ts';

/** What the agent loop tests error messages against to spot a context overflow. */
const OVERFLOW = /exceed_context_size|context size|context length|maximum context/i;

/**
 * Servers word an overflow differently ("too many tokens", a phrase past the
 * 400-character cut). Name it in terms the caller's check recognises.
 */
function overflowHint(message: string, raw: string): string {
  if (OVERFLOW.test(message)) return message;
  return /too many tokens|context length|maximum context|context size|context window/i.test(raw)
    ? `${message} (context length exceeded)`
    : message;
}

/**
 * Fields a request works without. Servers differ on them: Colibrì's Qwen3.8
 * engine refuses a JSON schema, OpenAI refuses enable_thinking, and some
 * engines refuse reasoning_effort. A server that answers 400 is asked again
 * without them.
 */
const OPTIONAL = ['response_format', 'enable_thinking', 'reasoning_effort'] as const;

/** What each server and model refused, so only the first request pays to find out. Lives as long as the panel. */
const refused = new Map<string, Set<string>>();

export class OpenAIClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  /** `baseUrl` already ends in /v1, e.g. http://localhost:1234/v1. */
  constructor(baseUrl: string, apiKey = '') {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.apiKey = apiKey;
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    // Local servers need no key, and some reject a malformed empty one.
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new OllamaError(
        'unreachable',
        `Could not reach ${this.baseUrl} (${detail}). Check that the server is running and the URL in settings ends in /v1.`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new OllamaError('http', overflowHint(`${this.baseUrl} returned ${res.status}: ${text.slice(0, 400)}`, text), res.status);
    }
    return res;
  }

  /** Posts a chat request, dropping the optional fields this server refuses. */
  private async complete(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const key = `${this.baseUrl} ${String(body.model)}`;
    const known = new Set(refused.get(key));
    const drop = (field: string) => {
      // A model that cannot be told not to think needs room to finish thinking
      // before it answers, so the short cap on a plan or a route goes with the switch.
      if (field === 'enable_thinking' && field in body) delete body.max_tokens;
      delete body[field];
    };
    for (const field of known) drop(field);
    const post = () => this.send('/chat/completions', { method: 'POST', body: JSON.stringify(body), signal });
    for (;;) {
      try {
        const res = await post();
        if (known.size) refused.set(key, known);
        return res;
      } catch (error) {
        const sent = OPTIONAL.filter((field) => field in body);
        const refusal = error instanceof OllamaError && (error.status === 400 || error.status === 422) && !OVERFLOW.test(error.message);
        if (!refusal || !sent.length) throw error;
        // ponytail: a refusal that names no field drops all three, so the server
        // loses the ones it would have taken. Drop one at a time if that bites.
        const named = sent.filter((field) => error.message.includes(field));
        for (const field of named.length ? named : sent) {
          drop(field);
          known.add(field);
        }
      }
    }
  }

  /** Cheap reachability check used by the settings page. */
  async listModels(signal?: AbortSignal): Promise<ListedModel[]> {
    const res = await this.send('/models', { signal });
    const body = parseEvent(await res.text()) as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).map((m) => ({ name: String(m.id ?? ''), size: 0, parameterSize: null }));
  }

  /**
   * There is no standard capability endpoint, so assume the most: a server
   * that cannot take images or tools answers with a 400 that says so, and one
   * that cannot take the thinking fields is asked again without them.
   */
  async capabilities(model: string, _signal?: AbortSignal): Promise<ModelCapabilities> {
    return { model, vision: true, tools: true, thinking: true, raw: ['openai-compatible'], contextLength: null, parameterSize: null };
  }

  /** The server owns model loading and context size; there is nothing to warm. */
  async warm(_model: string, _keepAlive: string | number, _numCtx: number, _signal?: AbortSignal): Promise<boolean> {
    return false;
  }

  /**
   * Streams a chat completion as Ollama-shaped chunks. Tool calls arrive in
   * fragments, so they are assembled here and delivered whole on the done chunk.
   */
  async *chat(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ChatChunk> {
    const res = await this.complete(toOpenAIRequest(request), signal);
    const { model } = request;
    const base = this.baseUrl;
    const calls: Array<{ name: string; args: string }> = [];
    let finished = false;

    const done = (reason: string): ChatChunk => {
      finished = true;
      const toolCalls: ToolCall[] = calls
        .filter(Boolean)
        .map((c) => ({ function: { name: c.name, arguments: parseArgs(c.args) } }));
      return {
        model,
        created_at: '',
        message: { role: 'assistant', content: '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        done: true,
        done_reason: reason,
      };
    };

    function* onEvent(event: Record<string, any>): Generator<ChatChunk> {
      if (event.error) {
        const message = typeof event.error === 'string' ? event.error : String(event.error.message ?? JSON.stringify(event.error));
        throw new OllamaError('http', overflowHint(`${base} error: ${message}`, message));
      }
      const choice = event.choices?.[0];
      const delta = choice?.delta ?? {};
      const content = typeof delta.content === 'string' ? delta.content : '';
      // Servers disagree on the field name; some send both with the same text.
      const reasoning = [delta.reasoning_content, delta.reasoning].find((r): r is string => typeof r === 'string' && r !== '') ?? '';
      if (content || reasoning) {
        yield { model, created_at: '', message: { role: 'assistant', content, ...(reasoning ? { thinking: reasoning } : {}) }, done: false };
      }
      for (const fragment of delta.tool_calls ?? []) {
        const fn = fragment.function ?? {};
        // Fragments of one call share an index; a server that omits it sends each call whole.
        const i = typeof fragment.index === 'number' ? fragment.index : fn.name ? calls.length : Math.max(0, calls.length - 1);
        const call = (calls[i] ??= { name: '', args: '' });
        if (typeof fn.name === 'string' && fn.name) call.name = fn.name;
        if (fn.arguments !== undefined) call.args += typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
      }
      if (choice?.finish_reason) yield done(choice.finish_reason);
    }

    if (res.headers.get('content-type')?.includes('application/json')) {
      // Some servers ignore stream: true and answer with one completion; read its message as a single delta.
      const body = parseEvent(await res.text());
      const choice = body.choices?.[0];
      yield* onEvent({ ...body, choices: [{ delta: choice?.message, finish_reason: choice?.finish_reason || 'stop' }] });
      return;
    }
    if (!res.body) throw new OllamaError('protocol', `${base} response had no body to stream.`);

    // Server-sent events: `data:` lines, each event ended by a blank line.
    let data: string[] = [];
    for await (const line of readLines(res.body)) {
      if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
        continue;
      }
      if (line !== '' || !data.length) continue; // comments, other fields, stray blank lines
      const payload = data.join('\n');
      data = [];
      if (payload === '[DONE]') break;
      yield* onEvent(parseEvent(payload));
      if (finished) return;
    }
    if (!finished) yield done('stop');
  }
}

function toOpenAIRequest(request: ChatRequest): Record<string, unknown> {
  // ponytail: num_ctx and keep_alive have no OpenAI equivalent; the server's own settings apply.
  const body: Record<string, unknown> = { model: request.model, messages: toOpenAIMessages(request.messages), stream: true };
  if (request.tools?.length) body.tools = request.tools;
  // Without these a thinking model reasons at its default depth on every step,
  // and a short max_tokens is spent before the answer starts. enable_thinking
  // is Qwen's switch, which Colibrì reads; reasoning_effort is OpenAI's own.
  if (request.think === false) body.enable_thinking = false;
  else if (typeof request.think === 'string') body.reasoning_effort = request.think;
  if (request.format === 'json') body.response_format = { type: 'json_object' };
  else if (request.format) body.response_format = { type: 'json_schema', json_schema: { name: 'reply', schema: request.format, strict: false } };
  const options = request.options;
  if (options?.temperature !== undefined) body.temperature = options.temperature;
  if (options?.num_predict !== undefined) body.max_tokens = options.num_predict;
  if (options?.top_p !== undefined) body.top_p = options.top_p;
  return body;
}

/**
 * OpenAI pairs each tool result with its call by id, which Ollama messages do
 * not carry. Calls get sequential ids and results answer them in order.
 */
function toOpenAIMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let issued = 0;
  let unanswered: string[] = [];
  // Most servers reject images in tool messages, and a user message between
  // two tool results breaks the pairing, so screenshots wait for the run to end.
  let screenshots: Array<Record<string, unknown>> = [];

  for (const m of messages) {
    if (m.role !== 'tool' && screenshots.length) {
      out.push(...screenshots);
      screenshots = [];
    }
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: unanswered.shift() ?? `call_${issued}`, content: m.content });
      if (m.images?.length) screenshots.push({ role: 'user', content: withImages('Screenshot from the previous tool call.', m.images) });
    } else if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = m.tool_calls.map(() => `call_${++issued}`);
      unanswered = [...ids];
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls.map((c, i) => ({
          id: ids[i],
          type: 'function',
          function: { name: c.function.name, arguments: JSON.stringify(c.function.arguments ?? {}) },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.images?.length ? withImages(m.content, m.images) : m.content });
    }
  }
  out.push(...screenshots);
  return out;
}

/** Ollama sends bare base64; OpenAI wants content parts with data URLs. */
function withImages(text: string, images: string[]): Array<Record<string, unknown>> {
  return [
    { type: 'text', text },
    ...images.map((b64) => ({
      type: 'image_url',
      image_url: { url: `data:${b64.startsWith('iVBOR') ? 'image/png' : 'image/jpeg'};base64,${b64}` },
    })),
  ];
}

function parseEvent(payload: string): Record<string, any> {
  try {
    return (JSON.parse(payload) as Record<string, any> | null) ?? {};
  } catch {
    throw new OllamaError('protocol', `The server sent something that was not JSON: ${payload.slice(0, 200)}`);
  }
}

/** A model that writes broken JSON arguments gets an empty call, which the agent reports back to it. */
function parseArgs(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Lines of a streamed body. A network chunk can split a line, so buffer like the Ollama client does. */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        yield buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) yield buffer.replace(/\r$/, '');
    yield ''; // ends an event the server did not terminate
  } finally {
    // Stopping at finish_reason leaves the tail unread; drop the connection rather than hold it.
    await reader.cancel().catch(() => {});
  }
}
