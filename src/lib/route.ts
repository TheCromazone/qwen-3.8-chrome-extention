/**
 * Decides whether a message is a question to answer from the page or a task
 * to carry out in the browser, so there is no Ask / Agent switch to press.
 * Obvious phrasings are settled by pattern; the rest go to the model with a
 * two-value grammar, which is a few hundred milliseconds on a warm local model.
 */
import { createClient } from './client.ts';
import { collectStream, splitInlineThinking } from './ollama.ts';
import type { ModelCapabilities, RunMode, Settings } from './types.ts';

/** Imperatives that only make sense as actions in the browser. */
const ACT = new RegExp(
  '^(please\\s+|can you\\s+|could you\\s+)?(' +
    [
      'go to', 'open', 'navigate', 'click', 'press', 'tap', 'scroll', 'type', 'enter', 'fill (in|out)', 'submit',
      'buy', 'purchase', 'order', 'book', 'reserve', 'add .* to (the )?(cart|basket)', 'check ?out', 'sign (in|up)',
      'log ?in', 'reply', 'respond', 'send', 'post', 'upload', 'download', 'play', 'search (for|the)', 'look up',
      'find (me )?(the |a |an )?(cheapest|best|nearest|flight|hotel|price)', 'do it', 'draft .* (in|into) (the|this)',
      'put .* (in|into) (the|this)', 'switch to', 'close', 'delete', 'remove', 'cancel', 'apply', 'run',
    ].join('|') +
    ')\\b',
  'i',
);

/** Questions and requests that are answered from what is on the page. */
const ASK = new RegExp(
  '^(please\\s+|can you\\s+|could you\\s+)?(' +
    [
      'what', 'why', 'how', 'who', 'whom', 'whose', 'when', 'where', 'which', 'is', 'are', 'was', 'were', 'does', 'do',
      'did', 'has', 'have', 'should', 'would', 'will', 'summari[sz]e', 'sum up', 'tl;?dr', 'explain', 'describe',
      'translate', 'define', 'list', 'compare', 'tell me', 'give me', 'extract', 'quote', 'rewrite', 'proofread',
      'draft (a |an |the )?(reply|response|email|message|answer)', 'write',
    ].join('|') +
    ')\\b',
  'i',
);

/** Pattern-only decision; null when the phrasing is not clear enough to settle without the model. */
export function guessMode(text: string): RunMode | null {
  const t = text.trim();
  if (!t) return 'ask';
  if (ACT.test(t)) return 'agent';
  if (ASK.test(t) || t.endsWith('?')) return 'ask';
  return null;
}

const ROUTER_PROMPT = `You route messages for a browser assistant. Reply with JSON only: {"mode": "ask"} or {"mode": "agent"}.
"ask": the user wants an answer, summary, draft or explanation based on the page they are looking at. Nothing on the page needs to be clicked or typed.
"agent": the user wants something done in the browser: open a site, click, type into a form, search, buy, send, or carry out a multi-step task.
A follow-up that refers back to the previous message ("do the same for the 12th", "now the other one") is handled the way that message was.`;

/** The message before this one and how it was handled, for follow-ups that only make sense after it. */
export interface PreviousTurn {
  text: string;
  mode: RunMode;
}

const ROUTE_SCHEMA = {
  type: 'object',
  properties: { mode: { type: 'string', enum: ['ask', 'agent'] } },
  required: ['mode'],
};

/**
 * The model's choice. A server that cannot enforce the grammar may wrap the
 * JSON in a code fence, cut it short, or answer with the bare word.
 */
export function readMode(content: string): RunMode {
  const text = splitInlineThinking(content).content;
  const found = /"mode"\s*:\s*"(ask|agent)"/.exec(text) ?? /\b(ask|agent)\b/.exec(text);
  return found?.[1] === 'agent' ? 'agent' : 'ask';
}

export async function decideMode(
  text: string,
  settings: Settings,
  capabilities: ModelCapabilities | null,
  signal?: AbortSignal,
  previous?: PreviousTurn,
): Promise<RunMode> {
  const guess = guessMode(text);
  if (guess) return guess;
  const before = previous
    ? `Previous message, handled as ${previous.mode === 'agent' ? 'a task ("agent")' : 'a question ("ask")'}: ${previous.text.slice(0, 300)}\n\n`
    : '';
  try {
    const stream = createClient(settings).chat(
      {
        model: settings.model,
        messages: [
          { role: 'system', content: ROUTER_PROMPT },
          { role: 'user', content: `${before}Message to route: ${text}` },
        ],
        format: ROUTE_SCHEMA,
        ...(capabilities?.thinking ? { think: false } : {}),
        keep_alive: settings.keepAlive,
        // num_ctx must match every other call: Ollama reloads the model when it
        // changes, which measured 14s here and 23s more for the next real request.
        options: { temperature: 0, num_ctx: settings.numCtx, num_predict: 20 },
      },
      signal,
    );
    return readMode((await collectStream(stream)).content);
  } catch {
    // An unreachable model is reported by the run itself; answering from the page is the safe default.
    return 'ask';
  }
}
