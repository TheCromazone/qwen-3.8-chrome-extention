/**
 * Saved conversations, for glic's registerConversation / switchConversation.
 * Only the turns are kept (what the model is told on a follow-up), in
 * chrome.storage.local; a task's step timeline stays in the last-run journal.
 */
export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

export interface Chat {
  id: string;
  title: string;
  at: number;
  turns: Turn[];
}

const KEY = 'chats';
const MAX_CHATS = 40;
const MAX_TURN_CHARS = 12_000;

export async function loadChats(): Promise<Chat[]> {
  try {
    const stored = (await chrome.storage.local.get(KEY))?.[KEY];
    return Array.isArray(stored) ? stored.filter((c): c is Chat => c && typeof c.id === 'string' && Array.isArray(c.turns)) : [];
  } catch {
    return [];
  }
}

/** Writes this chat to the top of the list, newest first, dropping the oldest past the cap. */
export async function saveChat(chat: Chat): Promise<void> {
  if (!chat.turns.length) return;
  const turns = chat.turns.map((t) => (t.content.length > MAX_TURN_CHARS ? { ...t, content: `${t.content.slice(0, MAX_TURN_CHARS)}…` } : t));
  const rest = (await loadChats()).filter((c) => c.id !== chat.id);
  try {
    await chrome.storage.local.set({ [KEY]: [{ ...chat, turns }, ...rest].slice(0, MAX_CHATS) });
  } catch {
    /* storage full; the chat still shows while the panel is open */
  }
}

export async function deleteChat(id: string): Promise<void> {
  await chrome.storage.local.set({ [KEY]: (await loadChats()).filter((c) => c.id !== id) });
}

export function chatTitle(firstMessage: string): string {
  const line = firstMessage.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || 'Untitled chat';
}
