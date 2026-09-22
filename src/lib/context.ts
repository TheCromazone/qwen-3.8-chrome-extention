/**
 * Keeps a long agent conversation inside the model's context window.
 *
 * Every step appends a full observation — page text, element list, sometimes
 * a screenshot — so a run with no step limit grows until Ollama refuses the
 * request. The model only ever acts on the newest observation (element numbers
 * are regenerated each time), so older ones can be cut down to a one-line
 * reminder of what happened without changing what the model can do next.
 */
import type { ChatMessage } from './types.ts';

/** Local Qwen tokenizers land near 3.5 characters per token on page text and element lists. */
const CHARS_PER_TOKEN = 3.5;
/** Rough cost of one base64 PNG screenshot in tokens, for the estimate only. */
const IMAGE_TOKENS = 1200;
/** Messages before this index are the system prompt and the task; never touched. */
const FIXED_PREFIX = 2;

export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  let images = 0;
  for (const m of messages) {
    chars += m.content.length + (m.thinking?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
    images += m.images?.length ?? 0;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

function clip(line: string): string {
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * The first line (what the action did) and where it landed (title and URL), so
 * a trimmed history still reads as a trail of pages the model can refer back to.
 */
function stub(message: ChatMessage): ChatMessage {
  const { images: _images, ...rest } = message;
  const lines = message.content.split('\n');
  const kept = new Set([lines.find((l) => l.trim()) ?? '', ...lines.filter((l) => /^(Page now|Starting page|URL): /.test(l))]);
  return { ...rest, content: `${[...kept].map(clip).join('\n')}\n[earlier observation trimmed to save context]` };
}

/**
 * Returns a copy of `messages` that fits `budgetTokens`. The last `keepRecent`
 * tool results stay whole; older ones become stubs and lose their images. If
 * that is still too big, only the newest result is kept whole and the long
 * user-role observations (the starting page) are stubbed as well.
 */
export function compactMessages(messages: ChatMessage[], budgetTokens: number, keepRecent = 3): ChatMessage[] {
  const pass = (recent: number, stubUserObservations: boolean): ChatMessage[] => {
    const toolIndexes = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= FIXED_PREFIX);
    const keep = new Set(toolIndexes.slice(-recent));
    return messages.map((m, i) => {
      if (i < FIXED_PREFIX) return m;
      if (m.role === 'tool') return keep.has(i) ? m : stub(m);
      if (stubUserObservations && m.role === 'user' && m.content.length > 400) return stub(m);
      return m;
    });
  };

  if (estimateTokens(messages) <= budgetTokens) return messages;
  const light = pass(keepRecent, false);
  if (estimateTokens(light) <= budgetTokens) return light;
  return pass(1, true);
}
