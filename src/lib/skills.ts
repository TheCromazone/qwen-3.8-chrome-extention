/**
 * Skills: saved prompts the user runs with /name, the way Gemini in Chrome's
 * skills work (glic's createSkill / getSkillPreviews). A prompt may hold
 * {input} or {input:default}, filled from whatever follows the command.
 * They are the user's own words, so they go through the router like anything
 * typed: a skill can be a question or a task.
 */
export interface Skill {
  id: string;
  name: string;
  icon: string;
  prompt: string;
}

const KEY = 'skills';

export const DEFAULT_SKILLS: Skill[] = [
  { id: 'summarize', name: 'Summarize', icon: '📝', prompt: 'Summarize this page in five bullet points, then one sentence on why it matters. {input}' },
  { id: 'takeaways', name: 'Key takeaways', icon: '🔑', prompt: 'What are the key takeaways of this page? Quote the passages they come from. {input}' },
  { id: 'simplify', name: 'Explain simply', icon: '🧒', prompt: 'Explain this page in plain words, as if to a curious twelve-year-old. {input}' },
  { id: 'translate', name: 'Translate', icon: '🌐', prompt: 'Translate the main content of this page into {input:English}.' },
  { id: 'reply', name: 'Draft a reply', icon: '✉️', prompt: 'Draft a reply to the message on this page. {input:Keep it short and friendly.}' },
  { id: 'compare', name: 'Compare tabs', icon: '⚖️', prompt: 'Compare my open tabs and tell me which is the better choice and why. {input}' },
  { id: 'factcheck', name: 'Fact check', icon: '🔎', prompt: 'Check the main claims on this page. Say which look doubtful and why, quoting each claim.' },
  { id: 'moments', name: 'Key moments', icon: '🎬', prompt: 'List the key moments of this video with timestamps. {input}' },
];

export async function loadSkills(): Promise<Skill[]> {
  const stored = (await chrome.storage.local.get(KEY))?.[KEY];
  // Never saved: the defaults. Saved, even empty: the user's list, so deleting a default sticks.
  if (!Array.isArray(stored)) return DEFAULT_SKILLS;
  return stored.filter(
    (s): s is Skill => s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.prompt === 'string' && s.prompt.trim(),
  ).map((s) => ({ ...s, icon: typeof s.icon === 'string' && s.icon ? s.icon : '✦' }));
}

export async function saveSkills(skills: Skill[]): Promise<void> {
  await chrome.storage.local.set({ [KEY]: skills });
}

/** The command a skill answers to: "Explain simply" is /explain-simply. */
export function commandOf(skill: Pick<Skill, 'name'>): string {
  return skill.name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';
}

/** Skills whose command or name starts with, then contains, the query. */
export function matchSkills(skills: Skill[], query: string): Skill[] {
  const q = query.toLowerCase();
  const starts = skills.filter((s) => commandOf(s).startsWith(q) || s.name.toLowerCase().startsWith(q));
  const contains = skills.filter((s) => !starts.includes(s) && (commandOf(s).includes(q) || s.name.toLowerCase().includes(q)));
  return [...starts, ...contains];
}

/**
 * "/translate Spanish" becomes the Translate skill's prompt with {input}
 * filled. Null when the message is not a skill command, so it is sent as typed.
 */
export function expandSkillCommand(text: string, skills: Skill[]): { skill: Skill; prompt: string } | null {
  const match = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const skill = skills.find((s) => commandOf(s) === match[1]!.toLowerCase());
  if (!skill) return null;
  const rest = (match[2] ?? '').trim();
  let used = false;
  const filled = skill.prompt.replace(/\{input(?::([^}]*))?\}/g, (_all, fallback: string | undefined) => {
    used = true;
    return rest || fallback || '';
  });
  const prompt = (used || !rest ? filled : `${filled}\n\n${rest}`).replace(/[ \t]+$/gm, '').trim();
  return { skill, prompt };
}

/** A skill made from a prompt the user sent, named after its first words. */
export function skillFromPrompt(prompt: string, existing: Skill[]): Skill {
  const words = prompt.replace(/\s+/g, ' ').trim().split(' ').slice(0, 4).join(' ').replace(/[^\p{L}\p{N} ]/gu, '');
  let name = words ? words[0]!.toUpperCase() + words.slice(1) : 'My skill';
  for (let n = 2; existing.some((s) => commandOf(s) === commandOf({ name })); n++) name = `${words || 'My skill'} ${n}`;
  return { id: `s${Date.now().toString(36)}`, name, icon: '✦', prompt: prompt.trim() };
}
