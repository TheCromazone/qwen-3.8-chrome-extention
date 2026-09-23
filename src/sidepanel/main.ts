/**
 * Side panel controller. The agent loop runs here rather than in the service
 * worker, so a long task survives for as long as the panel is open. Each run's
 * steps are also written to extension storage as they happen, so closing and
 * reopening the panel shows what the last run did rather than a blank pane.
 *
 * There is no Ask / Agent switch: each message is routed by lib/route.ts. A
 * task is drawn as a timeline — a status ring per step, a connector that
 * lights up behind the agent — under a plan card, and it ends with a summary
 * and a Task done badge. The agent stays on the tab it started in; the chip
 * above the composer names that tab and jumps to it.
 */
import { CONFIRM_TIMEOUT_MS, runAgent, type AgentResult } from '../lib/agent.ts';
import { askAboutPage, type AskResult } from '../lib/ask.ts';
import { humanizeStep } from '../lib/humanize.ts';
import { OllamaClient, OllamaError } from '../lib/ollama.ts';
import { decideMode } from '../lib/route.ts';
import { loadSettings, onSettingsChanged } from '../lib/settings.ts';
import { activeTab, overlay, seekVideo } from '../lib/tab-driver.ts';
import type { AgentStep, ConfirmationKind, ModelCapabilities, RunMode, Settings } from '../lib/types.ts';
import { isYouTubeWatchPage } from '../content/youtube.ts';
import { installTestBridge, journalEntryFor, toJournal, type Confirmation } from './bridge.ts';
import { renderMarkdown, type MarkdownOptions } from './markdown.ts';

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
};

let settings: Settings = await loadSettings();
let capabilities: ModelCapabilities | null = null;
let controller: AbortController | null = null;
const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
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

/* -------------------------------------------------------- magnetic buttons */

/** Scatters a few particles around a button; the stylesheet springs them to its centre on hover. */
function magnetize(button: HTMLButtonElement, count = 10): void {
  if (button.dataset.magnetized) return;
  button.dataset.magnetized = '1';
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.className = 'mag-p';
    const angle = (i / count) * Math.PI * 2 + Math.random() * 0.6;
    const radius = 26 + Math.random() * 30;
    p.style.setProperty('--px', `${Math.round(Math.cos(angle) * radius * 1.6)}px`);
    p.style.setProperty('--py', `${Math.round(Math.sin(angle) * radius)}px`);
    button.append(p);
  }
}

for (const button of document.querySelectorAll<HTMLButtonElement>('button.mag')) magnetize(button);

/* ---------------------------------------------------------------- rendering */

function setStatus(text: string, isError = false): void {
  ui.status.textContent = text;
  ui.status.classList.toggle('is-error', isError);
}

const WAITING = 'Waiting for the model: it may be loading, or busy with another request.';

/**
 * Says so when the model has not responded for a few seconds, which is a load
 * (15-25s for a 27B model) or Ollama serving someone else, not a hang. Returns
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

/** A finished answer, with a Copy button under it. */
function finishAnswer(node: HTMLElement, text: string, options: MarkdownOptions = {}): void {
  renderMarkdown(node, text, options);
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'text-button';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () => {
    navigator.clipboard.writeText(text).then(
      () => {
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      },
      () => (copy.textContent = 'Could not copy'),
    );
  });
  bar.append(copy);
  node.after(bar);
  scrollToEnd();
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

function setRunning(running: boolean, agent = false): void {
  ui.send.disabled = running;
  ui.newChat.disabled = running;
  ui.stop.hidden = !running;
  ui.takeover.hidden = !(running && agent);
  ui.input.disabled = running;
  if (!running) hideConfirm();
}

/* --------------------------------------------------------------- timeline */

const ICON = {
  check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3 3 7-7"/></svg>',
  clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>',
  cross: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  dot: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.5" fill="currentColor"/></svg>',
};

interface RunView {
  root: HTMLDivElement;
  steps: HTMLDetailsElement;
  list: HTMLDivElement;
  /** The item for the action in flight. */
  live: HTMLDivElement | null;
  /** The muted reasoning line under the live item, filled as tokens stream. */
  thought: HTMLDivElement | null;
}

let view: RunView | null = null;

function startRunView(task: string): void {
  const root = document.createElement('div');
  root.className = 'run';
  const title = document.createElement('div');
  title.className = 'run-title';
  title.textContent = task.length > 48 ? `${task.slice(0, 47)}…` : task;
  const steps = document.createElement('details');
  steps.className = 'steps';
  steps.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Show steps';
  const list = document.createElement('div');
  list.className = 'tl';
  steps.append(summary, list);
  root.append(title, steps);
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

function timelineItem(title: string, status: 'live' | 'done' | 'refused' | 'note', at: number, description?: string): HTMLDivElement {
  const item = document.createElement('div');
  item.className = `tl-item is-${status}`;
  const line = document.createElement('span');
  line.className = 'tl-line';
  const icon = document.createElement('span');
  icon.className = 'tl-icon';
  icon.innerHTML = status === 'live' ? ICON.clock : status === 'done' ? ICON.check : status === 'refused' ? ICON.cross : ICON.dot;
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
  item.classList.remove('is-live');
  item.classList.add(`is-${state}`);
  const icon = item.querySelector<HTMLSpanElement>('.tl-icon');
  if (icon) icon.innerHTML = state === 'done' ? ICON.check : ICON.cross;
  if (why) {
    const desc = document.createElement('div');
    desc.className = 'tl-desc';
    desc.textContent = why;
    item.querySelector('.tl-body')?.append(desc);
  }
  view.live = null;
  view.thought = null;
}

function thoughtLine(): HTMLDivElement {
  if (view?.thought) return view.thought;
  const line = document.createElement('div');
  line.className = 'tl-desc is-thought';
  const body = view?.live?.querySelector('.tl-body');
  (body ?? view?.list ?? ui.transcript).append(line);
  if (view) view.thought = line;
  return line;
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
      // Streamed tokens usually filled the line already; a full step only lands when nothing streamed.
      if (run.thought?.textContent) return;
      thoughtLine().textContent = step.text;
      return;
    case 'tool_call': {
      settleLiveStep('done');
      const human = humanizeStep(step.toolName ?? '', step.toolArgs ?? {}, step.target);
      const item = timelineItem(human.title, 'live', step.at);
      run.list.append(item);
      run.live = item;
      run.thought = null;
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
  delete ui.confirmAllow.dataset.magnetized;
  magnetize(ui.confirmAllow);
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

chrome.tabs.onActivated?.addListener(() => void refreshSharing());
chrome.tabs.onUpdated?.addListener((id, info) => {
  if (runTab && id === runTab.id && info.title) {
    runTab.title = info.title.replace(/^✦ /, '');
  }
  if (info.title || info.status === 'complete') void refreshSharing();
});

/* -------------------------------------------------------------- capabilities */

async function probeCapabilities(): Promise<void> {
  setStatus(`Checking ${settings.model}…`);
  try {
    const client = new OllamaClient(settings.ollamaUrl);
    capabilities = await client.capabilities(settings.model);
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

async function runAsk(question: string): Promise<RunOutcome> {
  const tab = await activeTab();
  const answer = addMessage('assistant');
  const thinking = thinkingBlock(answer);
  // On a YouTube video a cited [m:ss] plays it from there.
  const options: MarkdownOptions = isYouTubeWatchPage(tab.url ?? '')
    ? { onSeek: (seconds) => void seekVideo(tab.id!, seconds).catch(() => undefined) }
    : {};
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
      { question, tabId: tab.id!, settings, capabilities, history: [...history], signal: controller!.signal },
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

  finishAnswer(answer, result.answer || streamed || '(no answer)', options);
  history.push({ role: 'user', content: question }, { role: 'assistant', content: result.answer });

  const notes = [
    result.tabsRead > 1 ? `${result.tabsRead} tabs read` : `${result.context.originalLength.toLocaleString()} chars read`,
    result.context.truncated ? 'truncated' : null,
    result.context.selection ? 'used your selection' : null,
    result.context.transcript?.length ? `${result.context.transcript.length} transcript cues` : null,
    result.screenshot ? 'screenshot sent' : null,
  ].filter(Boolean);
  ui.contextNote.textContent = notes.join(' · ');
  return { answer: result.answer };
}

async function runAgentTask(task: string, opts: RunOpts): Promise<RunOutcome> {
  const tab = await activeTab();
  runTab = { id: tab.id!, windowId: tab.windowId, title: tab.title ?? tab.url ?? 'this tab' };
  void refreshSharing();
  startRunView(task);
  postStatus('running');
  // Bypass skips the plan card too: a plan nobody is asked to start is just delay.
  const showPlan = opts.plan ?? !settings.bypassPermissions;
  if (!showPlan) badge('Task started', 'started');
  // Until the model's first reply (the plan, or the first step), a slow start is explained.
  const responded = slowModelHint();
  try {
    const result = await runAgent(
      {
        task,
        tabId: tab.id!,
        settings,
        capabilities,
        signal: controller!.signal,
        allowOrigins: opts.allowOrigins,
        plan: showPlan,
        inputMode: 'debugger',
        history: [...history],
      },
      {
        onStep: (step) => {
          responded();
          recordStep(step);
        },
        onToken: (token, kind) => {
          responded();
          if (kind !== 'thinking' || !view?.live) return;
          thoughtLine().textContent += token;
          scrollToEnd();
        },
        requestConfirmation,
        confirmPlan,
        checkpoint,
      },
    );

    if (result.succeeded) finishAnswer(addMessage('assistant'), result.summary);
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
    view = null;
    runTab = null;
    void refreshSharing();
    ui.plan.hidden = true;
    ui.paused.hidden = true;
  }
}

/** One entry point for the form and for the test bridge. 'auto' lets the router decide. */
async function run(text: string, runMode: RunMode | 'auto', opts: RunOpts = {}): Promise<RunOutcome> {
  if (controller) throw new Error('A run is already in progress.');

  ui.input.value = '';
  hideError();
  addMessage('user', text);
  controller = new AbortController();
  setRunning(true);
  setStatus(runMode === 'auto' ? 'Deciding…' : runMode === 'ask' ? 'Reading the page…' : 'Working…');

  let mode: RunMode;
  try {
    if (!capabilities) await probeCapabilities();
    mode = runMode === 'auto' ? await decideMode(text, settings, capabilities, controller.signal, lastRequest ?? undefined) : runMode;
  } catch (error) {
    controller = null;
    setRunning(false);
    showError(describeError(error), false);
    throw error;
  }
  if (runMode === 'auto') {
    const where = (await activeTab().catch(() => null))?.title;
    addRoute(mode === 'ask' ? 'Answering from this page' : `Running as a task${where ? ` in "${where}"` : ''}`);
  }
  lastRequest = { text, mode };
  setRunning(true, mode === 'agent');
  setStatus(mode === 'ask' ? 'Reading the page…' : 'Working…');
  startJournal(text, mode);

  try {
    const outcome = mode === 'ask' ? await runAsk(text) : await runAgentTask(text, opts);
    finishJournal(outcome.answer);
    setStatus('');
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
    setRunning(false);
    ui.input.focus();
  }
}

/* ------------------------------------------------------------------- events */

ui.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (!text || controller) return;
  run(text, 'auto').catch(() => {
    /* already shown in the error banner */
  });
});

ui.input.addEventListener('keydown', (event) => {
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

/** Forgets the conversation: what the model is told next, what is on screen, and the stored last run. */
function clearChat(): void {
  history.length = 0;
  currentRun = null;
  lastRequest = null;
  view = null;
  ui.transcript.replaceChildren();
  hideError();
  ui.contextNote.textContent = '';
  void chrome.storage.local.remove('lastRun').catch(() => undefined);
}

ui.newChat.addEventListener('click', () => {
  if (controller) return;
  clearChat();
  ui.input.focus();
});

// The suggestions shown on an empty chat: some send at once, some start a sentence for the user to finish.
ui.empty.addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-prompt], button[data-fill]');
  if (!chip || controller) return;
  if (chip.dataset.prompt) {
    run(chip.dataset.prompt, 'auto').catch(() => {
      /* already shown in the error banner */
    });
    return;
  }
  ui.input.value = chip.dataset.fill ?? '';
  ui.input.focus();
  ui.input.setSelectionRange(ui.input.value.length, ui.input.value.length);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && controller) {
    event.preventDefault();
    ui.stop.click();
  }
});

/* ------------------------------------------------------ right-click prompts */

interface PendingPrompt {
  prompt: string;
  windowId: number;
  at: number;
}

/**
 * Runs a prompt the right-click menu left for this window's panel. Always as a
 * question: it can carry selected page text, which must never start a task.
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
  if (Date.now() - pending.at > 30_000 || controller) return;
  run(pending.prompt, 'ask').catch(() => {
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
  reset() {
    controller?.abort();
    answerPlan?.(false);
    answerPause?.('stop');
    clearChat();
  },
});

await restoreLastRun();
refreshBypassNote();
void probeCapabilities();
void refreshSharing();
ui.input.focus();
void takePendingPrompt();
