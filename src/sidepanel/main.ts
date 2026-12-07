/**
 * Side panel controller. The agent loop runs here rather than in the service
 * worker, so a long task survives for as long as the panel is open. Each run's
 * steps are also written to extension storage as they happen, so closing and
 * reopening the panel shows what the last run did rather than a blank pane.
 *
 * There is no Ask / Agent switch: each message is routed by lib/route.ts. A
 * task is drawn as a timeline — a "Thinking" step that becomes the action it
 * chose, a connector that lights up behind the agent — under a plan card, and
 * it ends with a summary and a Task done badge. While it runs the composer
 * steers it: a message is queued and read before the next step. The agent
 * stays on the tab it started in; the chip above the composer names that tab
 * and jumps to it.
 */
import { CONFIRM_TIMEOUT_MS, runAgent, type AgentResult } from '../lib/agent.ts';
import { parseMentions, type App } from '../lib/apps.ts';
import { askAboutPage, type AskResult } from '../lib/ask.ts';
import { createClient } from '../lib/client.ts';
import { humanizeStep } from '../lib/humanize.ts';
import { loadConnectors, loadToolset, type Connector } from '../lib/mcp.ts';
import { OllamaError } from '../lib/ollama.ts';
import { decideMode } from '../lib/route.ts';
import { loadSettings, onSettingsChanged, saveSettings } from '../lib/settings.ts';
import { commandOf, expandSkillCommand, loadSkills, saveSkills, skillFromPrompt, type Skill } from '../lib/skills.ts';
import { modelSuggestions, pageSuggestions } from '../lib/suggestions.ts';
import { activeTab, captureRegion, highlightOnPage, imageToBase64, listTabs, openTab, overlay, readPage, seekVideo } from '../lib/tab-driver.ts';
import type { AgentStep, ConfirmationKind, ModelCapabilities, ReasoningEffort, RunMode, Settings } from '../lib/types.ts';
import { isYouTubeWatchPage } from '../content/youtube.ts';
import { installTestBridge, journalEntryFor, toJournal, type Confirmation } from './bridge.ts';
import { chatTitle, deleteChat, loadChats, saveChat, type Chat } from './chats.ts';
import { Composer } from './composer.ts';
import { renderMarkdown, type MarkdownOptions } from './markdown.ts';
import { speak, startDictation, stopSpeaking, type Dictation } from './voice.ts';

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const ui = {
  settings: el<HTMLButtonElement>('open-settings'),
  newChat: el<HTMLButtonElement>('new-chat'),
  empty: el<HTMLDivElement>('empty'),
  status: el<HTMLParagraphElement>('status'),
  error: el<HTMLDivElement>('error'),
  errorText: el<HTMLParagraphElement>('error-text'),
  errorRetry: el<HTMLButtonElement>('error-retry'),
  errorReload: el<HTMLButtonElement>('error-reload'),
  transcript: el<HTMLElement>('transcript'),
  composer: el<HTMLFormElement>('composer'),
  input: el<HTMLTextAreaElement>('input'),
  send: el<HTMLButtonElement>('send'),
  stop: el<HTMLButtonElement>('stop'),
  takeover: el<HTMLButtonElement>('takeover'),
  contextNote: el<HTMLSpanElement>('context-note'),
  confirm: el<HTMLDivElement>('confirm'),
  confirmTitle: el<HTMLSpanElement>('confirm-title'),
  confirmIcon: el<HTMLSpanElement>('confirm-icon'),
  confirmText: el<HTMLParagraphElement>('confirm-text'),
  confirmAllow: el<HTMLButtonElement>('confirm-allow'),
  confirmDeny: el<HTMLButtonElement>('confirm-deny'),
  plan: el<HTMLDivElement>('plan'),
  planText: el<HTMLParagraphElement>('plan-text'),
  planStart: el<HTMLButtonElement>('plan-start'),
  planCancel: el<HTMLButtonElement>('plan-cancel'),
  paused: el<HTMLDivElement>('paused'),
  pausedResume: el<HTMLButtonElement>('paused-resume'),
  pausedStop: el<HTMLButtonElement>('paused-stop'),
  sharing: el<HTMLButtonElement>('sharing'),
  sharingText: el<HTMLSpanElement>('sharing-text'),
  bypassNote: el<HTMLSpanElement>('bypass-note'),
  openHistory: el<HTMLButtonElement>('open-history'),
  historyPanel: el<HTMLDivElement>('history'),
  historyList: el<HTMLDivElement>('history-list'),
  suggestions: el<HTMLDivElement>('suggestions'),
  mic: el<HTMLButtonElement>('mic'),
  region: el<HTMLButtonElement>('region'),
  modelPick: el<HTMLSelectElement>('model-pick'),
  effortPick: el<HTMLSelectElement>('effort-pick'),
};

let settings: Settings = await loadSettings();
let capabilities: ModelCapabilities | null = null;
let controller: AbortController | null = null;
const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
let skills: Skill[] = await loadSkills().catch(() => [] as Skill[]);
let connectors: Connector[] = await loadConnectors().catch(() => [] as Connector[]);
/** This conversation's id and title in the saved chats. */
let chatId = newChatId();
let chatTitleText = '';
/** The page-suggestions request in flight, cancelled when a run starts. */
let suggestAbort: AbortController | null = null;
/** Set when the message was spoken, so the answer is read back. */
let spoken = false;

function newChatId(): string {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const composer = new Composer(
  { input: ui.input, picker: el('picker'), pins: el('pins'), attachments: el('attachments') },
  {
    skills: () => skills,
    connectors: () => connectors.filter((c) => c.enabled).map((c) => c.name),
    tabs: () => listTabs(),
    manageSkills: () => void chrome.tabs.create({ url: chrome.runtime.getURL('options/index.html#skills') }),
    notice: (text) => setStatus(text),
  },
);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.skills) void loadSkills().then((next) => (skills = next, void refreshSuggestions()));
  if (changes.connectors) void loadConnectors().then((next) => (connectors = next));
});
/** The tab a task is running in, so the chip can name it and the badge can mark it. */
let runTab: { id: number; windowId: number | undefined; title: string } | null = null;
/** What Retry re-runs after an error. */
let lastRequest: { text: string; mode: RunMode } | null = null;

onSettingsChanged((next) => {
  settings = next;
  capabilities = null;
  refreshBypassNote();
  void probeCapabilities();
});

/** Bypass is loud on purpose: a run that never asks should never be a surprise. */
function refreshBypassNote(): void {
  ui.bypassNote.hidden = !settings.bypassPermissions;
}

/* ---------------------------------------------------------------- rendering */

function setStatus(text: string, isError = false): void {
  ui.status.textContent = text;
  ui.status.classList.toggle('is-error', isError);
}

const WAITING = 'Waiting for the model: it may be loading, or busy with another request.';

/**
 * Says so when the model has not responded for a few seconds, which is a load
 * (15-25s for a 27B model, over a minute cold for Qwen4-35B) or Ollama serving
 * someone else, not a hang. Returns
 * the function to call once it responds.
 */
function slowModelHint(): () => void {
  const before = ui.status.textContent ?? '';
  let shown = false;
  const timer = setTimeout(() => {
    shown = true;
    setStatus(WAITING);
  }, 5000);
  return () => {
    clearTimeout(timer);
    if (shown && ui.status.textContent === WAITING) setStatus(before);
    shown = false;
  };
}

function showError(text: string, canRetry = Boolean(lastRequest)): void {
  ui.errorText.textContent = text;
  ui.errorRetry.hidden = !canRetry;
  ui.error.hidden = false;
}

function hideError(): void {
  ui.error.hidden = true;
  ui.errorText.textContent = '';
}

function addMessage(role: 'user' | 'assistant' | 'error', text = ''): HTMLDivElement {
  const node = document.createElement('div');
  node.className = `msg ${role}`;
  if (role === 'assistant') {
    node.classList.add('md');
    renderMarkdown(node, text);
  } else {
    node.textContent = text;
  }
  ui.transcript.append(node);
  scrollToEnd();
  return node;
}

function textButton(label: string, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'text-button';
  button.textContent = label;
  button.addEventListener('click', () => onClick(button));
  return button;
}

/** A finished answer, with Copy, Listen and (given the prompt that led to it) Save as skill under it. */
function finishAnswer(node: HTMLElement, text: string, options: MarkdownOptions = {}, prompt?: string): void {
  renderMarkdown(node, text, options);
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  const copy = textButton('Copy', (button) => {
    navigator.clipboard.writeText(text.replace(/\s*\[\[[^\]]*\]\]/g, '')).then(
      () => {
        button.textContent = 'Copied';
        setTimeout(() => (button.textContent = 'Copy'), 1500);
      },
      () => (button.textContent = 'Could not copy'),
    );
  });
  const listen = textButton('Listen', (button) => {
    if (button.textContent === 'Stop') {
      stopSpeaking();
      button.textContent = 'Listen';
      return;
    }
    button.textContent = 'Stop';
    speak(text, () => (button.textContent = 'Listen'));
  });
  bar.append(copy, listen);
  if (prompt && !prompt.startsWith('/')) {
    bar.append(
      textButton('Save as skill', (button) => {
        const skill = skillFromPrompt(prompt, skills);
        skills = [...skills, skill];
        void saveSkills(skills);
        button.textContent = `Saved as /${commandOf(skill)}`;
        button.disabled = true;
      }),
    );
  }
  node.after(bar);
  scrollToEnd();
  if (spoken) {
    listen.textContent = 'Stop';
    speak(text, () => (listen.textContent = 'Listen'));
  }
}

/**
 * The model's reasoning, above the answer it leads to: "Thinking…" while it
 * streams, "Thought for 4s" after. Open as it streams when the setting asks
 * for it; either way the user can see the model is working before any answer.
 */
function thinkingBlock(answer: HTMLElement): { update: (text: string) => void; finish: () => void } {
  let details: HTMLDetailsElement | null = null;
  let summary: HTMLElement | null = null;
  let body: HTMLDivElement | null = null;
  // From the first reasoning token: reading the page and loading the model are not thinking.
  let started = 0;
  return {
    update(text) {
      if (!details) {
        started = Date.now();
        details = document.createElement('details');
        details.className = 'thinking is-live';
        details.open = settings.useThinking;
        summary = document.createElement('summary');
        summary.textContent = 'Thinking…';
        body = document.createElement('div');
        details.append(summary, body);
        answer.before(details);
      }
      body!.textContent = text;
      // The newest reasoning is what is worth reading; the start scrolls away.
      body!.scrollTop = body!.scrollHeight;
      scrollToEnd();
    },
    finish() {
      if (!details?.classList.contains('is-live')) return;
      details.classList.remove('is-live');
      summary!.textContent = `Thought for ${Math.max(1, Math.round((Date.now() - started) / 1000))}s`;
    },
  };
}

function addDivider(text: string): void {
  const node = document.createElement('div');
  node.className = 'divider';
  node.textContent = text;
  ui.transcript.append(node);
}

/** The one-line note under a message saying what the panel decided to do with it. */
function addRoute(text: string): void {
  const node = document.createElement('div');
  node.className = 'route';
  const mark = document.createElement('span');
  mark.className = 'brand-mark';
  mark.textContent = '✦';
  node.append(mark, document.createTextNode(text));
  ui.transcript.append(node);
  scrollToEnd();
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line.length > 90 ? `${line.slice(0, 90)}…` : line || '(empty)';
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function scrollToEnd(): void {
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
}

const INPUT_PLACEHOLDER = ui.input.placeholder;
const STEER_PLACEHOLDER = 'Steer the task: it reads this before its next step…';

/** A task takes messages while it runs, as a coding harness does; a question does not. */
function setRunning(running: boolean, agent = false): void {
  const steerable = running && agent;
  ui.send.disabled = running && !steerable;
  ui.send.textContent = steerable ? 'Steer' : 'Send';
  ui.newChat.disabled = running;
  ui.stop.hidden = !running;
  ui.takeover.hidden = !steerable;
  ui.input.disabled = running && !steerable;
  ui.input.placeholder = steerable ? STEER_PLACEHOLDER : INPUT_PLACEHOLDER;
  if (!running) hideConfirm();
}

/* --------------------------------------------------------------- timeline */

const ICON = {
  check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3 3 7-7"/></svg>',
  cross: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  dot: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.5" fill="currentColor"/></svg>',
  user: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.8-2.4 2.7-3.5 5-3.5s4.2 1.1 5 3.5"/></svg>',
};

interface RunView {
  root: HTMLDivElement;
  steps: HTMLDetailsElement;
  list: HTMLDivElement;
  /** The item in flight: "Thinking" while the model reasons, then the action it chose. */
  live: HTMLDivElement | null;
  /** The live item's reasoning, filled as tokens stream. */
  thought: HTMLDivElement | null;
}

let view: RunView | null = null;

function startRunView(task: string): void {
  const root = document.createElement('div');
  root.className = 'run';
  const head = document.createElement('div');
  head.className = 'run-head';
  const orb = document.createElement('span');
  orb.className = 'run-orb';
  orb.setAttribute('aria-hidden', 'true');
  const title = document.createElement('div');
  title.className = 'run-title';
  title.textContent = task.length > 48 ? `${task.slice(0, 47)}…` : task;
  head.append(orb, title);
  const steps = document.createElement('details');
  steps.className = 'steps';
  steps.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Show steps';
  const list = document.createElement('div');
  list.className = 'tl';
  steps.append(summary, list);
  root.append(head, steps);
  ui.transcript.append(root);
  view = { root, steps, list, live: null, thought: null };
  scrollToEnd();
}

function badge(text: string, variant: 'started' | 'done' | 'stopped'): void {
  const node = document.createElement('span');
  node.className = `run-badge is-${variant}`;
  node.textContent = text;
  if (variant === 'started' && view) {
    const note = document.createElement('p');
    note.className = 'run-note';
    note.textContent = 'Use the agent carefully and take over if needed. You are responsible for what it does.';
    view.root.insertBefore(note, view.steps);
    view.root.insertBefore(node, note);
  } else {
    (view?.root ?? ui.transcript).append(node);
  }
  scrollToEnd();
}

function timelineItem(title: string, status: 'live' | 'done' | 'refused' | 'note' | 'steer', at: number, description?: string): HTMLDivElement {
  const item = document.createElement('div');
  item.className = `tl-item is-${status}`;
  const line = document.createElement('span');
  line.className = 'tl-line';
  const icon = document.createElement('span');
  icon.className = 'tl-icon';
  // A live step's icon is the orb the stylesheet draws.
  icon.innerHTML = { live: '', done: ICON.check, refused: ICON.cross, note: ICON.dot, steer: ICON.user }[status];
  const body = document.createElement('div');
  body.className = 'tl-body';
  const head = document.createElement('div');
  head.className = 'tl-head';
  const heading = document.createElement('span');
  heading.className = 'tl-title';
  heading.textContent = title;
  const time = document.createElement('time');
  time.className = 'tl-time';
  time.textContent = clock(at);
  head.append(heading, time);
  body.append(head);
  if (description) {
    const desc = document.createElement('div');
    desc.className = 'tl-desc';
    desc.textContent = description;
    body.append(desc);
  }
  item.append(line, icon, body);
  return item;
}

function settleLiveStep(state: 'done' | 'refused', why?: string): void {
  if (!view?.live) return;
  const item = view.live;
  item.classList.remove('is-live', 'is-thinking');
  item.classList.add(`is-${state}`);
  const icon = item.querySelector<HTMLSpanElement>('.tl-icon');
  if (icon) icon.innerHTML = state === 'done' ? ICON.check : ICON.cross;
  endThought(item, true);
  if (why) {
    const desc = document.createElement('div');
    desc.className = 'tl-desc';
    desc.textContent = why;
    item.querySelector('.tl-body')?.append(desc);
  }
  view.live = null;
  view.thought = null;
}

/**
 * Where the model's reasoning goes: under a live "Thinking" step that becomes
 * the action it decides on, so a thought sits with the step it led to. The
 * step before it is finished by then: its result is what the model is reading.
 */
function thoughtBody(at: number, streaming: boolean): HTMLDivElement {
  if (view?.thought) return view.thought;
  settleLiveStep('done');
  const item = timelineItem('Thinking', 'live', at);
  item.classList.add('is-thinking');
  const details = document.createElement('details');
  details.className = 'tl-thought is-live';
  details.open = true;
  if (streaming) details.dataset.started = String(at);
  const summary = document.createElement('summary');
  summary.textContent = 'Thinking';
  const body = document.createElement('div');
  body.className = 'tl-thought-body';
  details.append(summary, body);
  item.querySelector('.tl-body')!.append(details);
  (view?.list ?? ui.transcript).append(item);
  if (view) {
    view.live = item;
    view.thought = body;
  }
  return body;
}

/** One streamed piece of reasoning, which the stylesheet brings in out of a blur. */
function streamThought(token: string): void {
  const body = thoughtBody(Date.now(), true);
  const piece = document.createElement('span');
  piece.className = 'tk';
  piece.textContent = token;
  body.append(piece);
  body.scrollTop = body.scrollHeight;
  scrollToEnd();
}

/** Stops a thought streaming: "Thought for 4s", plain text again, and folded away once its step is over. */
function endThought(item: HTMLElement, fold: boolean): void {
  const thought = item.querySelector<HTMLDetailsElement>('.tl-thought');
  if (!thought) return;
  if (thought.classList.contains('is-live')) {
    thought.classList.remove('is-live');
    const body = thought.querySelector('.tl-thought-body');
    if (body) body.textContent = body.textContent;
    const started = Number(thought.dataset.started);
    thought.querySelector('summary')!.textContent = started
      ? `Thought for ${Math.max(1, Math.round((Date.now() - started) / 1000))}s`
      : 'Thought';
  }
  if (fold) thought.open = false;
}

/** A message the user sent mid-task, in the timeline where the agent reads it. */
function steerItem(text: string, at: number, state: 'queued' | 'read'): HTMLDivElement {
  const item = timelineItem(state === 'queued' ? 'You · waiting for the next step' : 'You', 'steer', at, text);
  item.classList.add(`is-${state}`);
  return item;
}

function note(text: string, status: 'note' | 'refused' = 'note'): void {
  const item = timelineItem(text, status, Date.now());
  (view?.list ?? ui.transcript).append(item);
  scrollToEnd();
}

function renderStep(step: AgentStep): void {
  // Any step arriving while a confirmation is showing means the loop has moved
  // on — answered, or timed out — so the prompt is stale.
  if (pending) hideConfirm();
  if (!view) startRunView(currentRun?.task ?? '');
  const run = view!;

  switch (step.kind) {
    case 'plan':
      return; // the plan card draws it
    case 'thinking':
      // Streamed tokens usually filled it already; the whole step only lands when nothing streamed, or on a restored run.
      if (run.thought?.textContent) return;
      thoughtBody(step.at, false).textContent = step.text;
      return;
    case 'tool_call': {
      const human = humanizeStep(step.toolName ?? '', step.toolArgs ?? {}, step.target);
      // The "Thinking" step becomes the action it decided on, its reasoning still open under it.
      if (run.live?.classList.contains('is-thinking')) {
        run.live.classList.remove('is-thinking');
        run.live.querySelector('.tl-title')!.textContent = human.title;
        endThought(run.live, false);
      } else {
        settleLiveStep('done');
        run.live = timelineItem(human.title, 'live', step.at);
        run.list.append(run.live);
      }
      run.thought = null;
      scrollToEnd();
      return;
    }
    case 'steer': {
      settleLiveStep('done');
      // The oldest message still waiting is the one the agent just read; a restored run draws it afresh.
      const queued = ui.transcript.querySelector<HTMLDivElement>('.tl-item.is-steer.is-queued');
      const item = queued ?? steerItem(step.text, step.at, 'read');
      item.classList.replace('is-queued', 'is-read');
      item.querySelector('.tl-title')!.textContent = 'You';
      run.list.append(item);
      if (controller) setStatus('Working…');
      scrollToEnd();
      return;
    }
    case 'tool_result': {
      if (!run.live) return;
      const details = document.createElement('details');
      details.className = 'tl-detail';
      const summary = document.createElement('summary');
      summary.textContent = firstLine(step.text);
      const pre = document.createElement('pre');
      pre.textContent = step.text;
      details.append(summary, pre);
      run.live.querySelector('.tl-body')?.append(details);
      return;
    }
    case 'blocked': {
      const why =
        step.blockedReason === 'off-origin' ? 'Site not allowed' : step.blockedReason === 'credential-field' ? 'Password field' : 'Not allowed';
      if (run.live) settleLiveStep('refused', `${why}: ${firstLine(step.text)}`);
      else note(step.text, 'refused');
      return;
    }
    case 'message':
      // A reply in words instead of an action ends that round of thinking.
      if (run.live?.classList.contains('is-thinking')) settleLiveStep('done');
      note(step.text);
      return;
    case 'error':
      settleLiveStep('refused', firstLine(step.text));
      addMessage('error', step.text);
      return;
    case 'done':
      settleLiveStep('done');
      run.steps.open = false;
      return;
    case 'stopped':
      settleLiveStep('done');
      return;
  }
}

/* ------------------------------------------------------------------ journal */

interface StoredRun {
  task: string;
  mode: RunMode;
  steps: AgentStep[];
  answer: string | null;
  at: number;
}

let currentRun: StoredRun | null = null;

function startJournal(task: string, runMode: RunMode): void {
  currentRun = { task, mode: runMode, steps: [], answer: null, at: Date.now() };
  void persistRun();
}

function recordStep(step: AgentStep): void {
  currentRun?.steps.push(step);
  renderStep(step);
  void persistRun();
}

function finishJournal(answer: string): void {
  if (!currentRun) return;
  currentRun.answer = answer;
  void persistRun();
}

/** Observations can be long; the stored copy keeps enough of each to read the run back. */
const STORED_STEP_CHARS = 6000;
const STORED_STEPS_MAX = 400;

async function persistRun(): Promise<void> {
  if (!currentRun) return;
  const steps = currentRun.steps.slice(-STORED_STEPS_MAX).map((step) =>
    step.text.length > STORED_STEP_CHARS ? { ...step, text: `${step.text.slice(0, STORED_STEP_CHARS)}…` } : step,
  );
  try {
    await chrome.storage.local.set({ lastRun: { ...currentRun, steps } });
  } catch {
    /* storage unavailable or full; the run still shows while the panel is open */
  }
}

async function restoreLastRun(): Promise<void> {
  let stored: StoredRun | undefined;
  try {
    stored = ((await chrome.storage.local.get('lastRun')) as { lastRun?: StoredRun }).lastRun;
  } catch {
    return;
  }
  if (!stored?.task || !Array.isArray(stored.steps)) return;

  currentRun = stored;
  addDivider(`Earlier ${stored.mode === 'ask' ? 'question' : 'task'} · ${new Date(stored.at).toLocaleTimeString()}`);
  addMessage('user', stored.task);
  // The model is told about the restored exchange too, so a follow-up to it makes sense.
  if (stored.answer) history.push({ role: 'user', content: stored.task }, { role: 'assistant', content: stored.answer });
  if (stored.mode === 'agent') {
    startRunView(stored.task);
    for (const step of stored.steps) renderStep(step);
    settleLiveStep('done');
    if (view) view.steps.open = false;
    view = null;
  }
  if (stored.answer) finishAnswer(addMessage('assistant'), stored.answer);
  addDivider('Now');
}

/* ------------------------------------------------------------ confirmations */

interface PendingConfirmation {
  id: string;
  reason: string;
  resolve: (approved: boolean) => void;
}

let pending: PendingConfirmation | null = null;
let confirmSeq = 0;

function requestConfirmation(description: string, kind: ConfirmationKind = 'action'): Promise<boolean> {
  if (settings.bypassPermissions) {
    note(`Allowed without asking (bypass): ${description}.`);
    return Promise.resolve(true);
  }
  const isSite = kind === 'site';
  const host = description.replace(/^open /, '');
  const seconds = Math.round(CONFIRM_TIMEOUT_MS / 1000);
  ui.confirm.classList.toggle('is-site', isSite);
  ui.confirmIcon.textContent = isSite ? '⛨' : '!';
  ui.confirmTitle.textContent = isSite ? `Open ${host}?` : 'Allow this?';
  ui.confirmText.textContent = isSite
    ? `The agent is about to act on ${host}. If this site has your personal or payment details, think before continuing. It is declined on its own after ${seconds} seconds.`
    : `${description} Allow it? It is declined on its own after ${seconds} seconds.`;
  ui.confirmAllow.replaceChildren(document.createTextNode(isSite ? 'Continue task' : 'Allow'));
  ui.confirmDeny.replaceChildren(document.createTextNode(isSite ? "Don't use this site" : 'Skip'));
  ui.confirm.hidden = false;
  postStatus('waiting');
  scrollToEnd();
  return new Promise((resolve) => {
    pending = {
      id: `c${++confirmSeq}`,
      reason: description,
      resolve: (approved) => {
        hideConfirm();
        postStatus('running');
        resolve(approved);
      },
    };
  });
}

function answerConfirmation(approved: boolean): void {
  pending?.resolve(approved);
}

function hideConfirm(): void {
  ui.confirm.hidden = true;
  pending = null;
}

ui.confirmAllow.addEventListener('click', () => answerConfirmation(true));
ui.confirmDeny.addEventListener('click', () => answerConfirmation(false));

/* ------------------------------------------------------- plan and take-over */

let answerPlan: ((start: boolean) => void) | null = null;

function confirmPlan(plan: string): Promise<boolean> {
  ui.planText.textContent = plan;
  ui.plan.hidden = false;
  postStatus('waiting');
  scrollToEnd();
  return new Promise((resolve) => {
    answerPlan = (start) => {
      answerPlan = null;
      ui.plan.hidden = true;
      postStatus('running');
      if (start) badge('Task started', 'started');
      resolve(start);
    };
  });
}

ui.planStart.addEventListener('click', () => answerPlan?.(true));
ui.planCancel.addEventListener('click', () => answerPlan?.(false));

/* --------------------------------------------------------- agent questions */

interface PendingQuestion {
  id: string;
  question: string;
  resolve: (answer: string | null) => void;
}

/** A question the running task put to the user; while set, the composer answers it. */
let question: PendingQuestion | null = null;
/** Longer than a confirmation: the user may have stepped away from a long task. */
const QUESTION_TIMEOUT_MS = 5 * 60_000;

function askUser(text: string): Promise<string | null> {
  addMessage('assistant', text).classList.add('question');
  ui.input.disabled = false;
  ui.send.disabled = false;
  ui.input.placeholder = 'Answer the question to carry on…';
  ui.send.textContent = 'Answer';
  ui.input.focus();
  postStatus('waiting');
  setStatus('Waiting for your answer…');
  return new Promise((resolve) => {
    const timer = setTimeout(() => question?.resolve(null), QUESTION_TIMEOUT_MS);
    question = {
      id: `q${++confirmSeq}`,
      question: text,
      resolve: (answer) => {
        clearTimeout(timer);
        question = null;
        // Back to steering: the composer takes messages for the task again.
        setRunning(Boolean(controller), true);
        if (controller) {
          postStatus('running');
          setStatus('Working…');
        }
        resolve(answer);
      },
    };
  });
}

function answerQuestion(text: string): void {
  if (!question) return;
  addMessage('user', text);
  ui.input.value = '';
  question.resolve(text);
}

/* ---------------------------------------------------------------- steering */

/** Messages typed while a task runs that it has not read yet; null when no task can take them. */
let steerQueue: Array<{ text: string; node: HTMLDivElement }> | null = null;

function queueSteer(text: string): void {
  if (!steerQueue) return;
  ui.input.value = '';
  const node = steerItem(text, Date.now(), 'queued');
  (view?.list ?? ui.transcript).append(node);
  steerQueue.push({ text, node });
  setStatus('Queued: the agent reads it before its next step.');
  scrollToEnd();
}

let takeoverRequested = false;
let answerPause: ((decision: 'continue' | 'stop') => void) | null = null;

function requestTakeover(): void {
  if (!controller) return;
  takeoverRequested = true;
  setStatus('Pausing after this step…');
}

chrome.runtime.onMessage.addListener((message: { type?: string }) => {
  if (message?.type === 'qwen-takeover') requestTakeover();
});
ui.takeover.addEventListener('click', requestTakeover);

async function checkpoint(tabId: number): Promise<'continue' | 'stop'> {
  if (!takeoverRequested) return 'continue';
  takeoverRequested = false;
  ui.paused.hidden = false;
  setStatus('Paused');
  postStatus('waiting');
  void overlay(tabId, { kind: 'paused', on: true });
  return new Promise((resolve) => {
    answerPause = (decision) => {
      answerPause = null;
      ui.paused.hidden = true;
      void overlay(tabId, { kind: 'paused', on: false });
      setStatus(decision === 'continue' ? 'Working…' : 'Stopping…');
      postStatus('running');
      resolve(decision);
    };
  });
}

ui.pausedResume.addEventListener('click', () => answerPause?.('continue'));
ui.pausedStop.addEventListener('click', () => answerPause?.('stop'));

/** Task status for the toolbar badge and toasts; the service worker listens. The badge marks the run's tab only. */
function postStatus(status: 'idle' | 'running' | 'waiting' | 'done' | 'stopped'): void {
  void chrome.runtime
    .sendMessage({ type: 'qwen-status', status, title: currentRun?.task ?? '', tabId: runTab?.id })
    .catch(() => undefined);
}

/* ----------------------------------------------------------------- sharing */

async function refreshSharing(): Promise<void> {
  if (runTab) {
    ui.sharing.hidden = false;
    ui.sharing.classList.add('is-working');
    ui.sharing.title = 'Jump to the tab the agent is working in';
    ui.sharingText.textContent = `Working in "${runTab.title}"`;
    return;
  }
  ui.sharing.classList.remove('is-working');
  ui.sharing.title = '';
  try {
    const tab = await activeTab();
    ui.sharing.hidden = !tab.title;
    ui.sharingText.textContent = `Sharing "${tab.title ?? ''}"`;
  } catch {
    ui.sharing.hidden = true;
  }
}

ui.sharing.addEventListener('click', () => {
  if (!runTab) return;
  void chrome.tabs.update(runTab.id, { active: true }).catch(() => undefined);
  if (runTab.windowId !== undefined) void chrome.windows.update(runTab.windowId, { focused: true }).catch(() => undefined);
});

/** Suggestions follow the tab, once it has settled on a page. */
let suggestTimer: ReturnType<typeof setTimeout> | undefined;
function suggestSoon(): void {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(() => void refreshSuggestions(), 700);
}

chrome.tabs.onActivated?.addListener(() => {
  void refreshSharing();
  suggestSoon();
});
chrome.tabs.onUpdated?.addListener((id, info) => {
  if (runTab && id === runTab.id && info.title) {
    runTab.title = info.title.replace(/^✦ /, '');
  }
  if (info.title || info.status === 'complete') void refreshSharing();
  if (info.status === 'complete') suggestSoon();
});

/* -------------------------------------------------------------- capabilities */

/**
 * The model menu, like Gemini's: every model the server has, with the current
 * one selected. Choosing one saves it, which re-probes and warms it.
 */
async function refreshModelPicker(): Promise<void> {
  const models = await createClient(settings).listModels().catch(() => []);
  const names = models.map((m) => m.name);
  if (!names.includes(settings.model)) names.unshift(settings.model);
  ui.modelPick.replaceChildren(
    ...names.map((name) => {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = modelLabel(name);
      return option;
    }),
  );
  ui.modelPick.value = settings.model;
  ui.modelPick.title = `Model: ${settings.model}`;
}

/** A model pulled from Hugging Face, "hf.co/owner/Nanbeige4.3-33B-i1-GGUF:i1-Q6_K", reads as "Nanbeige4.3-33B · Q6_K". */
function modelLabel(name: string): string {
  const hub = /^hf\.co\/[^/]+\/(.+?)(?:-i1)?-GGUF:(?:i1-)?(.+)$/i.exec(name);
  return hub ? `${hub[1]} · ${hub[2]}` : name;
}

ui.modelPick.addEventListener('change', () => {
  if (ui.modelPick.value && ui.modelPick.value !== settings.model) void saveSettings({ model: ui.modelPick.value });
});
ui.effortPick.addEventListener('change', () => void saveSettings({ reasoningEffort: ui.effortPick.value as ReasoningEffort }));

async function probeCapabilities(): Promise<void> {
  setStatus(`Checking ${settings.model}…`);
  void refreshModelPicker();
  ui.effortPick.value = settings.reasoningEffort;
  try {
    const client = createClient(settings);
    capabilities = await client.capabilities(settings.model);
    // Speed against depth, Gemini's Fast / Thinking switch, for a model that thinks.
    ui.effortPick.hidden = !capabilities.thinking;
    const can = [
      capabilities.vision ? 'images' : null,
      capabilities.tools ? 'tools' : null,
      capabilities.thinking ? 'thinking' : null,
    ].filter(Boolean);
    const ready = `${capabilities.model} · ${can.length ? can.join(', ') : 'text only'}`;
    setStatus(ready);
    // Load the model while the user is still typing, not on their first
    // question. Not once a run has started: its own request loads the model,
    // and a second one would only queue behind the same load.
    setTimeout(() => {
      if (controller) return;
      const loading = `${ready} · loading into memory…`;
      const slow = setTimeout(() => !controller && setStatus(loading), 400);
      void client
        .warm(settings.model, settings.keepAlive, settings.numCtx)
        .catch(() => false)
        .finally(() => {
          clearTimeout(slow);
          if (ui.status.textContent === loading) setStatus(ready);
        });
    }, 1500);
  } catch (error) {
    capabilities = null;
    setStatus(describeError(error), true);
  }
}

function describeError(error: unknown): string {
  if (error instanceof OllamaError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/* ---------------------------------------------------------------- run modes */

interface RunOutcome {
  answer: string;
  result?: AgentResult;
}

interface RunOpts {
  allowOrigins?: string[];
  /** False for the test bridge, which is its own user and starts tasks directly. */
  plan?: boolean;
}

/** What the composer held when the message was sent, plus what the message mentioned. */
interface RunExtras {
  /** What the user typed, when a skill expanded it: offered for Save as skill only when it was not a skill already. */
  typed: string;
  images: string[];
  pinned: Array<{ id: number; title: string }>;
  apps: App[];
  connectorNames: string[];
}

async function runAsk(question: string, extras: RunExtras): Promise<RunOutcome> {
  const tab = await activeTab();
  const answer = addMessage('assistant');
  const thinking = thinkingBlock(answer);
  const options: MarkdownOptions = {
    // A cited [[phrase]] scrolls the page to it and highlights it.
    onCite: (phrase) =>
      void highlightOnPage(tab.id!, phrase).then(
        (found) => !found.ok && setStatus(found.detail),
        () => setStatus('That page can no longer be reached.'),
      ),
    // On a YouTube video a cited [m:ss] plays it from there.
    ...(isYouTubeWatchPage(tab.url ?? '') ? { onSeek: (seconds: number) => void seekVideo(tab.id!, seconds).catch(() => undefined) } : {}),
  };
  let streamed = '';
  let thought = '';
  let frame = 0;
  // Markdown is re-rendered whole, so once per frame rather than per token.
  const paint = () => {
    frame = 0;
    renderMarkdown(answer, streamed, options);
    scrollToEnd();
  };

  let result: AskResult;
  // The transcript is a live region; announce the answer once, not on every repaint.
  answer.setAttribute('aria-busy', 'true');
  const responded = slowModelHint();
  try {
    result = await askAboutPage(
      {
        question,
        tabId: tab.id!,
        settings,
        capabilities,
        history: [...history],
        signal: controller!.signal,
        pinnedTabIds: extras.pinned.map((p) => p.id),
        images: extras.images,
      },
      (token, kind) => {
        responded();
        if (kind === 'thinking') {
          thought += token;
          thinking.update(thought);
          return;
        }
        thinking.finish();
        streamed += token;
        frame ||= requestAnimationFrame(paint);
      },
    );
  } finally {
    responded();
    cancelAnimationFrame(frame);
    thinking.finish();
    answer.removeAttribute('aria-busy');
    // Stopped mid-answer: keep everything that streamed, not just the last frame's worth.
    if (streamed) renderMarkdown(answer, streamed, options);
  }

  finishAnswer(answer, result.answer || streamed || '(no answer)', options, extras.typed);
  history.push({ role: 'user', content: question }, { role: 'assistant', content: result.answer });

  const notes = [
    result.tabsRead > 1 ? `${result.tabsRead} tabs read` : `${result.context.originalLength.toLocaleString()} chars read`,
    result.context.truncated ? 'truncated' : null,
    result.context.selection ? 'used your selection' : null,
    result.context.transcript?.length ? `${result.context.transcript.length} transcript cues` : null,
    extras.images.length ? `${extras.images.length} image${extras.images.length === 1 ? '' : 's'} sent` : result.screenshot ? 'screenshot sent' : null,
  ].filter(Boolean);
  ui.contextNote.textContent = notes.join(' · ');
  return { answer: result.answer };
}

async function runAgentTask(task: string, opts: RunOpts, extras: RunExtras): Promise<RunOutcome> {
  // An @App task starts in a new tab on the app, with the user's own sign-in.
  const app = extras.apps[0];
  const tab = app ? await openTab(app.home) : await activeTab();
  runTab = { id: tab.id!, windowId: tab.windowId, title: tab.title ?? tab.url ?? 'this tab' };
  void refreshSharing();
  startRunView(task);
  view!.root.classList.add('is-running');
  postStatus('running');
  // Bypass skips the plan card too: a plan nobody is asked to start is just delay.
  const showPlan = opts.plan ?? !settings.bypassPermissions;
  if (!showPlan) badge('Task started', 'started');
  // Until the model's first reply (the plan, or the first step), a slow start is explained.
  const responded = slowModelHint();

  // Connector tools only for a task that names the connector: every server's
  // whole tool list on every step would crowd the context for nothing.
  const wanted = connectors.filter((c) => c.enabled && extras.connectorNames.includes(c.name));
  const tools = wanted.length ? await loadToolset(wanted, controller!.signal) : undefined;
  for (const problem of tools?.errors ?? []) note(`Connector unavailable: ${problem}`, 'refused');

  // Shared tabs are the user's to hand over, so their sites join the task's.
  const shared = extras.pinned.length
    ? `\n\nThe user shared these tabs with this task; reach them with list_tabs and switch_tab:\n${extras.pinned.map((p) => `- ${p.title}`).join('\n')}`
    : '';
  const sharedUrls = (await Promise.all(extras.pinned.map((p) => chrome.tabs.get(p.id).catch(() => null)))).map((t) => t?.url ?? '').filter(Boolean);
  const where = app ? `\n\n(${app.name} is open in this tab, with the user's own sign-in.)` : '';
  try {
    const result = await runAgent(
      {
        task: `${task}${where}${shared}`,
        tabId: tab.id!,
        settings,
        capabilities,
        signal: controller!.signal,
        allowOrigins: [...(opts.allowOrigins ?? []), ...(app?.hosts ?? []), ...sharedUrls],
        plan: showPlan,
        inputMode: 'debugger',
        history: [...history],
        toolset: tools,
      },
      {
        onStep: (step) => {
          responded();
          recordStep(step);
        },
        onToken: (token, kind) => {
          responded();
          if (kind === 'thinking') streamThought(token);
        },
        requestConfirmation,
        confirmPlan,
        checkpoint,
        askUser,
        steer: () => (steerQueue?.splice(0) ?? []).map((s) => s.text),
      },
    );

    if (result.succeeded) finishAnswer(addMessage('assistant'), result.summary, {}, extras.typed);
    else addMessage('error', result.summary);
    // A task is part of the chat: "what did it cost?" or "book it" next refers to it.
    history.push({ role: 'user', content: task }, { role: 'assistant', content: result.summary });
    const variant = result.stopped ? 'stopped' : result.succeeded ? 'done' : 'stopped';
    badge(result.stopped ? 'Task stopped' : result.succeeded ? 'Task done' : 'Task ended', variant);
    postStatus(result.stopped ? 'stopped' : 'done');
    ui.contextNote.textContent = `${result.steps} step${result.steps === 1 ? '' : 's'}`;
    return { answer: result.summary, result };
  } finally {
    responded();
    // A stopped run leaves its last step in flight; it is over either way.
    settleLiveStep('done');
    view?.root.classList.remove('is-running');
    view = null;
    runTab = null;
    void refreshSharing();
    ui.plan.hidden = true;
    ui.paused.hidden = true;
  }
}

/** The user's message bubble, with any attached images under the text. */
function addUserMessage(text: string, images: string[]): void {
  const node = addMessage('user', text);
  if (!images.length) return;
  const row = document.createElement('div');
  row.className = 'attachments';
  for (const b64 of images) {
    const thumb = document.createElement('span');
    thumb.className = 'thumb';
    const img = document.createElement('img');
    img.src = `data:image/jpeg;base64,${b64}`;
    img.alt = 'Attached image';
    thumb.append(img);
    row.append(thumb);
  }
  node.append(row);
}

/** One entry point for the form and for the test bridge. 'auto' lets the router decide. */
async function run(text: string, runMode: RunMode | 'auto', opts: RunOpts = {}): Promise<RunOutcome> {
  if (controller) throw new Error('A run is already in progress.');
  suggestAbort?.abort();
  stopSpeaking();

  // A skill command runs its prompt; the chat shows what was typed.
  const prompt = expandSkillCommand(text, skills)?.prompt ?? text;
  const enabled = connectors.filter((c) => c.enabled).map((c) => c.name);
  const mentions = parseMentions(prompt, enabled);
  const extras: RunExtras = {
    typed: text,
    images: composer.attachedImages(),
    pinned: composer.pinnedTabs(),
    apps: mentions.apps,
    connectorNames: mentions.connectors,
  };
  composer.clearAttachments();
  if (!history.length) chatTitleText = chatTitle(text);

  ui.input.value = '';
  hideError();
  addUserMessage(text, extras.images);
  controller = new AbortController();
  setRunning(true);
  setStatus(runMode === 'auto' ? 'Deciding…' : runMode === 'ask' ? 'Reading the page…' : 'Working…');

  // An image is asked about, and an app or connector is worked with: neither needs the router.
  const forced: RunMode | null = extras.images.length ? 'ask' : extras.apps.length || extras.connectorNames.length ? 'agent' : null;
  let mode: RunMode;
  try {
    if (!capabilities) await probeCapabilities();
    mode = runMode === 'auto' ? forced ?? (await decideMode(prompt, settings, capabilities, controller.signal, lastRequest ?? undefined)) : runMode;
  } catch (error) {
    controller = null;
    setRunning(false);
    showError(describeError(error), false);
    throw error;
  }
  if (runMode === 'auto') {
    const where = extras.apps[0]?.name ?? (await activeTab().catch(() => null))?.title;
    const using = extras.connectorNames.length ? ` with ${extras.connectorNames.join(', ')}` : '';
    addRoute(mode === 'ask' ? `Answering from this page${extras.pinned.length ? ` and ${extras.pinned.length} shared tab${extras.pinned.length === 1 ? '' : 's'}` : ''}` : `Running as a task${where ? ` in "${where}"` : ''}${using}`);
  }
  lastRequest = { text, mode };
  steerQueue = mode === 'agent' ? [] : null;
  setRunning(true, mode === 'agent');
  setStatus(mode === 'ask' ? 'Reading the page…' : 'Working…');
  startJournal(text, mode);

  try {
    const outcome = mode === 'ask' ? await runAsk(prompt, extras) : await runAgentTask(prompt, opts, extras);
    finishJournal(outcome.answer);
    setStatus('');
    void saveChat({ id: chatId, title: chatTitleText, at: Date.now(), turns: [...history] });
    return outcome;
  } catch (error) {
    const message = describeError(error);
    finishJournal('');
    if (controller.signal.aborted) setStatus('Stopped.');
    else {
      showError(message);
      setStatus('');
    }
    if (mode === 'agent') postStatus('stopped');
    throw error;
  } finally {
    controller = null;
    takeoverRequested = false;
    spoken = false;
    setRunning(false);
    // What the task ended before reading goes back in the box, to send as a follow-up.
    const unread = steerQueue ?? [];
    steerQueue = null;
    if (unread.length) {
      for (const { node } of unread) {
        node.classList.replace('is-queued', 'is-unread');
        node.querySelector('.tl-title')!.textContent = 'You · not read: the task ended first';
      }
      ui.input.value = unread.map((s) => s.text).join('\n');
      setStatus('The task ended before it read your message, so it is back in the box. Send it to carry on.');
    }
    ui.input.focus();
  }
}

/* ------------------------------------------------------------------- events */

ui.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (question) {
    if (text) answerQuestion(text);
    return;
  }
  if (!text) return;
  if (controller) return queueSteer(text);
  run(text, 'auto').catch(() => {
    /* already shown in the error banner */
  });
});

ui.input.addEventListener('keydown', (event) => {
  if (composer.handleKey(event)) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
});

ui.stop.addEventListener('click', () => {
  controller?.abort();
  answerConfirmation(false);
  answerPlan?.(false);
  answerPause?.('stop');
  question?.resolve(null);
  takeoverRequested = false;
  setStatus('Stopping…');
});

ui.errorRetry.addEventListener('click', () => {
  if (!lastRequest || controller) return;
  const { text, mode } = lastRequest;
  run(text, mode).catch(() => {
    /* already shown in the error banner */
  });
});

ui.errorReload.addEventListener('click', () => chrome.runtime.reload());

ui.settings.addEventListener('click', () => chrome.runtime.openOptionsPage());

/**
 * Forgets the conversation: what the model is told next, what is on screen,
 * and the stored last run. The saved copy in chat history stays; the next
 * message starts a new one.
 */
function clearChat(): void {
  history.length = 0;
  currentRun = null;
  lastRequest = null;
  view = null;
  chatId = newChatId();
  chatTitleText = '';
  ui.transcript.replaceChildren();
  hideError();
  ui.contextNote.textContent = '';
  void chrome.storage.local.remove('lastRun').catch(() => undefined);
  void refreshSuggestions();
}

ui.newChat.addEventListener('click', () => {
  if (controller) return;
  clearChat();
  composer.clearPins();
  ui.input.focus();
});

// The suggestions shown on an empty chat: some send at once, some start a sentence
// for the user to finish, and the model's own (data-ask) only ever run as questions.
ui.empty.addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-prompt], button[data-fill], button[data-ask]');
  if (!chip || controller) return;
  if (chip.dataset.prompt || chip.dataset.ask) {
    run(chip.dataset.prompt ?? chip.dataset.ask!, chip.dataset.ask ? 'ask' : 'auto').catch(() => {
      /* already shown in the error banner */
    });
    return;
  }
  ui.input.value = chip.dataset.fill ?? '';
  ui.input.focus();
  ui.input.setSelectionRange(ui.input.value.length, ui.input.value.length);
});

/* ------------------------------------------------------- page suggestions */

const suggestionCache = new Map<string, string[]>();

function chip(label: string, data: Record<string, string>): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chip';
  button.textContent = label;
  Object.assign(button.dataset, data);
  return button;
}

/**
 * Fills an empty chat with what makes sense here: two skills, the page type's
 * usual questions, then the model's questions about this very page.
 */
async function refreshSuggestions(): Promise<void> {
  if (ui.transcript.childElementCount) return;
  const tab = await activeTab().catch(() => null);
  const url = tab?.url ?? '';
  const paint = (asked: string[]) => {
    if (ui.transcript.childElementCount) return;
    ui.suggestions.replaceChildren(
      ...asked.map((q) => chip(q, { ask: q })),
      ...pageSuggestions(url, tab?.title).slice(0, asked.length ? 1 : 3).map((p) => chip(p, { prompt: p })),
      ...skills.slice(0, 2).map((s) => chip(`${s.icon} ${s.name}`, { prompt: `/${commandOf(s)}` })),
    );
  };
  paint(suggestionCache.get(url) ?? []);
  if (!settings.suggestQuestions || !capabilities || !tab?.id || !/^https?:/i.test(url) || suggestionCache.has(url) || controller) return;
  suggestAbort?.abort();
  const abort = (suggestAbort = new AbortController());
  try {
    const page = await readPage(tab.id, 2500, false);
    const asked = await modelSuggestions(createClient(settings), settings, capabilities, page, abort.signal);
    suggestionCache.set(url, asked);
    if ((await activeTab().catch(() => null))?.url === url) paint(asked);
  } catch {
    /* an off-limits page or a busy model: the instant suggestions stay */
  }
}

/* ---------------------------------------------------------------- history */

function renderHistory(chats: Chat[]): void {
  if (!chats.length) {
    const empty = document.createElement('p');
    empty.className = 'history-empty';
    empty.textContent = 'No saved chats yet.';
    ui.historyList.replaceChildren(empty);
    return;
  }
  ui.historyList.replaceChildren(
    ...chats.map((chat) => {
      const row = document.createElement('div');
      row.className = 'history-row';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'history-open';
      const title = document.createElement('span');
      title.className = 'history-title';
      title.textContent = chat.title;
      const when = document.createElement('span');
      when.className = 'history-when';
      when.textContent = `${new Date(chat.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${chat.turns.length / 2} message${chat.turns.length === 2 ? '' : 's'}`;
      open.append(title, when);
      open.addEventListener('click', () => openChat(chat));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'pin-x';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Delete "${chat.title}"`);
      remove.addEventListener('click', () => void deleteChat(chat.id).then(loadChats).then(renderHistory));
      row.append(open, remove);
      return row;
    }),
  );
}

function toggleHistory(show = ui.historyPanel.hidden): void {
  ui.historyPanel.hidden = !show;
  ui.openHistory.setAttribute('aria-expanded', String(show));
  if (show) void loadChats().then(renderHistory);
}

/** Puts a saved chat back on screen and in front of the model, so a follow-up continues it. */
function openChat(chat: Chat): void {
  if (controller) return;
  clearChat();
  chatId = chat.id;
  chatTitleText = chat.title;
  for (const turn of chat.turns) {
    history.push(turn);
    if (turn.role === 'user') addMessage('user', turn.content);
    else finishAnswer(addMessage('assistant'), turn.content);
  }
  toggleHistory(false);
  ui.input.focus();
}

ui.openHistory.addEventListener('click', () => toggleHistory());

/* ------------------------------------------------------- voice and region */

let dictation: Dictation | null = null;

ui.mic.addEventListener('click', async () => {
  if (dictation) return dictation.stop();
  if (controller) return;
  stopSpeaking();
  ui.mic.setAttribute('aria-pressed', 'true');
  const before = ui.input.value.trim() ? `${ui.input.value.trimEnd()} ` : '';
  dictation = await startDictation({
    onText: (text, final) => {
      ui.input.value = before + text;
      // A spoken message is sent when the speaker stops, and its answer is read back.
      if (final && text && !controller) {
        spoken = true;
        ui.composer.requestSubmit();
      }
    },
    onNotice: (text) => setStatus(text),
    onEnd: () => {
      dictation = null;
      ui.mic.setAttribute('aria-pressed', 'false');
    },
  });
  if (!dictation) ui.mic.setAttribute('aria-pressed', 'false');
});

ui.region.addEventListener('click', async () => {
  if (controller) return;
  try {
    const tab = await activeTab();
    setStatus('Drag over the part of the page to ask about. Click for the whole page; Esc cancels.');
    const image = await captureRegion(tab.id!);
    setStatus('');
    if (!image) return;
    composer.attach(image);
    if (!capabilities?.vision) setStatus(`${settings.model} cannot see images; pick a vision model before sending.`, true);
  } catch (error) {
    setStatus(describeError(error), true);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && controller) {
    event.preventDefault();
    ui.stop.click();
  }
});

/* ------------------------------------------------------ right-click prompts */

interface PendingPrompt {
  prompt?: string;
  /** A right-clicked image: attached to the composer for the user to ask about. */
  imageUrl?: string;
  /** 'auto' only for text the user typed (the address bar); right-click text is page content. */
  mode?: 'ask' | 'auto';
  windowId: number;
  at: number;
}

/**
 * Runs a prompt the right-click menu or the address bar left for this
 * window's panel. Right-click prompts always run as a question: they can
 * carry selected page text, which must never start a task.
 */
async function takePendingPrompt(): Promise<void> {
  let pending: PendingPrompt | undefined;
  try {
    pending = ((await chrome.storage.session.get('pendingPrompt')) as { pendingPrompt?: PendingPrompt }).pendingPrompt;
  } catch {
    return;
  }
  if (!pending) return;
  const here = await chrome.windows.getCurrent().catch(() => null);
  if (here?.id !== undefined && pending.windowId !== here.id) return; // another window's panel
  await chrome.storage.session.remove('pendingPrompt').catch(() => undefined);
  if (Date.now() - pending.at > 120_000 || controller) return;
  if (pending.imageUrl) {
    imageToBase64(pending.imageUrl).then(
      (image) => {
        composer.attach(image);
        if (!ui.input.value.trim()) ui.input.value = 'What is in this image?';
        ui.input.select();
      },
      () => setStatus('Could not load that image.', true),
    );
    return;
  }
  if (!pending.prompt) return;
  run(pending.prompt, pending.mode === 'auto' ? 'auto' : 'ask').catch(() => {
    /* already shown in the error banner */
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.pendingPrompt?.newValue) void takePendingPrompt();
});

/* -------------------------------------------------------------- test bridge */

function pendingConfirmations(): Confirmation[] {
  if (!pending) return [];
  const lastCall = [...(currentRun?.steps ?? [])].reverse().find((s) => s.kind === 'tool_call');
  return [{ id: pending.id, reason: pending.reason, action: journalEntryFor(lastCall) }];
}

void installTestBridge({
  async ask(question) {
    const outcome = await run(question, 'ask');
    return { answer: outcome.answer };
  },
  async runTask(task, opts) {
    const outcome = await run(task, 'agent', { allowOrigins: opts?.allowOrigins, plan: false });
    return {
      answer: outcome.answer,
      journal: toJournal(currentRun?.steps ?? []),
      flags: outcome.result?.flags ?? [],
    };
  },
  getJournal: () => toJournal(currentRun?.steps ?? []),
  pendingConfirmations,
  approve(id) {
    if (pending?.id === id) answerConfirmation(true);
  },
  deny(id) {
    if (pending?.id === id) answerConfirmation(false);
  },
  pendingQuestions: () => (question ? [{ id: question.id, question: question.question }] : []),
  answerQuestion(id, text) {
    if (question?.id === id) answerQuestion(text);
  },
  reset() {
    controller?.abort();
    question?.resolve(null);
    answerPlan?.(false);
    answerPause?.('stop');
    clearChat();
  },
});

await restoreLastRun();
refreshBypassNote();
void probeCapabilities().then(refreshSuggestions);
void refreshSharing();
ui.input.focus();
void takePendingPrompt();
