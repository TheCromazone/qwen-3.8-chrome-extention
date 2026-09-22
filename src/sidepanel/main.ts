/**
 * Side panel controller. The agent loop runs here rather than in the service
 * worker, so a long task survives for as long as the panel is open. Each run's
 * steps are also written to extension storage as they happen, so closing and
 * reopening the panel shows what the last run did rather than a blank pane.
 *
 * A task is drawn the way Gemini's panel draws one: the request, a plan card,
 * a "Task started" badge, a list of plain-English steps with a live chip on
 * the one in flight, then the summary and a "Task done" badge.
 */
import { CONFIRM_TIMEOUT_MS, runAgent, type AgentResult } from '../lib/agent.ts';
import { askAboutPage } from '../lib/ask.ts';
import { humanizeStep } from '../lib/humanize.ts';
import { OllamaClient, OllamaError } from '../lib/ollama.ts';
import { loadSettings, onSettingsChanged } from '../lib/settings.ts';
import { activeTab, overlay } from '../lib/tab-driver.ts';
import type { AgentStep, ConfirmationKind, ModelCapabilities, RunMode, Settings } from '../lib/types.ts';
import { installTestBridge, journalEntryFor, toJournal, type Confirmation } from './bridge.ts';

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const ui = {
  modeAsk: el<HTMLButtonElement>('mode-ask'),
  modeAgent: el<HTMLButtonElement>('mode-agent'),
  settings: el<HTMLButtonElement>('open-settings'),
  status: el<HTMLParagraphElement>('status'),
  error: el<HTMLParagraphElement>('error'),
  transcript: el<HTMLElement>('transcript'),
  composer: el<HTMLFormElement>('composer'),
  input: el<HTMLTextAreaElement>('input'),
  send: el<HTMLButtonElement>('send'),
  stop: el<HTMLButtonElement>('stop'),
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
  sharing: el<HTMLDivElement>('sharing'),
  sharingText: el<HTMLSpanElement>('sharing-text'),
  bypassNote: el<HTMLSpanElement>('bypass-note'),
};

let settings: Settings = await loadSettings();
let capabilities: ModelCapabilities | null = null;
let mode: RunMode = 'ask';
let controller: AbortController | null = null;
const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];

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

function showError(text: string): void {
  ui.error.textContent = text;
  ui.error.hidden = false;
}

function hideError(): void {
  ui.error.hidden = true;
  ui.error.textContent = '';
}

function addMessage(role: 'user' | 'assistant' | 'error', text = ''): HTMLDivElement {
  const node = document.createElement('div');
  node.className = `msg ${role}`;
  node.textContent = text;
  ui.transcript.append(node);
  scrollToEnd();
  return node;
}

function addDivider(text: string): void {
  const node = document.createElement('div');
  node.className = 'divider';
  node.textContent = text;
  ui.transcript.append(node);
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line.length > 90 ? `${line.slice(0, 90)}…` : line || '(empty)';
}

function scrollToEnd(): void {
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
}

function setRunning(running: boolean): void {
  ui.send.disabled = running;
  ui.stop.hidden = !running;
  ui.input.disabled = running;
  if (!running) hideConfirm();
}

/* ------------------------------------------------------------ the run view */

interface RunView {
  root: HTMLDivElement;
  steps: HTMLDetailsElement;
  list: HTMLDivElement;
  /** The row for the action in flight. */
  live: HTMLDivElement | null;
  /** The muted reasoning line under the live row, filled as tokens stream. */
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
  list.className = 'step-list';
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

function settleLiveStep(state: 'done' | 'refused', chipText?: string): void {
  if (!view?.live) return;
  view.live.classList.remove('is-live');
  view.live.classList.add(`is-${state}`);
  const chip = view.live.querySelector<HTMLSpanElement>('.chip');
  if (chip) {
    chip.className = `chip is-${state}`;
    chip.textContent = chipText ?? (state === 'done' ? '✓' : 'Refused');
  }
  view.live = null;
  view.thought = null;
}

function thoughtLine(): HTMLDivElement {
  if (view?.thought) return view.thought;
  const line = document.createElement('div');
  line.className = 'thought';
  (view?.live ?? view?.list ?? ui.transcript).append(line);
  if (view) view.thought = line;
  return line;
}

function note(text: string): void {
  const node = document.createElement('p');
  node.className = 'run-note';
  node.textContent = text;
  (view?.list ?? ui.transcript).append(node);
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
      const row = document.createElement('div');
      row.className = 'task-step is-live';
      const line = document.createElement('div');
      line.className = 'row';
      const title = document.createElement('span');
      title.className = 'step-title';
      title.textContent = human.title;
      const chip = document.createElement('span');
      chip.className = 'chip is-live';
      chip.textContent = human.verb;
      line.append(title, chip);
      row.append(line);
      run.list.append(row);
      run.live = row;
      run.thought = null;
      scrollToEnd();
      return;
    }
    case 'tool_result': {
      if (!run.live) return;
      const details = document.createElement('details');
      details.className = 'step-detail';
      const summary = document.createElement('summary');
      summary.textContent = firstLine(step.text);
      const pre = document.createElement('pre');
      pre.textContent = step.text;
      details.append(summary, pre);
      run.live.append(details);
      return;
    }
    case 'blocked':
      settleLiveStep(
        'refused',
        step.blockedReason === 'off-origin' ? 'Site not allowed' : step.blockedReason === 'credential-field' ? 'Password field' : 'Not allowed',
      );
      note(step.text);
      return;
    case 'message':
      note(step.text);
      return;
    case 'error':
      settleLiveStep('refused', 'Problem');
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

/**
 * The journal lives in extension storage, which outlives the panel document
 * and the browser session both: a long task is exactly when someone closes
 * the panel, and the record has to be there when they come back.
 */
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

  // The restored run is the current one until a new task starts, so the
  // journal reads back the same after a reopen as it did before.
  currentRun = stored;
  addDivider(`Earlier ${stored.mode === 'ask' ? 'question' : 'task'} · ${new Date(stored.at).toLocaleTimeString()}`);
  addMessage('user', stored.task);
  if (stored.mode === 'agent') {
    startRunView(stored.task);
    for (const step of stored.steps) renderStep(step);
    settleLiveStep('done');
    if (view) view.steps.open = false;
    view = null;
  }
  if (stored.answer !== null) addMessage('assistant', stored.answer);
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
  ui.confirmAllow.textContent = isSite ? 'Continue task' : 'Allow';
  ui.confirmDeny.textContent = isSite ? "Don't use this site" : 'Skip';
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

chrome.runtime.onMessage.addListener((message: { type?: string }) => {
  if (message?.type === 'qwen-takeover' && controller) takeoverRequested = true;
});

async function checkpoint(): Promise<'continue' | 'stop'> {
  if (!takeoverRequested) return 'continue';
  takeoverRequested = false;
  ui.paused.hidden = false;
  postStatus('waiting');
  const tab = await activeTab().catch(() => null);
  if (tab?.id) void overlay(tab.id, { kind: 'paused', on: true });
  return new Promise((resolve) => {
    answerPause = (decision) => {
      answerPause = null;
      ui.paused.hidden = true;
      if (tab?.id) void overlay(tab.id, { kind: 'paused', on: false });
      postStatus('running');
      resolve(decision);
    };
  });
}

ui.pausedResume.addEventListener('click', () => answerPause?.('continue'));
ui.pausedStop.addEventListener('click', () => answerPause?.('stop'));

/** Task status for the toolbar badge and toasts; the service worker listens. */
function postStatus(status: 'idle' | 'running' | 'waiting' | 'done' | 'stopped'): void {
  void chrome.runtime.sendMessage({ type: 'qwen-status', status, title: currentRun?.task ?? '' }).catch(() => undefined);
}

/* ----------------------------------------------------------------- sharing */

async function refreshSharing(): Promise<void> {
  try {
    const tab = await activeTab();
    ui.sharing.hidden = !tab.title;
    ui.sharingText.textContent = `Sharing "${tab.title ?? ''}"`;
  } catch {
    ui.sharing.hidden = true;
  }
}

chrome.tabs.onActivated?.addListener(() => void refreshSharing());
chrome.tabs.onUpdated?.addListener((_id, info) => {
  if (info.title || info.status === 'complete') void refreshSharing();
});

/* -------------------------------------------------------------- capabilities */

async function probeCapabilities(): Promise<void> {
  setStatus(`Checking ${settings.model}…`);
  try {
    capabilities = await new OllamaClient(settings.ollamaUrl).capabilities(settings.model);
    const can = [
      capabilities.vision ? 'images' : null,
      capabilities.tools ? 'tools' : null,
      capabilities.thinking ? 'thinking' : null,
    ].filter(Boolean);
    setStatus(`${capabilities.model} · ${can.length ? can.join(', ') : 'text only'}`);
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
  let streamed = '';

  const result = await askAboutPage(
    { question, tabId: tab.id!, settings, capabilities, history: [...history], signal: controller!.signal },
    (token, kind) => {
      if (kind !== 'content') return;
      streamed += token;
      answer.textContent = streamed;
      scrollToEnd();
    },
  );

  // The streamed text can contain inline reasoning tags; the parsed answer wins.
  answer.textContent = result.answer || streamed || '(no answer)';
  history.push({ role: 'user', content: question }, { role: 'assistant', content: result.answer });

  const notes = [
    result.tabsRead > 1 ? `${result.tabsRead} tabs read` : `${result.context.originalLength.toLocaleString()} chars read`,
    result.context.truncated ? 'truncated' : null,
    result.context.selection ? 'used your selection' : null,
    result.context.transcript?.length ? `${result.context.transcript.length} transcript cues` : null,
  ].filter(Boolean);
  ui.contextNote.textContent = notes.join(' · ');
  return { answer: result.answer };
}

async function runAgentTask(task: string, opts: RunOpts): Promise<RunOutcome> {
  const tab = await activeTab();
  startRunView(task);
  postStatus('running');
  // Bypass skips the plan card too: a plan nobody is asked to start is just delay.
  const showPlan = opts.plan ?? !settings.bypassPermissions;
  if (!showPlan) badge('Task started', 'started');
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
      },
      {
        onStep: recordStep,
        onToken: (token, kind) => {
          if (kind !== 'thinking' || !view?.live) return;
          thoughtLine().textContent += token;
          scrollToEnd();
        },
        requestConfirmation,
        confirmPlan,
        checkpoint,
      },
    );

    addMessage(result.succeeded ? 'assistant' : 'error', result.summary);
    const variant = result.stopped ? 'stopped' : result.succeeded ? 'done' : 'stopped';
    badge(result.stopped ? 'Task stopped' : result.succeeded ? 'Task done' : 'Task ended', variant);
    postStatus(result.stopped ? 'stopped' : 'done');
    ui.contextNote.textContent = `${result.steps} step${result.steps === 1 ? '' : 's'}`;
    return { answer: result.summary, result };
  } finally {
    view = null;
    ui.plan.hidden = true;
    ui.paused.hidden = true;
  }
}

/** One entry point for the form and for the test bridge. */
async function run(text: string, runMode: RunMode, opts: RunOpts = {}): Promise<RunOutcome> {
  if (controller) throw new Error('A run is already in progress.');

  ui.input.value = '';
  hideError();
  addMessage('user', text);
  controller = new AbortController();
  setRunning(true);
  setStatus(runMode === 'ask' ? 'Reading the page…' : 'Working…');
  startJournal(text, runMode);

  try {
    if (!capabilities) await probeCapabilities();
    const outcome = runMode === 'ask' ? await runAsk(text) : await runAgentTask(text, opts);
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
    if (runMode === 'agent') postStatus('stopped');
    throw error;
  } finally {
    controller = null;
    setRunning(false);
    ui.input.focus();
  }
}

/* ------------------------------------------------------------------- events */

ui.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (!text || controller) return;
  run(text, mode).catch(() => {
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

function selectMode(next: RunMode): void {
  mode = next;
  const isAsk = next === 'ask';
  ui.modeAsk.classList.toggle('is-active', isAsk);
  ui.modeAgent.classList.toggle('is-active', !isAsk);
  ui.modeAsk.setAttribute('aria-selected', String(isAsk));
  ui.modeAgent.setAttribute('aria-selected', String(!isAsk));
  ui.input.placeholder = isAsk
    ? 'Ask about this page…'
    : 'Describe a task, e.g. "find the cheapest flight to Lisbon on January 8th"';
}

ui.modeAsk.addEventListener('click', () => selectMode('ask'));
ui.modeAgent.addEventListener('click', () => selectMode('agent'));
ui.settings.addEventListener('click', () => chrome.runtime.openOptionsPage());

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
    history.length = 0;
    currentRun = null;
    view = null;
    ui.transcript.replaceChildren();
    hideError();
    ui.contextNote.textContent = '';
    void chrome.storage.local.remove('lastRun').catch(() => undefined);
  },
});

selectMode('ask');
await restoreLastRun();
refreshBypassNote();
void probeCapabilities();
void refreshSharing();
ui.input.focus();
