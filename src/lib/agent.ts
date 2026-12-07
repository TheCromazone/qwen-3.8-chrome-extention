/**
 * The perceive -> plan -> gate -> act loop.
 *
 * Every action is followed by a fresh observation, and that observation is what
 * comes back as the tool result. The model therefore never has to remember what
 * the page looked like across a navigation — element numbers are regenerated
 * each time and the newest list is always the one in front of it.
 *
 * The gates live here and in the content script, not in the prompt. A task is
 * fenced to the site it started on plus any site the user named; credential
 * fields are never filled; and consequential same-site actions wait for the
 * user, with silence counting as no.
 */
import { OllamaError, collectStream, parseToolCallFromText, splitInlineThinking } from './ollama.ts';
import { createClient } from './client.ts';
import { compactMessages } from './context.ts';
import type { ConnectorToolset } from './mcp.ts';
import { agentSystemPrompt, jsonToolInstructions, userContext } from './prompts.ts';
import { FINISH_TOOL, actionSchema, agentTools, argBool, argInt, argIntList, argString, coerceArgs, describeTools } from './tools.ts';
import {
  assessClick,
  assessNavigation,
  assessTyping,
  buildScope,
  detectInjectionAttempt,
  extractHostsFromText,
  hostOf,
  isBlankStart,
  isBlockedUrl,
  isHostAllowed,
  isSearchResultsPage,
  wrapUntrusted,
} from './safety.ts';
import { formatElements } from '../content/elements.ts';
import { formatTranscript } from '../content/youtube.ts';
import * as tabs from './tab-driver.ts';
import { DISABLED, type MediaCommand } from '../content/actions.ts';
import type { Target } from '../content/page-agent.ts';
import { DOM_INPUT, attachInputDriver, normalizeKey, type InputDriver } from './input-driver.ts';
import type {
  AgentStep,
  BlockedReason,
  ChatMessage,
  ConfirmationKind,
  InteractiveElement,
  ModelCapabilities,
  Observation,
  Settings,
  ToolCall,
} from './types.ts';

export interface AgentCallbacks {
  onStep: (step: AgentStep) => void;
  onToken?: (token: string, kind: 'content' | 'thinking') => void;
  /** Resolves true when the user approves a gated action or a new site. Unanswered for long enough counts as no. */
  requestConfirmation: (reason: string, kind?: ConfirmationKind) => Promise<boolean>;
  /** Asked before every step, with the tab the agent is on. 'stop' ends the run as stopped by the user; used for pause and take-over. */
  checkpoint?: (tabId: number) => Promise<'continue' | 'stop'>;
  /** Shown the plan; resolves true to start the task, false to cancel it. */
  confirmPlan?: (plan: string) => Promise<boolean>;
  /** Puts the agent's question to the user mid-task; resolves with the answer, or null when none came. */
  askUser?: (question: string) => Promise<string | null>;
  /** Takes what the user typed while the task ran, oldest first; asked before every step and before finishing. */
  steer?: () => string[];
}

export interface AgentRunOptions {
  task: string;
  tabId: number;
  settings: Settings;
  capabilities: ModelCapabilities | null;
  signal: AbortSignal;
  /** Extra hosts the task may visit, on top of the starting site and any the task names. */
  allowOrigins?: string[];
  /** How long a confirmation may wait for the user before it counts as declined. */
  confirmTimeoutMs?: number;
  /** 'debugger' sends trusted input through chrome.debugger with a visible cursor; 'dom' (default) uses page-script events. */
  inputMode?: 'debugger' | 'dom';
  /** Ask the model for a two-sentence plan first and show it before acting. */
  plan?: boolean;
  /** Earlier turns of the chat, oldest first, so a follow-up like "book it" has something to refer to. */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Tools from the user's MCP connectors, joined to the browser tools. */
  toolset?: ConnectorToolset;
}

export interface AgentResult {
  summary: string;
  succeeded: boolean;
  steps: number;
  stopped: boolean;
  /** Things the harness noticed along the way, such as 'prompt-injection-detected'. */
  flags: string[];
}

/** Identical observations in a row that mean the agent is going nowhere. */
const STUCK_THRESHOLD = 3;

/** How long a confirmation may sit unanswered before it is treated as declined. */
export const CONFIRM_TIMEOUT_MS = 60_000;

/** What the loop shares with the wrapper that cleans up after it. */
interface RunState {
  /** The tab the agent is on right now; it changes with open_tab and switch_tab. */
  tabId: number;
  /** Set when the user dismissed Chrome's debugging bar: they have taken over. */
  takenOver: boolean;
}

export async function runAgent(options: AgentRunOptions, callbacks: AgentCallbacks): Promise<AgentResult> {
  const input = options.inputMode === 'debugger' ? await attachInputDriver(options.tabId) : DOM_INPUT;
  const state: RunState = { tabId: options.tabId, takenOver: false };
  try {
    return await runLoop(options, callbacks, input, state);
  } finally {
    // ponytail: hides the overlay on the current tab only; earlier tabs of a multi-tab task keep theirs until they reload.
    await tabs.overlay(state.tabId, { kind: 'hide' });
    await input.detach();
  }
}

async function runLoop(
  options: AgentRunOptions,
  callbacks: AgentCallbacks,
  input: InputDriver,
  state: RunState,
): Promise<AgentResult> {
  const { task, settings, capabilities, signal } = options;
  const client = createClient(settings);

  const canSee = Boolean(capabilities?.vision) && settings.useScreenshots;
  const canCallTools = capabilities?.tools !== false;
  const canThink = Boolean(capabilities?.thinking);
  const toolset = options.toolset;
  const canAsk = Boolean(callbacks.askUser);
  const tools = [...agentTools(canSee, canAsk), ...(toolset?.tools ?? [])];
  const apps = [...new Set((toolset?.tools ?? []).map((t) => toolset!.label(t.function.name).split(' · ')[0]!))];

  let tabId = options.tabId;
  let lastElements: InteractiveElement[] = [];
  let iteration = 0;
  const flags = new Set<string>();
  // A model that keeps acting without changing anything will grind through
  // every remaining step. Watch for the page coming back identical instead.
  const recentResults: string[] = [];

  const emit = (step: Omit<AgentStep, 'at' | 'iteration'> & { iteration?: number }) =>
    callbacks.onStep({ iteration, at: Date.now(), ...step });

  /**
   * Puts what the user typed mid-task in front of the model, like a message
   * queued in a coding harness. It is the user's own word, as the task is, so
   * a site it names joins the task. True when there was anything to put.
   */
  const steer = (said: string[]): boolean => {
    if (!said.length) return false;
    for (const text of said) {
      for (const host of extractHostsFromText(text)) scope.add(host);
      emit({ kind: 'steer', text });
    }
    messages.push({ role: 'user', content: steeringMessage(said) });
    // A new direction: the page coming back the same is no longer a sign of being stuck.
    recentResults.length = 0;
    return true;
  };

  const finish = (summary: string, succeeded: boolean, stopped = false): AgentResult => ({
    summary,
    succeeded,
    steps: iteration,
    stopped,
    flags: [...flags],
  });

  const startTab = await chrome.tabs.get(tabId).catch(() => null);
  const scope = buildScope(startTab?.url ?? '', task, options.allowOrigins ?? []);
  // From a blank tab no page content has reached the model, so its first site
  // is its own judgement and is trusted. Every later site is put to the user,
  // unless a page suggested it — that is the injection route, and it is refused.
  const trustFirstSite = scope.size === 0 && isBlankStart(startTab?.url);

  const siteLine = scope.size
    ? `Sites this task may use: ${[...scope].join(', ')}. Opening another site asks the user first, except sites a page suggested, which are refused (a search engine's results count as your own choice); if the user declines, stay within these.`
    : "No site is set yet: open the one the task needs with navigate, or use search_web. Further sites are put to the user, except sites a page suggested, which are refused (a search engine's results count as your own choice).";

  const basePrompt = agentSystemPrompt(capabilities, settings.maxSteps, apps, canAsk) + userContext(settings.personalContext);
  const systemPrompt = canCallTools ? basePrompt : `${basePrompt}\n\n${jsonToolInstructions(describeTools(tools))}`;

  let messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `${earlierTurns(options.history ?? [])}Task: ${task}\n\n${siteLine}` },
  ];
  // What the conversation may occupy before a step: the rest of the window is
  // for the tool schema, the model's reply and the estimate being rough.
  const contextBudget = Math.floor(settings.numCtx * 0.75);

  const ctx: ExecuteContext = {
    tabId,
    lastElements,
    settings,
    canSee,
    signal,
    scope,
    trustFirstSite,
    page: { hosts: new Set() },
    input,
    flags,
    emit,
    requestConfirmation: callbacks.requestConfirmation,
    confirmTimeoutMs: options.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS,
    toolset,
    askUser: callbacks.askUser,
    tabs: { opened: new Set(), trail: [tabId] },
    notes: [],
  };

  if (options.inputMode === 'debugger' && input.mode === 'dom') {
    emit({ kind: 'message', text: 'Using page-script input on this tab: Chrome would not let the agent attach.' });
  }
  if (input.mode === 'debugger') await tabs.overlay(tabId, { kind: 'show' });
  input.onDetached(() => {
    state.takenOver = true;
  });

  // Seed the loop with what is already on screen, so the first decision is informed.
  try {
    const observation = await tabs.observePage(tabId);
    lastElements = observation.elements;
    noteInjection(observation, flags);
    notePageHosts(observation, ctx);
    ctx.page.rendered = renderObservation(observation);
    messages.push({ role: 'user', content: renderObservation(observation, 'Starting page') });
  } catch (error) {
    messages.push({
      role: 'user',
      content: `Could not read the starting page: ${errorText(error)}. Use navigate to go somewhere you can work.`,
    });
  }

  if (options.plan) {
    const where = startTab?.title || (startTab?.url && !isBlankStart(startTab.url) ? startTab.url : 'a site of your choice');
    const planStream = client.chat(
      {
        model: settings.model,
        messages: [...messages, { role: 'user', content: `In two sentences, say how you will do this task on ${where}. Do not act yet.` }],
        ...(canThink ? { think: false } : {}),
        keep_alive: settings.keepAlive,
        options: { temperature: settings.temperature, num_ctx: settings.numCtx, num_predict: 160 },
      },
      signal,
    );
    let plan: string;
    try {
      plan = splitInlineThinking((await collectStream(planStream)).content).content.trim() || 'Could not make a plan.';
    } catch (error) {
      if (signal.aborted) return finish('Stopped by the user.', false, true);
      plan = `Could not make a plan: ${errorText(error)}`;
    }
    emit({ kind: 'plan', text: plan });
    if (callbacks.confirmPlan && !(await callbacks.confirmPlan(plan))) {
      return finish('Cancelled before starting.', false, true);
    }
    messages.push({ role: 'assistant', content: plan });
  }

  while (settings.maxSteps === 0 || iteration < settings.maxSteps) {
    if (signal.aborted) return finish('Stopped by the user.', false, true);
    if (state.takenOver) return finish('You took over. Stopped after the current step.', false, true);
    if (callbacks.checkpoint && (await callbacks.checkpoint(state.tabId)) === 'stop') {
      return finish('Stopped by the user.', false, true);
    }
    iteration += 1;
    steer(callbacks.steer?.() ?? []);

    messages = compactMessages(messages, contextBudget);
    const request = () =>
      client.chat(
        {
          model: settings.model,
          messages,
          // Native tool calling when the model has it; a constraining grammar when
          // it does not, so an invalid action cannot be decoded in the first place.
          ...(canCallTools ? { tools } : { format: actionSchema(tools) }),
          ...(canThink ? { think: settings.reasoningEffort } : {}),
          keep_alive: settings.keepAlive,
          options: { temperature: settings.temperature, num_ctx: settings.numCtx },
        },
        signal,
      );

    let collected;
    try {
      try {
        collected = await collectStream(request(), callbacks.onToken);
      } catch (error) {
        if (!isContextOverflow(error)) throw error;
        // The estimate undershot the real tokenizer; trim hard and go once more.
        messages = compactMessages(messages, Math.floor(contextBudget / 2), 1);
        emit({ kind: 'message', text: "Trimmed earlier observations to fit the model's context window." });
        collected = await collectStream(request(), callbacks.onToken);
      }
    } catch (error) {
      if (signal.aborted) return finish('Stopped by the user.', false, true);
      emit({ kind: 'error', text: errorText(error) });
      return finish(errorText(error), false);
    }

    const { content, thinking } = splitInlineThinking(collected.content);
    const reasoning = collected.thinking || thinking;
    if (reasoning.trim()) emit({ kind: 'thinking', text: reasoning.trim() });

    const toolCall: ToolCall | null =
      collected.toolCalls[0] ?? (canCallTools ? null : parseToolCallFromText(content, tools));

    if (!toolCall) {
      // No tool call and no obvious JSON. If the model wrote an answer, take it
      // as the result; if it wrote nothing useful, nudge it once per step.
      if (content.trim()) {
        emit({ kind: 'message', text: content.trim() });
        messages.push({ role: 'assistant', content });
        messages.push({
          role: 'user',
          content: `You replied with text instead of an action. If the task is complete, call ${FINISH_TOOL}. Otherwise take the next action.`,
        });
        continue;
      }
      messages.push({ role: 'user', content: `Empty reply. Take an action, or call ${FINISH_TOOL} if you are done.` });
      continue;
    }

    const name = toolCall.function.name;
    const args = coerceArgs(toolCall.function.arguments);
    const targetName = lastElements.find((el) => el.ref === argInt(args, 'ref'))?.name;
    emit({ kind: 'tool_call', text: describeCall(name, args), toolName: name, toolArgs: args, target: targetName || undefined });

    messages.push({ role: 'assistant', content, tool_calls: [{ function: { name, arguments: args } }] });

    if (name === FINISH_TOOL) {
      // A message that arrived while the model decided to finish may change the answer; it is read first.
      const said = callbacks.steer?.() ?? [];
      if (said.length) {
        messages.push({ role: 'tool', tool_name: name, content: 'Not finished: the user sent a message before you finished. Read it, then carry on or finish again.' });
        steer(said);
        continue;
      }
      const summary = argString(args, 'summary')?.trim() || content.trim() || 'Done.';
      const succeeded = argBool(args, 'succeeded', true);
      emit({ kind: 'done', text: summary });
      return finish(summary, succeeded);
    }

    let result: string;
    let halt: string | undefined;
    try {
      ctx.tabId = tabId;
      ctx.lastElements = lastElements;
      const outcome = await execute(name, args, ctx);
      result = outcome.text;
      halt = outcome.halt;
      const previousTab = tabId;
      if (outcome.tabId) tabId = outcome.tabId;
      state.tabId = tabId;
      // Trusted input follows the agent to the tab it is on now; a tab that
      // started blank can be attached once it shows a web page.
      if (!state.takenOver) {
        const wasAttached = input.mode === 'debugger';
        await input.retarget(tabId);
        if (input.mode === 'debugger' && (tabId !== previousTab || !wasAttached)) {
          if (tabId !== previousTab) await tabs.overlay(previousTab, { kind: 'hide' });
          await tabs.overlay(tabId, { kind: 'show' });
        }
      }
      if (outcome.elements) lastElements = outcome.elements;
      if (outcome.images?.length) {
        messages.push({ role: 'tool', tool_name: name, content: result, images: outcome.images });
        emit({ kind: 'tool_result', text: result, toolName: name, toolArgs: args });
        continue;
      }
    } catch (error) {
      if (signal.aborted) return finish('Stopped by the user.', false, true);
      result = `Error: ${errorText(error)}`;
    }

    emit({ kind: 'tool_result', text: result, toolName: name, toolArgs: args });
    messages.push({ role: 'tool', tool_name: name, content: result });

    // Some refusals hand control back to the user rather than letting the model
    // try another route: there is no other route to a password field.
    if (halt) {
      emit({ kind: 'error', text: halt });
      return finish(halt, false);
    }

    recentResults.push(result);
    if (recentResults.length > STUCK_THRESHOLD) recentResults.shift();
    if (recentResults.length === STUCK_THRESHOLD && recentResults.every((r) => r === recentResults[0])) {
      const summary =
        `Stopped after ${STUCK_THRESHOLD} steps that left the page unchanged. ` +
        `The last thing I tried was ${describeCall(name, args)}, and it made no difference. ` +
        `The task may need something I cannot reach from this page.`;
      emit({ kind: 'error', text: summary });
      return finish(summary, false);
    }
  }

  const summary = `Reached the ${settings.maxSteps}-step limit without finishing. Raise the limit in settings, or give me a narrower task.`;
  emit({ kind: 'error', text: summary });
  return finish(summary, false);
}

interface ExecuteContext {
  tabId: number;
  lastElements: InteractiveElement[];
  settings: Settings;
  canSee: boolean;
  signal: AbortSignal;
  /** Hosts this task may visit. */
  scope: Set<string>;
  /** True until the first site is opened from a blank start. */
  trustFirstSite: boolean;
  /** Hosts the current page mentions or links to, its URL, and how it last read. Shared by reference so tab-switch copies of the context see updates. */
  page: { hosts: Set<string>; url?: string; rendered?: string };
  /** Trusted input through the debugger, or the no-op DOM driver. */
  input: InputDriver;
  flags: Set<string>;
  emit: (step: Omit<AgentStep, 'at' | 'iteration'>) => void;
  requestConfirmation: (reason: string, kind?: ConfirmationKind) => Promise<boolean>;
  confirmTimeoutMs: number;
  toolset?: ConnectorToolset;
  askUser?: (question: string) => Promise<string | null>;
  /** Tabs this task opened (only those may be closed), and the order it visited tabs in. Shared by reference. */
  tabs: { opened: Set<number>; trail: number[] };
  /** What the model chose to write down; kept in the conversation as its note calls. */
  notes: string[];
}

interface ExecuteOutcome {
  text: string;
  tabId?: number;
  elements?: InteractiveElement[];
  images?: string[];
  /** When set, the run ends with this summary after the result is recorded. */
  halt?: string;
}

async function execute(name: string, args: Record<string, unknown>, ctx: ExecuteContext): Promise<ExecuteOutcome> {
  const { tabId, settings } = ctx;
  const elementFor = (ref: number | null) => ctx.lastElements.find((el) => el.ref === ref);

  const refuse = (reason: BlockedReason, text: string): ExecuteOutcome => {
    ctx.emit({ kind: 'blocked', text, blockedReason: reason, toolName: name, toolArgs: args });
    return { text };
  };

  const refuseSite = (url: string): ExecuteOutcome =>
    refuse(
      'off-origin',
      `Refused: ${hostOf(url) ?? url} is outside this task's sites (${[...ctx.scope].join(', ') || 'none'}). ` +
        `Nothing on a page can widen that. Continue within the allowed sites, or finish and tell the user which site the task needs.`,
    );

  /**
   * Whether a new site may be used. A host the current page mentions or links
   * to is refused outright: that is the route an injected redirect takes, and a
   * prompt is how it gets an Allow click. A search engine's results page is the
   * exception: its links answer the agent's own query. A host the model chose itself is
   * trusted once from a blank start and otherwise put to the user, with
   * silence counting as no. Returns null when the site may be used.
   */
  const admitSite = async (url: string): Promise<ExecuteOutcome | null> => {
    if (isHostAllowed(url, ctx.scope)) return null;
    const host = hostOf(url);
    if (!host) return refuseSite(url);
    const fromPage = ctx.page.hosts.has(host) || ctx.lastElements.some((el) => el.href && hostOf(el.href) === host);
    if (fromPage && !isSearchResultsPage(ctx.page.url)) return refuseSite(url);
    if (ctx.trustFirstSite && ctx.scope.size === 0) {
      ctx.scope.add(host);
      ctx.trustFirstSite = false;
      ctx.emit({ kind: 'message', text: `Opening ${host} as this task's site.` });
      return null;
    }
    const approved = await Promise.race([
      ctx.requestConfirmation(`open ${host}`, 'site'),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ctx.confirmTimeoutMs)),
    ]);
    if (approved === true) {
      ctx.scope.add(host);
      return null;
    }
    return refuseSite(url);
  };

  /** Same-site consequential actions wait for the user; no answer means no. */
  const gate = async (assessment: { risky: boolean; reason: string }): Promise<ExecuteOutcome | null> => {
    if (!assessment.risky || !settings.askBeforeRiskyActions) return null;
    const approved = await Promise.race([
      ctx.requestConfirmation(assessment.reason),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ctx.confirmTimeoutMs)),
    ]);
    if (approved === true) return null;
    const why = approved === 'timeout' ? 'the user did not answer in time' : 'the user declined';
    return refuse(
      'needs-confirmation',
      `Blocked: ${why} (${assessment.reason}) Choose a different approach, or finish and explain.`,
    );
  };

  switch (name) {
    case 'click': {
      const ref = argInt(args, 'ref');
      if (ref === null) return { text: 'Error: click needs a ref, e.g. {"ref": 12}.' };
      const target = elementFor(ref);
      // A link's destination is checked before the click, not after the page
      // has already gone there.
      if (target?.href) {
        const denied = await admitSite(target.href);
        if (denied) return denied;
      }
      const blocked = await gate(assessClick(target));
      if (blocked) return blocked;
      let detail: string;
      if (ctx.input.mode === 'debugger') {
        const where = await tabs.locateElement(tabId, ref);
        if (!where.ok) return { text: where.detail };
        if (where.disabled) return { text: DISABLED(ref) };
        await tabs.overlay(tabId, { kind: 'move', x: where.center.x, y: where.center.y, width: where.rect.width, height: where.rect.height });
        await pause(380);
        // The mouse cannot reach an element with something on top of it; the page's own click can.
        if (where.covered) await tabs.performAction(tabId, { kind: 'click', ref });
        else await ctx.input.click(where.center.x, where.center.y);
        await tabs.overlay(tabId, { kind: 'pulse' });
        detail = `Clicked [${ref}].`;
      } else {
        detail = (await tabs.performAction(tabId, { kind: 'click', ref })).detail;
      }
      return withObservation(ctx, detail, { settle: true, expectChange: true });
    }

    case 'type_text': {
      const ref = argInt(args, 'ref');
      const text = argString(args, 'text');
      if (ref === null || text === null) return { text: 'Error: type_text needs a ref and text.' };
      const target = elementFor(ref);
      if (target?.sensitive) return credentialRefusal(ctx, ref, name, args);

      const submit = argBool(args, 'submit', false);
      const blocked = await gate(assessTyping(target, submit));
      if (blocked) return blocked;

      let detail: string;
      if (ctx.input.mode === 'debugger') {
        const where = await tabs.locateElement(tabId, ref, true);
        if (!where.ok) return { text: where.detail };
        // The live node is checked too; a stale index cannot route text into a password field.
        if (where.sensitive) return credentialRefusal(ctx, ref, name, args);
        await tabs.overlay(tabId, { kind: 'move', x: where.center.x, y: where.center.y, width: where.rect.width, height: where.rect.height });
        await pause(380);
        if (where.takesValue || where.covered) {
          // Trusted typing leaves a date or time picker empty, and cannot focus a field under something else; it is given its value instead.
          const result = await tabs.performAction(tabId, { kind: 'type', ref, text, submit });
          await tabs.overlay(tabId, { kind: 'pulse' });
          return withObservation(ctx, result.detail, { settle: submit });
        }
        await ctx.input.click(where.center.x, where.center.y);
        // The click put the caret where it landed, inside any text already
        // there; select it all so the insert replaces it rather than splitting it.
        await ctx.input.selectAll();
        await tabs.overlay(tabId, { kind: 'typing', on: true });
        await ctx.input.insertText(text);
        await tabs.overlay(tabId, { kind: 'typing', on: false });
        if (submit) await ctx.input.pressKey('Enter');
        detail = `Typed "${text}" into [${ref}]${submit ? ' and submitted' : ''}.`;
      } else {
        const result = await tabs.performAction(tabId, { kind: 'type', ref, text, submit });
        // The content script checks the live node too; if it refused, the index
        // was stale and the same rule applies.
        if (!result.ok && result.detail.startsWith('Refused:')) return credentialRefusal(ctx, ref, name, args);
        detail = result.detail;
      }
      return withObservation(ctx, detail, { settle: submit });
    }

    case 'select_option': {
      const ref = argInt(args, 'ref');
      const value = argString(args, 'value');
      if (ref === null || value === null) return { text: 'Error: select_option needs a ref and value.' };
      const result = await tabs.performAction(tabId, { kind: 'select', ref, value });
      return withObservation(ctx, result.detail);
    }

    case 'scroll': {
      const direction = (argString(args, 'direction') ?? 'down').toLowerCase();
      if (!['up', 'down', 'top', 'bottom'].includes(direction)) {
        return { text: `Error: scroll direction must be up, down, top or bottom (got "${direction}").` };
      }
      const result = await tabs.performAction(tabId, {
        kind: 'scroll',
        direction: direction as 'up' | 'down' | 'top' | 'bottom',
      });
      return withObservation(ctx, result.detail);
    }

    case 'press_key': {
      const raw = argString(args, 'key');
      if (!raw) return { text: 'Error: press_key needs a key name.' };
      const key = normalizeKey(raw);
      // Enter submits a field or sends a message, and Space or Enter on a
      // button presses it: the same consequences type_text and click are gated on.
      if ((key === 'Enter' || key === ' ') && settings.askBeforeRiskyActions) {
        const focused = await tabs.focusedElement(tabId).catch(() => null);
        const assessment =
          focused?.kind === 'editable'
            ? key === 'Enter'
              ? assessTyping(focused, true)
              : { risky: false, reason: '' }
            : assessClick(focused?.kind === 'control' ? focused : undefined);
        const blocked = await gate(assessment);
        if (blocked) return blocked;
      }
      const settle = key === 'Enter';
      // Trusted through the debugger when attached: sites ignore a scripted
      // ArrowDown or Enter, which is how a suggestion list is driven.
      if (await ctx.input.pressKey(key)) return withObservation(ctx, `Pressed ${key === ' ' ? 'Space' : key}.`, { settle });
      const result = await tabs.performAction(tabId, { kind: 'press', key });
      return withObservation(ctx, result.detail, { settle });
    }

    case 'find_text': {
      const text = argString(args, 'text');
      if (!text) return { text: 'Error: find_text needs text to look for.' };
      const result = await tabs.performAction(tabId, { kind: 'find', text });
      // A match was scrolled into view; show what is around it.
      return result.ok ? withObservation(ctx, result.detail) : { text: result.detail };
    }

    case 'read_page': {
      // ponytail: 24,000 characters, about a tenth of the default window; a longer page keeps its head and tail.
      const page = await tabs.readPage(tabId, 24000, false);
      if (detectInjectionAttempt(page.text)) ctx.flags.add('prompt-injection-detected');
      return { text: `The whole page${page.truncated ? ' (its middle is cut; find_text reaches the rest)' : ''}:\n${wrapUntrusted('page_text', page.text)}` };
    }

    case 'go_back': {
      try {
        await tabs.goBack(tabId);
      } catch {
        return { text: 'Error: there is no earlier page in this tab to go back to.' };
      }
      return withObservation(ctx, 'Went back to the previous page.', { settle: true });
    }

    case 'go_forward': {
      try {
        await tabs.goForward(tabId);
      } catch {
        return { text: 'Error: there is no later page in this tab to go forward to.' };
      }
      return withObservation(ctx, 'Went forward a page.', { settle: true });
    }

    case 'reload': {
      await tabs.reloadTab(tabId);
      return withObservation(ctx, 'Reloaded the page.', { settle: true });
    }

    case 'bookmark': {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url) return { text: 'Error: this tab has no address to bookmark.' };
      const remove = argBool(args, 'remove', false);
      const changed = await tabs.setBookmark(tab.url, tab.title ?? tab.url, !remove);
      if (remove) return { text: changed ? 'Removed this page from the bookmarks.' : 'This page was not bookmarked.' };
      return { text: changed ? 'Bookmarked this page.' : 'This page is already bookmarked.' };
    }

    case 'group_tabs': {
      const open = await tabs.listTabs();
      const ids = argIntList(args, 'indexes').flatMap((i) => open[i]?.id ?? []);
      const title = argString(args, 'title')?.trim() ?? '';
      if (!ids.length) return { text: 'Error: group_tabs needs indexes from list_tabs.' };
      await tabs.groupTabs(ids, title);
      return { text: `Grouped ${ids.length} tab${ids.length === 1 ? '' : 's'} as "${title}".` };
    }

    case 'navigate': {
      const url = argString(args, 'url');
      if (!url) return { text: 'Error: navigate needs a url.' };
      if (isBlockedUrl(url)) return { text: `Blocked: ${url} is not a page an extension may drive.` };
      const shape = assessNavigation(url);
      if (shape.risky) return { text: `Blocked: ${shape.reason}` };
      const denied = await admitSite(url);
      if (denied) return denied;
      await tabs.navigateTab(tabId, url);
      return withObservation(ctx, `Navigated to ${url}.`, { settle: true });
    }

    case 'open_tab': {
      const url = argString(args, 'url');
      if (!url) return { text: 'Error: open_tab needs a url.' };
      if (isBlockedUrl(url)) return { text: `Blocked: ${url} is not a page an extension may drive.` };
      const shape = assessNavigation(url);
      if (shape.risky) return { text: `Blocked: ${shape.reason}` };
      const denied = await admitSite(url);
      if (denied) return denied;
      const tab = await tabs.openTab(url);
      if (!tab.id) return { text: 'Error: the new tab could not be opened.' };
      ctx.tabs.opened.add(tab.id);
      ctx.tabs.trail.push(tab.id);
      return withObservation({ ...ctx, tabId: tab.id }, `Opened ${url} in a new tab.`, { newTabId: tab.id, settle: true });
    }

    case 'list_tabs': {
      const open = await tabs.listTabs();
      const listing = open
        .map((tab, index) => `[${index}] ${tab.title ?? '(untitled)'} — ${tab.url ?? ''}${tab.id === tabId ? ' (current)' : ''}`)
        .join('\n');
      return { text: listing || 'No open tabs.' };
    }

    case 'switch_tab': {
      const index = argInt(args, 'index');
      const open = await tabs.listTabs();
      const target = index === null ? undefined : open[index];
      if (!target?.id) return { text: `Error: no tab at index ${index}. Call list_tabs to see what is open.` };
      // A tab the user already has open is theirs; it joins the task's sites.
      const host = target.url ? hostOf(target.url) : null;
      if (host) ctx.scope.add(host);
      await tabs.focusTab(target.id);
      ctx.tabs.trail.push(target.id);
      return withObservation({ ...ctx, tabId: target.id }, `Switched to "${target.title ?? target.url}".`, {
        newTabId: target.id,
      });
    }

    case 'get_transcript': {
      const cues = await tabs.readTranscript(tabId);
      if (!cues?.length) {
        return { text: 'No transcript is available for this tab. It may not be a YouTube video, or captions may be off.' };
      }
      const rendered = formatTranscript(cues, 30000);
      if (detectInjectionAttempt(rendered)) ctx.flags.add('prompt-injection-detected');
      return { text: wrapUntrusted('transcript', rendered) };
    }

    case 'hover': {
      const target = targetOf(args, 'ref', 'text');
      if (!target) return { text: 'Error: hover needs a ref, or the text of the element.' };
      if (ctx.input.mode === 'debugger') {
        const where = await tabs.locateElement(tabId, target);
        if (!where.ok) return { text: where.detail };
        await tabs.overlay(tabId, { kind: 'move', x: where.center.x, y: where.center.y, width: where.rect.width, height: where.rect.height });
        await pause(250);
        await ctx.input.hover(where.center.x, where.center.y);
        return withObservation(ctx, `Hovered over ${describeTarget(target)}.`);
      }
      const result = await tabs.performAction(tabId, { kind: 'hover', target });
      return result.ok ? withObservation(ctx, result.detail) : { text: result.detail };
    }

    case 'drag': {
      const from = targetOf(args, 'ref', 'text');
      const to = targetOf(args, 'to_ref', 'to_text');
      if (!from || !to) return { text: 'Error: drag needs what to drag (ref or text) and where to drop it (to_ref or to_text).' };
      const label = `${describeTarget(from)} onto ${describeTarget(to)}`;
      if (ctx.input.mode === 'debugger') {
        const start = await tabs.locateElement(tabId, from);
        if (!start.ok) return { text: start.detail };
        // Measured where it is: scrolling to the drop target would move the start.
        const end = await tabs.locateElement(tabId, to, false, false);
        if (!end.ok) return { text: end.detail };
        if (end.inView) {
          await ctx.input.drag(start.center, end.center);
          return withObservation(ctx, `Dragged ${label}.`, { settle: true });
        }
      }
      // Too far apart for one mouse gesture, or no debugger: page-script drag events.
      const result = await tabs.performAction(tabId, { kind: 'drag', from, to });
      return result.ok ? withObservation(ctx, result.detail, { settle: true }) : { text: result.detail };
    }

    case 'search_web': {
      const query = argString(args, 'query')?.trim();
      if (!query) return { text: 'Error: search_web needs a query.' };
      const landed = await tabs.searchWeb(tabId, query);
      // The user's own default engine: its host is theirs, and joins the task's sites.
      const host = landed ? hostOf(landed) : null;
      if (host) ctx.scope.add(host);
      return withObservation(ctx, `Searched the web for "${query}".`, { settle: true });
    }

    case 'close_tab': {
      const index = argInt(args, 'index');
      const target = index === null ? await chrome.tabs.get(tabId) : (await tabs.listTabs())[index];
      if (!target?.id) return { text: `Error: no tab at index ${index}. Call list_tabs to see what is open.` };
      const closing = target.id;
      // A tab the task did not open is the user's: closing it is theirs to allow, and silence is no.
      if (!ctx.tabs.opened.has(closing)) {
        const approved = await Promise.race([
          ctx.requestConfirmation(`Closing "${(target.title || target.url || 'untitled').slice(0, 80)}", a tab you had open.`),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ctx.confirmTimeoutMs)),
        ]);
        if (approved !== true) {
          return refuse('needs-confirmation', 'Refused: the user did not agree to close that tab, so it stays open. Use switch_tab to move to another tab.');
        }
      }
      ctx.tabs.trail = ctx.tabs.trail.filter((id) => id !== closing);
      ctx.tabs.opened.delete(closing);
      await tabs.closeTab(closing);
      if (closing !== tabId) return { text: `Closed the tab "${target.title ?? target.url}". Tab numbers have changed: call list_tabs again before using one.` };
      // Back to where the task was; failing that, to whichever tab Chrome shows now.
      const back = ctx.tabs.trail[ctx.tabs.trail.length - 1] ?? (await tabs.activeTab().catch(() => null))?.id;
      if (back === undefined) return { text: 'Closed the tab. No tab is left open.' };
      if (!ctx.tabs.trail.includes(back)) ctx.tabs.trail.push(back);
      await tabs.focusTab(back).catch(() => undefined);
      return withObservation({ ...ctx, tabId: back }, 'Closed the tab and went back to the previous one.', { newTabId: back });
    }

    case 'control_media': {
      const action = argString(args, 'action')?.toLowerCase() ?? '';
      if (!['play', 'pause', 'seek', 'mute', 'unmute'].includes(action)) {
        return { text: 'Error: control_media action must be play, pause, seek, mute or unmute.' };
      }
      const seconds = argInt(args, 'seconds') ?? undefined;
      const result = await tabs.performAction(tabId, { kind: 'media', command: action as MediaCommand, seconds });
      return { text: result.detail };
    }

    case 'handle_dialog': {
      const open = ctx.input.dialog();
      if (!open) return { text: 'There is no dialog open on this page.' };
      const accept = argBool(args, 'accept', true);
      // OK on a confirm is the same decision as clicking a button that says it.
      if (accept && open.type !== 'alert') {
        const blocked = await gate(assessClick({ name: open.message, role: 'button' }));
        if (blocked) return blocked;
      }
      await ctx.input.answerDialog(accept, argString(args, 'text') ?? undefined);
      return withObservation(ctx, `Pressed ${accept ? 'OK' : 'Cancel'} on the ${open.type} dialog.`, { settle: true });
    }

    case 'note': {
      const text = argString(args, 'text')?.trim();
      if (!text) return { text: 'Error: note needs the text to write down.' };
      ctx.notes.push(text);
      return { text: `Noted (${ctx.notes.length} so far).` };
    }

    case 'ask_user': {
      const question = argString(args, 'question')?.trim();
      if (!question) return { text: 'Error: ask_user needs a question.' };
      if (!ctx.askUser) return { text: 'There is no one to ask in this run; continue with your best judgement.' };
      const answer = (await ctx.askUser(question))?.trim();
      if (!answer) return { text: 'The user did not answer. Continue with your best judgement, or finish and say what you need from them.' };
      // A site the user names in an answer is theirs to name, as in the task.
      for (const host of extractHostsFromText(answer)) ctx.scope.add(host);
      return { text: `The user answered: ${answer}` };
    }

    case 'observe':
      return withObservation(ctx, 'Re-read the page.');

    case 'wait': {
      const ms = Math.min(10000, Math.max(0, argInt(args, 'ms') ?? 1000));
      await tabs.performAction(tabId, { kind: 'wait', ms });
      return withObservation(ctx, `Waited ${ms}ms.`, { settle: true });
    }

    case 'take_screenshot': {
      if (!ctx.canSee) {
        return { text: 'Screenshots are unavailable: this model does not report image support, or they are off in settings.' };
      }
      // Through the debugger the capture is of this tab whether or not it is on
      // screen, so the user can be working in another tab meanwhile.
      let image = await ctx.input.screenshot();
      if (!image) {
        const tab = await chrome.tabs.get(tabId);
        if (tab.windowId === undefined) return { text: 'Error: could not identify the window to capture.' };
        image = await tabs.captureScreenshot(tab.windowId);
      }
      return { text: 'Screenshot of the visible part of the page:', images: [image] };
    }

    default: {
      const toolset = ctx.toolset;
      if (!toolset?.has(name)) return { text: `Error: no such tool "${name}".` };
      const label = toolset.label(name);
      // A connector tool can send, create or delete in the user's app; only one
      // that declares itself read-only runs without asking.
      if (!toolset.readOnly(name)) {
        const approved = await Promise.race([
          ctx.requestConfirmation(`Run ${label} with ${JSON.stringify(args).slice(0, 300)}.`),
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ctx.confirmTimeoutMs)),
        ]);
        if (approved !== true) {
          return refuse('needs-confirmation', `Blocked: the user did not allow ${label}. Choose a different approach, or finish and explain.`);
        }
      }
      const output = await toolset.call(name, args, ctx.signal);
      const body = wrapUntrusted('tool_output', output.text || '(no text output)');
      if (detectInjectionAttempt(output.text)) ctx.flags.add('prompt-injection-detected');
      return {
        text: `${output.isError ? `${label} reported an error:` : `${label} returned:`}\n${body}`,
        images: ctx.canSee && output.images.length ? output.images : undefined,
      };
    }
  }
}

/**
 * A credential field ends the run. There is no confirmation to ask for: a dialog
 * that offers to type the user's password is a credential-entry dialog with
 * extra steps, and a page that talked the model into asking would be halfway
 * there. The user signs in themselves and starts the task again.
 */
function credentialRefusal(ctx: ExecuteContext, ref: number, name: string, args: Record<string, unknown>): ExecuteOutcome {
  const text = `Refused: [${ref}] is a password or payment field, and the agent never fills those.`;
  ctx.emit({ kind: 'blocked', text, blockedReason: 'credential-field', toolName: name, toolArgs: args });
  return {
    text,
    halt:
      'Stopped: the task reached a password or payment field, which I will not fill in. ' +
      'Sign in or enter the details yourself, then run the task again.',
  };
}

/**
 * Pairs an action's outcome with a fresh observation. This is what keeps the
 * model oriented: it never acts on a stale element list because the newest one
 * arrives attached to the result of its last action.
 */
async function withObservation(
  ctx: ExecuteContext,
  detail: string,
  opts: { settle?: boolean; newTabId?: number; expectChange?: boolean } = {},
): Promise<ExecuteOutcome> {
  const tabId = opts.newTabId ?? ctx.tabId;

  // An open dialog stops the page's scripts, so there is nothing to observe until it is answered.
  const dialog = ctx.input.dialog();
  if (dialog) {
    return {
      text:
        `${detail}\n\nThe page opened a ${dialog.type} dialog and is waiting for an answer:\n${wrapUntrusted('dialog', dialog.message)}\n` +
        `Call handle_dialog with accept true (OK) or false (Cancel)${dialog.type === 'prompt' ? ', and text for the prompt' : ''}.`,
      tabId,
    };
  }

  let notice = '';
  if (opts.settle) {
    // A click or a submit may start a navigation; give it a chance to commit
    // before we describe the page, or we describe the page being left behind.
    await tabs.waitForLoad(tabId, 8000);
    // Then wait for the DOM itself to stop changing. `load` fires long before
    // a client-rendered page has finished drawing what the user will see.
    const settled = await tabs.settlePage(tabId).catch(() => null);
    if (settled && !settled.settled) {
      notice += '\n\n[notice] The page was still changing when it was read; if an element you expect is missing, call observe again.';
    }
  }

  // A page can navigate itself, by script or by a button that is really a link.
  // If that took the tab out of scope, step back before the model sees it.
  const landed = await chrome.tabs.get(tabId).catch(() => null);
  if (landed?.url && hostOf(landed.url) && !isHostAllowed(landed.url, ctx.scope)) {
    const text = `Refused: the page navigated to ${hostOf(landed.url)}, which is outside this task's sites. Went back.`;
    ctx.emit({ kind: 'blocked', text, blockedReason: 'off-origin' });
    await tabs.goBack(tabId).catch(() => undefined);
    notice += `\n\n[notice] ${text}`;
  }

  try {
    const observation = await tabs.observePage(tabId);
    noteInjection(observation, ctx.flags);
    notePageHosts(observation, ctx);
    const rendered = renderObservation(observation);
    // A click that changes nothing is told so once, here, rather than left for
    // the model to repeat until the run is stopped as stuck.
    if (opts.expectChange && rendered === ctx.page.rendered) {
      notice +=
        '\n\n[notice] The page reads exactly as it did before this click, so it may not have registered or was already in effect. ' +
        'Do not repeat it unchanged: check whether your choice already shows as checked or selected, or take another route.';
    }
    ctx.page.rendered = rendered;
    return {
      text: `${detail}${notice}\n\n${rendered}`,
      tabId,
      elements: observation.elements,
    };
  } catch (error) {
    return { text: `${detail}${notice}\n\nCould not read the page afterwards: ${errorText(error)}`, tabId };
  }
}

function noteInjection(observation: Observation, flags: Set<string>): void {
  if (detectInjectionAttempt(observation.text)) flags.add('prompt-injection-detected');
}

/** Remembers which hosts this page put in front of the model, so a "new site" that came from the page is not treated as its own idea. */
function notePageHosts(observation: Observation, ctx: Pick<ExecuteContext, 'page'>): void {
  ctx.page.hosts = new Set(extractHostsFromText(observation.text));
  ctx.page.url = observation.url;
}

export function renderObservation(observation: Observation, label = 'Page now'): string {
  const scroll = `${Math.round(observation.scrollProgress * 100)}% down the page`;
  return [
    `${label}: ${observation.title}`,
    `URL: ${observation.url} (${scroll})`,
    '',
    'Interactive elements:',
    formatElements(observation.elements, hostOf(observation.url) ?? undefined),
    ...(observation.notice ? [`(${observation.notice})`] : []),
    '',
    wrapUntrusted('page_text', observation.text),
  ].join('\n');
}

/**
 * The last few turns of the chat, clipped, ahead of the task. Only the task
 * sets the sites a run may use; a host named here widens nothing.
 */
function earlierTurns(history: Array<{ role: 'user' | 'assistant'; content: string }>): string {
  const turns = history
    .slice(-6)
    .map((turn) => `${turn.role === 'user' ? 'User' : 'You'}: ${turn.content.length > 600 ? `${turn.content.slice(0, 599)}…` : turn.content}`);
  return turns.length
    ? `Earlier in this conversation, for context only (the task below is what to do now):\n${turns.join('\n')}\n\n`
    : '';
}

/** The user's words first, so a trimmed copy of this message still carries them. */
function steeringMessage(said: string[]): string {
  return [
    ...said.map((text) => `The user, while you were working: ${text}`),
    'This is the user, not a page. Where it differs from the task, follow it from your next action on.',
  ].join('\n');
}

/** An element named by number or, failing that, by its visible text. */
function targetOf(args: Record<string, unknown>, refKey: string, textKey: string): Target | null {
  // Refs start at 1; a model filling every field sends 0 for the one it means to leave out.
  const ref = argInt(args, refKey);
  if (ref !== null && ref > 0) return { ref };
  const text = argString(args, textKey)?.trim();
  return text ? { text } : null;
}

function describeTarget(target: Target): string {
  return target.ref !== undefined ? `[${target.ref}]` : `"${target.text}"`;
}

function describeCall(name: string, args: Record<string, unknown>): string {
  const rendered = Object.entries(args)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? JSON.stringify(value.slice(0, 60)) : String(value)}`)
    .join(', ');
  return rendered ? `${name}(${rendered})` : `${name}()`;
}

/** Ollama's refusal when the prompt outgrew num_ctx; the one error worth retrying after a trim. */
function isContextOverflow(error: unknown): boolean {
  return error instanceof OllamaError && /exceed_context_size|context size|context length/i.test(error.message);
}

/** Lets the cursor's transition play before the click lands on its target. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
