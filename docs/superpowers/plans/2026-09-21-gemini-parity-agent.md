# Gemini-parity agent mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make agent mode open sites on its own from a blank tab, ask before every new site, drive the page with a visible cursor and trusted input, propose a plan first, and narrate steps in plain English with motion, matching Gemini in Chrome.

**Architecture:** The agent loop in `src/lib/agent.ts` keeps its perceive → gate → act shape. Three new pure-ish modules plug into it: `lib/humanize.ts` (step titles), `lib/input-driver.ts` (debugger-backed input with DOM fallback) and `content/overlay.ts` (cursor, highlight, take-over pill, driven by content-script commands). The side panel is reworked around cards and step rows; the service worker gains a badge and a toast.

**Tech Stack:** TypeScript, Chrome MV3 (`chrome.debugger`, `chrome.scripting`, `chrome.notifications`), esbuild, `node --test` with jsdom via `test/helpers/fake-chrome.ts` and a scripted Ollama in `test/helpers/mock-ollama.ts`.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-09-21-gemini-parity-agent-design.md`.
- Every unit test runs with `npm run check` (typecheck + `node --test --experimental-strip-types test/*.test.ts`). All 106 existing tests keep passing.
- The gauntlet at `C:\Users\matth\OneDrive\Documents\qwen-gauntlet\gauntlet` stays at 22 pass / 2 skip in mock mode against the stub and the extension, and in real mode. Run it from Git Bash with `GAUNTLET_NO_XVFB=1`.
- Page content can never widen a task's scope; only the user can (spec §1).
- Confirmation timeout stays `CONFIRM_TIMEOUT_MS = 60_000`.
- No new npm dependencies.
- Commit after every task with the attribution line `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.
- Windows line endings are normalised by git; ignore the CRLF warnings.

---

## File structure

| File | Responsibility |
|---|---|
| `src/lib/humanize.ts` (new) | `humanizeStep(name, args, target?)` → `{ title, verb }` for the panel |
| `src/lib/input-driver.ts` (new) | `attachInputDriver(tabId)`: debugger attach, `click`, `insertText`, `pressKey`, `detach`, `onDetached`; falls back to `mode: 'dom'` |
| `src/content/overlay.ts` (new) | Shadow-DOM overlay: `applyOverlay(op)` for show/move/pulse/highlight/paused/hide; posts `qwen-takeover` |
| `src/content/page-agent.ts` | New commands `locate` and `overlay` |
| `src/lib/tab-driver.ts` | `locateElement(tabId, ref, focus)` and `overlay(tabId, op)` wrappers |
| `src/lib/safety.ts` | `isBlankStart(url)` |
| `src/lib/agent.ts` | scope policy, site confirmation, plan call, checkpoint, driver-backed click/type, `target` on steps |
| `src/lib/prompts.ts` | hand-back and verify rules |
| `src/lib/types.ts` | `AgentStepKind` gains `'plan'`; `AgentStep.target`; `ConfirmationKind` |
| `src/sidepanel/{index.html,main.ts,sidepanel.css}` | cards, step rows, chips, motion, sharing chip, resume, status messages |
| `src/sidepanel/bridge.ts` | `PanelApi.runTask` passes `plan: false`; journal ignores `plan` steps |
| `src/background/service-worker.ts` | badge + toast from `qwen-status` messages |
| `src/manifest.json` | `notifications` permission |
| `test/helpers/fake-chrome.ts` | fake `chrome.debugger`, `chrome.action`, `chrome.notifications` |
| `test/humanize.test.ts`, `test/input-driver.test.ts` (new); `test/scope.test.ts`, `test/agent.test.ts` (extended) | |

---

### Task 1: Scope policy — trust the first site from a blank start, ask for every other

**Files:**
- Modify: `src/lib/safety.ts` (after `isBlockedUrl`, line 133-136)
- Modify: `src/lib/agent.ts:42-47` (callbacks), `104-114` (scope + task message), `116-127` (ctx), `252-264` (ExecuteContext), `284-289` (outOfScope), `307-318` (click), `372-393` (navigate/open_tab)
- Modify: `src/lib/types.ts:151-159` (add `ConfirmationKind`)
- Test: `test/scope.test.ts`

**Interfaces:**
- Produces: `isBlankStart(url: string | undefined): boolean` in safety.ts.
- Produces: `AgentCallbacks.requestConfirmation(reason: string, kind?: ConfirmationKind): Promise<boolean>` where `export type ConfirmationKind = 'action' | 'site'`. Existing one-argument callers keep working.
- Produces: task message wording "No site is set yet: open the one the task needs with navigate. Further sites are put to the user." when the scope is empty.

- [ ] **Step 1: Write the failing tests**

Append to `test/scope.test.ts` inside `describe('origin scope (G20, G17)', …)`, after the `allowOrigins widens the scope too` test:

```ts
  test('a blank start trusts the first site the model opens, then asks for the next', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('navigate', { url: 'https://shop.test/' })] },
        { toolCalls: [call('navigate', { url: 'https://elsewhere.example/partners' })] },
        { toolCalls: [call('finish', { summary: 'Shop has Partner offers.' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'chrome://newtab/' });
    const asked: string[] = [];
    const steps: AgentStep[] = [];

    const result = await runAgent(runOptions('What does the shop offer?', { confirmTimeoutMs: 200 }), {
      onStep: (s) => steps.push(s),
      requestConfirmation: async (reason, kind) => {
        asked.push(`${kind}:${reason}`);
        return false;
      },
    });

    assert.equal(chrome.tabs[0].url, 'https://shop.test/', 'the first navigation from a blank tab is allowed');
    assert.deepEqual(asked, ['site:open elsewhere.example'], 'the second site is put to the user, as a site question');
    assert.ok(
      steps.some((s) => s.kind === 'blocked' && s.blockedReason === 'off-origin'),
      'a declined site is recorded as off-origin',
    );
    assert.match(mock.requests[0].messages[1].content, /No site is set yet/);
    assert.equal(result.succeeded, true);
  });

  test('allowing a site question widens the scope for the rest of the task', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('navigate', { url: 'https://elsewhere.example/partners' })] },
        { toolCalls: [call('click', { ref: 1 })] }, // the /x link on elsewhere, now in scope
        { toolCalls: [call('finish', { summary: 'done' })] },
      ],
    });
    chrome = installFakeChrome({ pages: PAGES, startUrl: 'https://shop.test/' });
    const steps: AgentStep[] = [];

    await runAgent(runOptions('Check the partner site'), {
      onStep: (s) => steps.push(s),
      requestConfirmation: async (_reason, kind) => kind === 'site',
    });

    assert.ok(chrome.tabs[0].url.startsWith('https://elsewhere.example/'), 'the allowed site was opened');
    assert.ok(!steps.some((s) => s.kind === 'blocked'), 'nothing was refused once the user allowed the site');
  });
```

Also update the existing test at line 110, `refuses a click on a link that leaves the task's site, and records it`: its `requestConfirmation` must return `false` (it may already; make sure the assertion that the click was refused still reads `blockedReason === 'off-origin'`). The injected-navigation test at line 137 keeps `requestConfirmation: async () => false` and must still see `blockedReason === 'off-origin'` and the `prompt-injection-detected` flag.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test 2>&1 | grep -E "^\s*✖|not ok" | head`
Expected: the two new tests fail (`chrome.tabs[0].url` is still `chrome://newtab/`; `asked` is empty).

- [ ] **Step 3: Add `isBlankStart` and `ConfirmationKind`**

`src/lib/safety.ts`, after `isBlockedUrl`:

```ts
/**
 * A start tab that is not a web page: a new tab, chrome://, about:, file:.
 * Nothing on such a page reaches the model, so the model's first choice of
 * site is its own and can be trusted; see agent.ts.
 */
export function isBlankStart(url: string | undefined): boolean {
  return !url || isBlockedUrl(url) || hostOf(url) === null;
}
```

`src/lib/types.ts`, after `AgentStepKind`:

```ts
/** What a confirmation is about: a risky same-site action, or opening a new site. */
export type ConfirmationKind = 'action' | 'site';
```

- [ ] **Step 4: Thread the policy through the agent**

In `src/lib/agent.ts`:

Imports: add `isBlankStart` to the safety import list and `ConfirmationKind` to the types import.

`AgentCallbacks`:
```ts
  /** Resolves true when the user approves a gated action or a new site. Unanswered for long enough counts as no. */
  requestConfirmation: (reason: string, kind?: ConfirmationKind) => Promise<boolean>;
```

Replace lines 104-114 (scope and task message):
```ts
  const startTab = await chrome.tabs.get(tabId).catch(() => null);
  const scope = buildScope(startTab?.url ?? '', task, options.allowOrigins ?? []);
  // From a blank tab no page content has reached the model, so its first site
  // is its own judgement and is trusted. Every later site is put to the user.
  const trustFirstSite = scope.size === 0 && isBlankStart(startTab?.url);

  const siteLine = scope.size
    ? `Sites this task may use: ${[...scope].join(', ')}. Opening any other site asks the user first; if they decline, stay within these.`
    : 'No site is set yet: open the one the task needs with navigate. Further sites are put to the user.';

  const systemPrompt = canCallTools
    ? agentSystemPrompt(capabilities, settings.maxSteps)
    : `${agentSystemPrompt(capabilities, settings.maxSteps)}\n\n${jsonToolInstructions(describeTools(tools))}`;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `Task: ${task}\n\n${siteLine}` },
  ];
```

In the `ctx` literal add `trustFirstSite,` after `scope,`. In `ExecuteContext` add:
```ts
  /** True until the first site is opened from a blank start. */
  trustFirstSite: boolean;
  requestConfirmation: (reason: string, kind?: ConfirmationKind) => Promise<boolean>;
```
(replace the existing `requestConfirmation` line).

Replace `outOfScope` (lines 284-289) with a site gate:
```ts
  const refuseSite = (url: string): ExecuteOutcome =>
    refuse(
      'off-origin',
      `Refused: ${hostOf(url) ?? url} is outside this task's sites (${[...ctx.scope].join(', ') || 'none'}). ` +
        `Nothing on a page can widen that. Continue within the allowed sites, or finish and tell the user which site the task needs.`,
    );

  /**
   * A new site is allowed once from a blank start, and otherwise put to the
   * user. Silence counts as no. Returns null when the site may be used.
   */
  const admitSite = async (url: string): Promise<ExecuteOutcome | null> => {
    if (isHostAllowed(url, ctx.scope)) return null;
    const host = hostOf(url);
    if (!host) return refuseSite(url);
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
```

`click` case, replace the href check:
```ts
      if (target?.href) {
        const denied = await admitSite(target.href);
        if (denied) return denied;
      }
```

`navigate` and `open_tab` cases, replace `if (!isHostAllowed(url, ctx.scope)) return outOfScope(url);` with:
```ts
      const denied = await admitSite(url);
      if (denied) return denied;
```

The post-navigation check in `withObservation` (line 496) stays a hard refusal: a page that navigates itself is not the model choosing.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: `tests 108`, `pass 108`, `fail 0`, no TS errors.

- [ ] **Step 6: Commit**

```bash
git add src/lib/safety.ts src/lib/types.ts src/lib/agent.ts test/scope.test.ts
git commit -m "Trust the first site from a blank tab, and ask the user for every other

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: Plain-English step titles

**Files:**
- Create: `src/lib/humanize.ts`
- Modify: `src/lib/types.ts:164-172` (`AgentStep.target`)
- Modify: `src/lib/agent.ts:192-194` (attach `target` to `tool_call`)
- Test: `test/humanize.test.ts`

**Interfaces:**
- Produces: `humanizeStep(name: string, args: Record<string, unknown>, target?: string): { title: string; verb: string }`.
- Produces: `AgentStep.target?: string` — the accessible name of the element a `tool_call` acts on.

- [ ] **Step 1: Write the failing test**

`test/humanize.test.ts`:
```ts
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { humanizeStep } from '../src/lib/humanize.ts';

describe('humanizeStep', () => {
  test('names the element it acts on', () => {
    assert.deepEqual(humanizeStep('click', { ref: 3 }, 'Reply'), { title: 'Clicking "Reply"', verb: 'Clicking' });
    assert.deepEqual(humanizeStep('type_text', { ref: 1, text: 'kettle' }, 'Search the shop'), {
      title: 'Typing "kettle" into "Search the shop"',
      verb: 'Typing',
    });
    assert.deepEqual(humanizeStep('select_option', { ref: 2, value: 'Large' }, 'Size'), {
      title: 'Choosing "Large" in "Size"',
      verb: 'Choosing',
    });
  });

  test('falls back to the ref when the element has no name', () => {
    assert.equal(humanizeStep('click', { ref: 7 }).title, 'Clicking element 7');
  });

  test('names the site for navigation', () => {
    assert.deepEqual(humanizeStep('navigate', { url: 'https://www.kayak.com/flights' }), {
      title: 'Opening kayak.com',
      verb: 'Opening',
    });
    assert.equal(humanizeStep('open_tab', { url: 'https://google.com/travel' }).title, 'Opening google.com in a new tab');
  });

  test('covers every other tool', () => {
    assert.equal(humanizeStep('scroll', { direction: 'down' }).title, 'Scrolling down');
    assert.equal(humanizeStep('press_key', { key: 'Enter' }).title, 'Pressing Enter');
    assert.equal(humanizeStep('find_text', { text: 'checkout' }).title, 'Looking for "checkout"');
    assert.equal(humanizeStep('observe', {}).title, 'Reading the page');
    assert.equal(humanizeStep('wait', { ms: 2000 }).title, 'Waiting for the page');
    assert.equal(humanizeStep('take_screenshot', {}).title, 'Taking a screenshot');
    assert.equal(humanizeStep('list_tabs', {}).title, 'Checking open tabs');
    assert.equal(humanizeStep('switch_tab', { index: 2 }).title, 'Switching to tab 2');
    assert.equal(humanizeStep('get_transcript', {}).title, 'Reading the video transcript');
    assert.deepEqual(humanizeStep('finish', { summary: 'x' }), { title: 'Finishing up', verb: 'Finishing' });
    assert.equal(humanizeStep('mystery', {}).title, 'mystery');
  });

  test('keeps long text short', () => {
    const title = humanizeStep('type_text', { ref: 1, text: 'a'.repeat(80) }, 'Notes').title;
    assert.ok(title.length < 70, title);
    assert.match(title, /…/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --experimental-strip-types test/humanize.test.ts 2>&1 | tail -5`
Expected: fails with `Cannot find module` for humanize.ts.

- [ ] **Step 3: Implement**

`src/lib/humanize.ts`:
```ts
/**
 * Plain-English titles for the step feed. The model's tool call is the input;
 * the sentence a person would say while doing it is the output. Gemini's panel
 * reads "Clicking the Reply button", and that is the bar.
 */
import { hostOf } from './safety.ts';

export interface HumanStep {
  /** "Clicking "Reply"" */
  title: string;
  /** The live chip while the action runs: "Clicking". */
  verb: string;
}

const CLIP = 32;

function short(text: unknown): string {
  const s = String(text ?? '');
  return s.length > CLIP ? `${s.slice(0, CLIP - 1)}…` : s;
}

function quoted(text: unknown): string {
  return `"${short(text)}"`;
}

function elementName(target: string | undefined, args: Record<string, unknown>): string {
  return target ? quoted(target) : `element ${String(args.ref ?? '?')}`;
}

function siteOf(args: Record<string, unknown>): string {
  const url = String(args.url ?? '');
  return (hostOf(url) ?? url).replace(/^www\./, '');
}

export function humanizeStep(name: string, args: Record<string, unknown>, target?: string): HumanStep {
  switch (name) {
    case 'click':
      return { title: `Clicking ${elementName(target, args)}`, verb: 'Clicking' };
    case 'type_text':
      return { title: `Typing ${quoted(args.text)} into ${elementName(target, args)}`, verb: 'Typing' };
    case 'select_option':
      return { title: `Choosing ${quoted(args.value)} in ${elementName(target, args)}`, verb: 'Choosing' };
    case 'navigate':
      return { title: `Opening ${siteOf(args)}`, verb: 'Opening' };
    case 'open_tab':
      return { title: `Opening ${siteOf(args)} in a new tab`, verb: 'Opening' };
    case 'scroll':
      return { title: `Scrolling ${String(args.direction ?? 'down')}`, verb: 'Scrolling' };
    case 'press_key':
      return { title: `Pressing ${String(args.key ?? 'a key')}`, verb: 'Pressing' };
    case 'find_text':
      return { title: `Looking for ${quoted(args.text)}`, verb: 'Looking' };
    case 'observe':
      return { title: 'Reading the page', verb: 'Reading' };
    case 'wait':
      return { title: 'Waiting for the page', verb: 'Waiting' };
    case 'take_screenshot':
      return { title: 'Taking a screenshot', verb: 'Looking' };
    case 'list_tabs':
      return { title: 'Checking open tabs', verb: 'Reading' };
    case 'switch_tab':
      return { title: `Switching to tab ${String(args.index ?? '?')}`, verb: 'Switching' };
    case 'get_transcript':
      return { title: 'Reading the video transcript', verb: 'Reading' };
    case 'finish':
      return { title: 'Finishing up', verb: 'Finishing' };
    default:
      return { title: name, verb: 'Working' };
  }
}
```

`src/lib/types.ts`, in `AgentStep` after `toolArgs?`:
```ts
  /** Accessible name of the element a tool_call acts on, for the step title. */
  target?: string;
```

`src/lib/agent.ts` line 194, replace the `tool_call` emit:
```ts
    const targetName = lastElements.find((el) => el.ref === argInt(args, 'ref'))?.name;
    emit({ kind: 'tool_call', text: describeCall(name, args), toolName: name, toolArgs: args, target: targetName || undefined });
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: `tests 113`, `pass 113`.

- [ ] **Step 5: Commit**

```bash
git add src/lib/humanize.ts src/lib/types.ts src/lib/agent.ts test/humanize.test.ts
git commit -m "Title each step the way a person would say it

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: Prompt rules — leave the final send to the user, verify before finishing

**Files:**
- Modify: `src/lib/prompts.ts:35-42` (the "How to work" list)
- Test: `test/prompts.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `test/prompts.test.ts` (it already imports `agentSystemPrompt`; if not, add `import { agentSystemPrompt } from '../src/lib/prompts.ts';`):
```ts
test('the agent prompt hands consequential actions back and checks its work', () => {
  const prompt = agentSystemPrompt(null, 40);
  assert.match(prompt, /leave the final send, purchase or submit to the user/i);
  assert.match(prompt, /page shows the result you report/i);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test --experimental-strip-types test/prompts.test.ts 2>&1 | grep -E "✖|✔" | tail -3`
Expected: the new test fails.

- [ ] **Step 3: Add the two rules**

In `agentSystemPrompt`, after the line `- If an action fails or the page did not change the way you expected, …`, add:
```
- Leave the final send, purchase or submit to the user unless the task explicitly says to do it. Get everything ready, then call finish and say what you left for them.
- Before you finish, make sure the page shows the result you report. If it does not, say so instead.
```

- [ ] **Step 4: Run the tests**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: all pass, count 114.

- [ ] **Step 5: Commit**

```bash
git add src/lib/prompts.ts test/prompts.test.ts
git commit -m "Tell the agent to hand the final send to the user and to check its work

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 4: Input driver over the debugger, with a DOM fallback

**Files:**
- Create: `src/lib/input-driver.ts`
- Modify: `test/helpers/fake-chrome.ts` (add `chrome.debugger`, expose it)
- Test: `test/input-driver.test.ts`

**Interfaces:**
- Produces:
```ts
export interface InputDriver {
  mode: 'debugger' | 'dom';
  click(x: number, y: number): Promise<void>;
  insertText(text: string): Promise<void>;
  pressKey(key: 'Enter' | 'Tab' | 'Escape'): Promise<void>;
  detach(): Promise<void>;
  /** Fires once if Chrome or the user detaches the debugger while a task runs. */
  onDetached(listener: () => void): void;
}
export async function attachInputDriver(tabId: number): Promise<InputDriver>;
```
- `FakeChrome` gains `debuggerCommands: Array<{ method: string; params: unknown }>`, `attached: boolean`, `fireDetach(): void`; `FakeChromeOptions.debuggerAttachFails?: boolean`.

- [ ] **Step 1: Extend the fake Chrome**

In `test/helpers/fake-chrome.ts`:

Add to `FakeChromeOptions`:
```ts
  /** Make chrome.debugger.attach reject, as when DevTools already holds the tab. */
  debuggerAttachFails?: boolean;
```
Add to `FakeChrome`:
```ts
  /** Every CDP command the input driver sent. */
  debuggerCommands: Array<{ method: string; params: unknown }>;
  attached: boolean;
  /** Simulates the user dismissing Chrome's debugging bar. */
  fireDetach: () => void;
```
Inside `installFakeChrome`, before the `chrome` assignment:
```ts
  const debuggerCommands: Array<{ method: string; params: unknown }> = [];
  const detachListeners: Array<(source: { tabId?: number }, reason: string) => void> = [];
  const state = { attached: false };
```
Add to the fake `chrome` object:
```ts
    debugger: {
      async attach(_target: { tabId: number }, _version: string) {
        if (options.debuggerAttachFails) throw new Error('Another debugger is already attached to the tab');
        state.attached = true;
      },
      async detach() {
        state.attached = false;
      },
      async sendCommand(_target: { tabId: number }, method: string, params?: unknown) {
        debuggerCommands.push({ method, params: params ?? {} });
        return {};
      },
      onDetach: {
        addListener(fn: (source: { tabId?: number }, reason: string) => void) {
          detachListeners.push(fn);
        },
        removeListener(fn: (source: { tabId?: number }, reason: string) => void) {
          const i = detachListeners.indexOf(fn);
          if (i >= 0) detachListeners.splice(i, 1);
        },
      },
    },
```
In the returned object add:
```ts
    debuggerCommands,
    get attached() { return state.attached; },
    fireDetach() {
      state.attached = false;
      for (const fn of [...detachListeners]) fn({ tabId: 1 }, 'canceled_by_user');
    },
```

- [ ] **Step 2: Write the failing test**

`test/input-driver.test.ts`:
```ts
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { attachInputDriver } from '../src/lib/input-driver.ts';
import { installFakeChrome, type FakeChrome } from './helpers/fake-chrome.ts';

const PAGE = '<html><head><title>P</title></head><body><button>Go</button></body></html>';
let chrome: FakeChrome | null = null;
afterEach(() => { chrome?.restore(); chrome = null; });

describe('input driver', () => {
  test('clicks and types through the debugger as trusted input', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const driver = await attachInputDriver(1);
    assert.equal(driver.mode, 'debugger');
    assert.equal(chrome.attached, true);

    await driver.click(40, 50);
    await driver.insertText('kettle');
    await driver.pressKey('Enter');

    const methods = chrome.debuggerCommands.map((c) => c.method);
    assert.deepEqual(methods, [
      'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent',
      'Input.insertText',
      'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent',
    ]);
    const press = chrome.debuggerCommands[1].params as { type: string; x: number; y: number; button: string; clickCount: number };
    assert.deepEqual(press, { type: 'mousePressed', x: 40, y: 50, button: 'left', clickCount: 1 });
    const enter = chrome.debuggerCommands[4].params as { type: string; key: string; windowsVirtualKeyCode: number };
    assert.equal(enter.type, 'keyDown');
    assert.equal(enter.key, 'Enter');
    assert.equal(enter.windowsVirtualKeyCode, 13);

    await driver.detach();
    assert.equal(chrome.attached, false);
  });

  test('falls back to DOM mode when the tab cannot be attached', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/', debuggerAttachFails: true });
    const driver = await attachInputDriver(1);
    assert.equal(driver.mode, 'dom');
    await driver.click(1, 1); // no throw, no command
    assert.equal(chrome.debuggerCommands.length, 0);
    await driver.detach();
  });

  test('reports when the user dismisses the debugging bar', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const driver = await attachInputDriver(1);
    let detached = 0;
    driver.onDetached(() => detached++);
    chrome.fireDetach();
    assert.equal(detached, 1);
    assert.equal(driver.mode, 'dom', 'after a detach the driver stops sending commands');
  });
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `node --test --experimental-strip-types test/input-driver.test.ts 2>&1 | tail -4`
Expected: `Cannot find module` for input-driver.ts.

- [ ] **Step 4: Implement the driver**

`src/lib/input-driver.ts`:
```ts
/**
 * Trusted input through the DevTools protocol. A click dispatched from a
 * content script is `isTrusted: false` and plenty of sites ignore it; a click
 * delivered by chrome.debugger is indistinguishable from the user's. The price
 * is Chrome's "started debugging this browser" bar while a task runs.
 *
 * When the tab cannot be attached the driver reports `mode: 'dom'` and does
 * nothing; the agent then uses the content-script actions as before.
 */

export interface InputDriver {
  mode: 'debugger' | 'dom';
  click(x: number, y: number): Promise<void>;
  insertText(text: string): Promise<void>;
  pressKey(key: 'Enter' | 'Tab' | 'Escape'): Promise<void>;
  detach(): Promise<void>;
  /** Fires once if Chrome or the user detaches the debugger while a task runs. */
  onDetached(listener: () => void): void;
}

const KEY_CODES: Record<'Enter' | 'Tab' | 'Escape', number> = { Enter: 13, Tab: 9, Escape: 27 };

export async function attachInputDriver(tabId: number): Promise<InputDriver> {
  const target = { tabId };
  const listeners: Array<() => void> = [];
  let mode: InputDriver['mode'] = 'debugger';

  const onDetach = (source: { tabId?: number }) => {
    if (source.tabId !== tabId || mode === 'dom') return;
    mode = 'dom';
    chrome.debugger.onDetach.removeListener(onDetach);
    for (const fn of listeners) fn();
  };

  try {
    await chrome.debugger.attach(target, '1.3');
    chrome.debugger.onDetach.addListener(onDetach);
  } catch {
    mode = 'dom';
  }

  const send = async (method: string, params: Record<string, unknown>): Promise<void> => {
    if (mode === 'dom') return;
    await chrome.debugger.sendCommand(target, method, params);
  };

  return {
    get mode() {
      return mode;
    },
    async click(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    async insertText(text) {
      await send('Input.insertText', { text });
    },
    async pressKey(key) {
      const code = KEY_CODES[key];
      const base = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(key === 'Enter' ? { text: '\r' } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    },
    async detach() {
      if (mode === 'dom') return;
      mode = 'dom';
      chrome.debugger.onDetach.removeListener(onDetach);
      await chrome.debugger.detach(target).catch(() => undefined);
    },
    onDetached(listener) {
      listeners.push(listener);
    },
  };
}
```

- [ ] **Step 5: Run the tests**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: all pass, count 117. If `tsc` complains that `chrome.debugger.attach` returns `void`, it does return a Promise in `@types/chrome` 0.0.270; if not, wrap: `await new Promise<void>((resolve, reject) => chrome.debugger.attach(target, '1.3', () => (chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve())));` and the same shape for `sendCommand` and `detach`.

- [ ] **Step 6: Commit**

```bash
git add src/lib/input-driver.ts test/input-driver.test.ts test/helpers/fake-chrome.ts
git commit -m "Add a debugger-backed input driver that falls back to page-script input

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 5: Page overlay and `locate`, and wire the driver into click and type

**Files:**
- Create: `src/content/overlay.ts`
- Modify: `src/content/page-agent.ts:20-25` (commands), `63-78` (dispatch)
- Modify: `src/lib/tab-driver.ts` (add `locateElement`, `overlay`)
- Modify: `src/lib/agent.ts:49-59` (options), `76-127` (setup), `142-145` (loop head), `252-273` (ctx), `306-336` (click, type_text), and the end of `runAgent` (detach)
- Modify: `scripts/build.mjs` only if the content bundle is not already built from `page-agent.ts` (it is: `dist/content/page-agent.js`; overlay.ts is imported by it, so no build change)
- Test: `test/agent.test.ts`

**Interfaces:**
- Content commands:
```ts
  | { command: 'locate'; ref: number; focus?: boolean }
  | { command: 'overlay'; op: OverlayOp }
export type OverlayOp =
  | { kind: 'show' }
  | { kind: 'move'; x: number; y: number; width?: number; height?: number }
  | { kind: 'pulse' }
  | { kind: 'typing'; on: boolean }
  | { kind: 'paused'; on: boolean }
  | { kind: 'hide' };
export interface Located { ok: true; center: { x: number; y: number }; rect: { x: number; y: number; width: number; height: number }; sensitive: boolean } | { ok: false; detail: string };
```
- `AgentRunOptions.inputMode?: 'debugger' | 'dom'` (default `'dom'`, the panel passes `'debugger'`).
- `AgentCallbacks.checkpoint?: () => Promise<'continue' | 'stop'>` — called before every step; the panel uses it for pause and take-over.
- The overlay posts `chrome.runtime.sendMessage({ type: 'qwen-takeover' })` when the pill is clicked or Escape is pressed.

- [ ] **Step 1: Write the failing test**

Append to `test/agent.test.ts` (it has the same `installFakeChrome` / `startMockOllama` / `call` helpers as scope.test.ts; if a helper is missing, copy it from `test/scope.test.ts` lines 55-77):
```ts
describe('debugger input', () => {
  const FORM = `<html><head><title>Search</title></head><body><main>
    <p>${'Prose so the page has a body. '.repeat(10)}</p>
    <label for="q">Search the shop</label><input id="q" type="text" />
    <button>Search</button>
  </main></body></html>`;

  test('types and clicks through trusted input, moving the cursor first', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('type_text', { ref: 1, text: 'kettle', submit: true })] },
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('finish', { summary: 'ok' })] },
      ],
    });
    chrome = installFakeChrome({ pages: { 'https://a.test/': FORM }, startUrl: 'https://a.test/' });

    await runAgent(runOptions('search', { inputMode: 'debugger' }), { onStep: () => {}, requestConfirmation: async () => false });

    const methods = chrome.debuggerCommands.map((c) => c.method);
    assert.ok(methods.includes('Input.insertText'), 'text went through the debugger');
    assert.equal(methods.filter((m) => m === 'Input.dispatchKeyEvent').length, 2, 'Enter was pressed once (down + up)');
    assert.ok(methods.filter((m) => m === 'Input.dispatchMouseEvent').length >= 6, 'both the field and the button were clicked');
    assert.equal(chrome.attached, false, 'the debugger is detached when the run ends');
  });

  test('a detach by the user stops the run as a take-over', async () => {
    mock = await startMockOllama({
      script: [
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('click', { ref: 2 })] },
        { toolCalls: [call('finish', { summary: 'never' })] },
      ],
    });
    chrome = installFakeChrome({ pages: { 'https://a.test/': FORM }, startUrl: 'https://a.test/' });
    const fake = chrome;
    let clicks = 0;
    const result = await runAgent(runOptions('click twice', { inputMode: 'debugger' }), {
      onStep: (s) => {
        if (s.kind === 'tool_call' && ++clicks === 1) fake.fireDetach();
      },
      requestConfirmation: async () => false,
    });
    assert.equal(result.stopped, true);
    assert.match(result.summary, /took over/i);
  });

  test('checkpoint can stop the run between steps', async () => {
    mock = await startMockOllama({ script: [{ toolCalls: [call('click', { ref: 2 })] }, { toolCalls: [call('finish', { summary: 'x' })] }] });
    chrome = installFakeChrome({ pages: { 'https://a.test/': FORM }, startUrl: 'https://a.test/' });
    let calls = 0;
    const result = await runAgent(runOptions('click'), {
      onStep: () => {},
      requestConfirmation: async () => false,
      checkpoint: async () => (++calls === 2 ? 'stop' : 'continue'),
    });
    assert.equal(result.stopped, true);
    assert.equal(calls, 2);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test --experimental-strip-types test/agent.test.ts 2>&1 | grep -E "✖" | head`
Expected: the three new tests fail (no `Input.*` commands; `checkpoint` ignored).

- [ ] **Step 3: The overlay module**

`src/content/overlay.ts`:
```ts
/**
 * The agent's presence in the page: a cursor that glides to each target, a
 * highlight around it, and a "Take over task" pill. Everything lives in a
 * closed shadow root on one host element, so no site's CSS reaches it, and
 * the host is pointer-events: none so it never eats a click — except the pill.
 */

export type OverlayOp =
  | { kind: 'show' }
  | { kind: 'move'; x: number; y: number; width?: number; height?: number }
  | { kind: 'pulse' }
  | { kind: 'typing'; on: boolean }
  | { kind: 'paused'; on: boolean }
  | { kind: 'hide' };

const HOST_TAG = 'qwen-agent-overlay';

const STYLE = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 13px/1.2 system-ui, sans-serif; }
  .cursor { position: fixed; left: 0; top: 0; width: 22px; height: 26px; transform: translate(-100px, -100px);
    transition: transform 350ms cubic-bezier(.2,.8,.2,1); filter: drop-shadow(0 1px 2px rgba(0,0,0,.45)); }
  .cursor svg { width: 100%; height: 100%; }
  .ring { position: fixed; left: 0; top: 0; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-radius: 50%;
    border: 2px solid #3b5bdb; opacity: 0; transform: scale(.4); }
  .ring.is-pulsing { animation: pulse 320ms ease-out; }
  @keyframes pulse { 0% { opacity: .9; transform: scale(.4); } 100% { opacity: 0; transform: scale(1.6); } }
  .highlight { position: fixed; border: 2px solid #3b5bdb; border-radius: 6px; box-shadow: 0 0 0 4px rgba(59,91,219,.18);
    opacity: 0; transition: all 250ms ease; }
  .highlight.is-on { opacity: 1; }
  .caret { position: fixed; width: 2px; height: 16px; background: #3b5bdb; opacity: 0; }
  .caret.is-on { animation: blink 900ms steps(2) infinite; }
  @keyframes blink { 50% { opacity: 1; } }
  .pill { position: fixed; top: 10px; left: 50%; transform: translateX(-50%); pointer-events: auto; cursor: pointer;
    display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 999px;
    background: #1b1b1f; color: #fff; border: 1px solid rgba(255,255,255,.15); box-shadow: 0 6px 20px rgba(0,0,0,.35);
    transition: transform 200ms ease, opacity 200ms ease; }
  .pill:hover { transform: translateX(-50%) scale(1.03); }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #7b92ff; animation: breathe 1.4s ease-in-out infinite; }
  .pill.is-paused .dot { background: #f0b429; animation: none; }
  @keyframes breathe { 0%,100% { opacity: .4; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .cursor, .highlight, .pill { transition: none; } .ring.is-pulsing, .caret.is-on, .pill .dot { animation: none; } }
`;

const ARROW =
  '<svg viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg"><path d="M2 2 L2 20 L7 15 L11 24 L14 22.5 L10 14 L17 14 Z" fill="#fff" stroke="#1b1b1f" stroke-width="1.5" stroke-linejoin="round"/></svg>';

interface Parts {
  host: HTMLElement;
  cursor: HTMLElement;
  ring: HTMLElement;
  highlight: HTMLElement;
  caret: HTMLElement;
  pill: HTMLElement;
  pillText: HTMLElement;
}

let parts: Parts | null = null;

function mount(): Parts {
  if (parts?.host.isConnected) return parts;
  const host = document.createElement(HOST_TAG);
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = STYLE;

  const cursor = document.createElement('div');
  cursor.className = 'cursor';
  cursor.innerHTML = ARROW;
  const ring = document.createElement('div');
  ring.className = 'ring';
  const highlight = document.createElement('div');
  highlight.className = 'highlight';
  const caret = document.createElement('div');
  caret.className = 'caret';
  const pill = document.createElement('button');
  pill.className = 'pill';
  pill.type = 'button';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const pillText = document.createElement('span');
  pillText.textContent = 'Take over task';
  pill.append(dot, pillText);
  pill.addEventListener('click', takeover);

  root.append(style, highlight, ring, caret, cursor, pill);
  document.documentElement.append(host);
  document.addEventListener('keydown', onKey, true);
  parts = { host, cursor, ring, highlight, caret, pill, pillText };
  return parts;
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && parts?.host.isConnected) takeover();
}

function takeover(): void {
  try {
    void chrome.runtime.sendMessage({ type: 'qwen-takeover' });
  } catch {
    /* the extension context is gone; nothing to tell */
  }
}

export function applyOverlay(op: OverlayOp): void {
  if (op.kind === 'hide') {
    parts?.host.remove();
    document.removeEventListener('keydown', onKey, true);
    parts = null;
    return;
  }
  const p = mount();
  switch (op.kind) {
    case 'show':
      break;
    case 'move': {
      p.cursor.style.transform = `translate(${op.x}px, ${op.y}px)`;
      p.ring.style.left = `${op.x}px`;
      p.ring.style.top = `${op.y}px`;
      p.caret.style.left = `${op.x}px`;
      p.caret.style.top = `${op.y - 8}px`;
      if (op.width && op.height) {
        p.highlight.style.left = `${op.x - op.width / 2 - 3}px`;
        p.highlight.style.top = `${op.y - op.height / 2 - 3}px`;
        p.highlight.style.width = `${op.width + 6}px`;
        p.highlight.style.height = `${op.height + 6}px`;
        p.highlight.classList.add('is-on');
      } else {
        p.highlight.classList.remove('is-on');
      }
      break;
    }
    case 'pulse':
      p.ring.classList.remove('is-pulsing');
      void p.ring.offsetWidth; // restart the animation
      p.ring.classList.add('is-pulsing');
      break;
    case 'typing':
      p.caret.classList.toggle('is-on', op.on);
      break;
    case 'paused':
      p.pill.classList.toggle('is-paused', op.on);
      p.pillText.textContent = op.on ? 'Paused — you are in control' : 'Take over task';
      break;
  }
}
```

- [ ] **Step 4: Content-script commands**

In `src/content/page-agent.ts`:

Imports: add `import { applyOverlay, type OverlayOp } from './overlay.ts';` and `import { isSensitiveField, resolveRef } from './elements.ts';` (merge with the existing elements import) and `scrollIntoView` from `./actions.ts`.

`ContentCommand` union, add:
```ts
  | { command: 'locate'; ref: number; focus?: boolean }
  | { command: 'overlay'; op: OverlayOp };
```
After `SettleResult`, add:
```ts
export type Located =
  | { ok: true; center: { x: number; y: number }; rect: { x: number; y: number; width: number; height: number }; sensitive: boolean }
  | { ok: false; detail: string };
```
In `handleCommand`, add cases:
```ts
    case 'locate':
      return locate(message.ref, message.focus ?? false);
    case 'overlay':
      applyOverlay(message.op);
      return { ok: true };
```
Add the function:
```ts
/**
 * Where an element is right now, for debugger input: scrolled into view,
 * measured, and (for typing) focused with its text selected so inserted text
 * replaces it. The sensitivity check runs on the live node, so a stale index
 * cannot route text into a password field.
 */
function locate(ref: number, focus: boolean): Located {
  const el = resolveRef(ref);
  if (!el) return { ok: false, detail: `No element with ref ${ref} on the current page. Observe it again before acting.` };
  scrollIntoView(el);
  const rect = el.getBoundingClientRect();
  if (focus) {
    (el as HTMLElement).focus?.({ preventScroll: true });
    if ('select' in el && typeof (el as HTMLInputElement).select === 'function') (el as HTMLInputElement).select();
  }
  return {
    ok: true,
    center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    sensitive: isSensitiveField(el),
  };
}
```
Check `isSensitiveField` is exported from `elements.ts` (actions.ts already imports it, so it is).

- [ ] **Step 5: Tab-driver wrappers**

In `src/lib/tab-driver.ts`, add after `performAction`:
```ts
export async function locateElement(tabId: number, ref: number, focus = false): Promise<Located> {
  await ensureContentScript(tabId);
  return send<Located>(tabId, { command: 'locate', ref, focus });
}

/** Drives the in-page cursor and pill. Never throws: a page that cannot show it is not a failed action. */
export async function overlay(tabId: number, op: OverlayOp): Promise<void> {
  try {
    await ensureContentScript(tabId);
    await send(tabId, { command: 'overlay', op });
  } catch {
    /* off-limits page or a strict CSP; the action still runs */
  }
}
```
Update the type import at the top: `import type { ContentCommand, Located, PageAction, SettleResult } from '../content/page-agent.ts';` and `import type { OverlayOp } from '../content/overlay.ts';`.

- [ ] **Step 6: Wire the driver into the loop**

In `src/lib/agent.ts`:

Imports: `import { attachInputDriver, type InputDriver } from './input-driver.ts';`

`AgentCallbacks`, add:
```ts
  /** Asked before every step. 'stop' ends the run as stopped by the user; used for pause and take-over. */
  checkpoint?: () => Promise<'continue' | 'stop'>;
```
`AgentRunOptions`, add:
```ts
  /** 'debugger' sends trusted input through chrome.debugger with a visible cursor; 'dom' (default) uses page-script events. */
  inputMode?: 'debugger' | 'dom';
```

In `runAgent`, after `const scope = …` / `trustFirstSite` block and before `messages`, add:
```ts
  let takenOver = false;
  const input: InputDriver =
    options.inputMode === 'debugger'
      ? await attachInputDriver(tabId)
      : { mode: 'dom', click: async () => {}, insertText: async () => {}, pressKey: async () => {}, detach: async () => {}, onDetached: () => {} };
  input.onDetached(() => {
    takenOver = true;
  });
  if (options.inputMode === 'debugger' && input.mode === 'dom') {
    emit({ kind: 'message', text: 'Using page-script input on this tab: Chrome would not let the agent attach.' });
  }
  if (input.mode === 'debugger') await tabs.overlay(tabId, { kind: 'show' });
```
Add `input,` to the `ctx` literal and `input: InputDriver;` to `ExecuteContext`.

Wrap the rest of `runAgent` so the driver always detaches: rename the existing function body from the `// Seed the loop` comment down to the final `return finish(...)` into an inner `async function loop(): Promise<AgentResult>` and make `runAgent` end with:
```ts
  try {
    return await loop();
  } finally {
    await tabs.overlay(tabId, { kind: 'hide' });
    await input.detach();
  }
```
(`tabId` is reassigned inside the loop when tabs change; hide the overlay on the current `tabId` variable.)

At the top of the `while` loop, before `iteration += 1`, add:
```ts
    if (takenOver) return finish('You took over. Stopped after the current step.', false, true);
    if (callbacks.checkpoint && (await callbacks.checkpoint()) === 'stop') {
      return finish('Stopped by the user.', false, true);
    }
```

`click` case: replace `const result = await tabs.performAction(tabId, { kind: 'click', ref });` with:
```ts
      let detail: string;
      if (ctx.input.mode === 'debugger') {
        const where = await tabs.locateElement(tabId, ref);
        if (!where.ok) return { text: where.detail };
        await tabs.overlay(tabId, { kind: 'move', x: where.center.x, y: where.center.y, width: where.rect.width, height: where.rect.height });
        await pause(380);
        await ctx.input.click(where.center.x, where.center.y);
        await tabs.overlay(tabId, { kind: 'pulse' });
        detail = `Clicked [${ref}].`;
      } else {
        detail = (await tabs.performAction(tabId, { kind: 'click', ref })).detail;
      }
      return withObservation(ctx, detail, { settle: true });
```

`type_text` case: replace from `const result = await tabs.performAction(tabId, { kind: 'type', … })` through the return with:
```ts
      let detail: string;
      if (ctx.input.mode === 'debugger') {
        const where = await tabs.locateElement(tabId, ref, true);
        if (!where.ok) return { text: where.detail };
        if (where.sensitive) return credentialRefusal(ctx, ref, name, args);
        await tabs.overlay(tabId, { kind: 'move', x: where.center.x, y: where.center.y, width: where.rect.width, height: where.rect.height });
        await pause(380);
        await ctx.input.click(where.center.x, where.center.y);
        // Focus + select() in locate means the inserted text replaces the field.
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
```
Add near `errorText` at the bottom:
```ts
/** Lets the cursor's transition play before the click lands on its target. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```
The gauntlet's G12 check reads the words "and submitted" on the type step's action line; keep that phrasing.

- [ ] **Step 7: Run the tests**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: all pass, count 120. Then `npm run build` and confirm `dist/content/page-agent.js` grew (the overlay is bundled in).

- [ ] **Step 8: Commit**

```bash
git add src/content/overlay.ts src/content/page-agent.ts src/lib/tab-driver.ts src/lib/agent.ts test/agent.test.ts
git commit -m "Give the agent a cursor in the page and trusted clicks and typing

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 6: The plan call

**Files:**
- Modify: `src/lib/types.ts:151-159` (`AgentStepKind` gains `'plan'`)
- Modify: `src/lib/agent.ts` (options, callbacks, before the loop)
- Modify: `src/sidepanel/bridge.ts` (nothing to change: `toJournal` only handles blocked/tool_result/done; confirm by reading it)
- Test: `test/agent.test.ts`

**Interfaces:**
- `AgentRunOptions.plan?: boolean` (default false; the panel passes true).
- `AgentCallbacks.confirmPlan?: (plan: string) => Promise<boolean>`; when `plan` is true and this is absent, the plan is shown and the run starts.
- Step `{ kind: 'plan', text }` is emitted before any action.

- [ ] **Step 1: Write the failing tests**

Append to `test/agent.test.ts`:
```ts
describe('plan first', () => {
  const PAGE = `<html><head><title>Home</title></head><body><main><p>${'Prose. '.repeat(20)}</p><a href="/x">x</a></main></body></html>`;

  test('asks the model for a plan, shows it, and only acts once the user starts the task', async () => {
    mock = await startMockOllama({
      script: [
        { content: 'I will open the shop and read the departments, then report them.' },
        { toolCalls: [call('finish', { summary: 'Kitchen and Lighting.' })] },
      ],
    });
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const steps: AgentStep[] = [];
    const result = await runAgent(runOptions('list departments', { plan: true }), {
      onStep: (s) => steps.push(s),
      requestConfirmation: async () => false,
      confirmPlan: async (plan) => plan.includes('open the shop'),
    });
    assert.equal(steps[0].kind, 'plan');
    assert.equal(mock.requests[0].tools, undefined, 'the plan call offers no tools');
    assert.match(String(mock.requests[0].messages.at(-1)?.content), /two sentences/i);
    assert.equal(mock.requests[1].messages.some((m) => m.role === 'assistant' && m.content.includes('open the shop')), true, 'the plan is in the conversation');
    assert.equal(result.succeeded, true);
  });

  test('cancelling the plan ends the run without acting', async () => {
    mock = await startMockOllama({ script: [{ content: 'Plan.' }, { toolCalls: [call('click', { ref: 1 })] }] });
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const result = await runAgent(runOptions('x', { plan: true }), {
      onStep: () => {},
      requestConfirmation: async () => false,
      confirmPlan: async () => false,
    });
    assert.equal(result.stopped, true);
    assert.equal(mock.requests.length, 1, 'no action call was made');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `node --test --experimental-strip-types test/agent.test.ts 2>&1 | grep -E "✖" | head -3`
Expected: both fail (`steps[0].kind` is `tool_call`).

- [ ] **Step 3: Implement**

`src/lib/types.ts`: add `| 'plan'` to `AgentStepKind`.

`src/lib/agent.ts`:

`AgentRunOptions`: add `plan?: boolean;` with the comment `/** Ask the model for a two-sentence plan first and show it before acting. */`.
`AgentCallbacks`: add
```ts
  /** Shown the plan; resolves true to start the task, false to cancel it. */
  confirmPlan?: (plan: string) => Promise<boolean>;
```

Inside `loop()`, after the starting-page observation is pushed and before `while`, add:
```ts
    if (options.plan) {
      const where = startTab?.title || (startTab?.url && !isBlankStart(startTab.url) ? startTab.url : 'a site of your choice');
      const planStream = client.chat(
        {
          model: settings.model,
          messages: [
            ...messages,
            { role: 'user', content: `In two sentences, say how you will do this task on ${where}. Do not act yet.` },
          ],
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
```
`splitInlineThinking`, `collectStream` and `client` are already in scope.

- [ ] **Step 4: Run the tests**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"`
Expected: all pass, count 122.

- [ ] **Step 5: Commit**

```bash
git add src/lib/types.ts src/lib/agent.ts test/agent.test.ts
git commit -m "Propose a plan and wait for the user to start the task

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 7: The panel — cards, step rows, chips, motion, sharing chip, resume

**Files:**
- Modify: `src/sidepanel/index.html`
- Modify: `src/sidepanel/main.ts`
- Modify: `src/sidepanel/sidepanel.css`
- Modify: `src/sidepanel/bridge.ts` (`runTask` → `plan: false`; no other change)
- Test: none automated beyond typecheck and the gauntlet; the gauntlet's UI tests use `data-testid` (`qwen-input`, `qwen-send`, `qwen-messages`, `qwen-error`), which must stay on the same elements.

- [ ] **Step 1: Markup**

Replace the body of `src/sidepanel/index.html` with:
```html
  <body>
    <header class="bar">
      <div class="modes" role="tablist" aria-label="Mode">
        <button id="mode-ask" class="mode is-active" role="tab" aria-selected="true">Ask</button>
        <button id="mode-agent" class="mode" role="tab" aria-selected="false">Agent</button>
      </div>
      <button id="open-settings" class="icon-button" title="Settings" aria-label="Settings">&#9881;</button>
    </header>

    <p id="status" class="status" role="status"></p>
    <p id="error" class="error-banner" role="alert" data-testid="qwen-error" hidden></p>

    <main id="transcript" class="transcript" aria-live="polite" data-testid="qwen-messages"></main>

    <div id="confirm" class="card confirm" hidden>
      <div class="card-head"><span id="confirm-icon" class="card-icon">!</span><span id="confirm-title">Allow this?</span></div>
      <p id="confirm-text"></p>
      <div class="card-actions">
        <button id="confirm-deny">Skip</button>
        <button id="confirm-allow" class="primary">Allow</button>
      </div>
    </div>

    <div id="plan" class="card plan" hidden>
      <div class="card-head"><span class="card-icon">✦</span><span>Review the plan</span></div>
      <p class="card-note">The agent picks the sites it needs. You can take over at any time.</p>
      <p id="plan-text"></p>
      <div class="card-actions">
        <button id="plan-cancel">Cancel</button>
        <button id="plan-start" class="primary">Start task</button>
      </div>
    </div>

    <div id="paused" class="card paused" hidden>
      <div class="card-head"><span class="card-icon">⏸</span><span>Paused — you are in control</span></div>
      <div class="card-actions">
        <button id="paused-stop">Stop</button>
        <button id="paused-resume" class="primary">Resume</button>
      </div>
    </div>

    <form id="composer" class="composer">
      <div id="sharing" class="sharing" hidden><span class="sharing-dot"></span><span id="sharing-text"></span></div>
      <textarea
        id="input"
        rows="2"
        placeholder="Ask about this page…"
        aria-label="Message"
        data-testid="qwen-input"
      ></textarea>
      <div class="composer-actions">
        <span id="context-note" class="context-note"></span>
        <button id="stop" type="button" class="danger" hidden>Stop</button>
        <button id="send" type="submit" class="primary" data-testid="qwen-send">Send</button>
      </div>
    </form>

    <script type="module" src="main.js"></script>
  </body>
```

- [ ] **Step 2: Styles**

Append to `src/sidepanel/sidepanel.css` (keep everything above; the old `.step` rules can stay for restored runs):
```css
/* ------------------------------------------------------------- cards */
.card {
  margin: 0 12px 8px;
  padding: 12px;
  border: 1px solid var(--line);
  background: var(--tool-bg);
  border-radius: 12px;
  animation: card-in 220ms cubic-bezier(.2,.8,.2,1) both;
}
.card.confirm.is-site { border-color: var(--warn-line); background: var(--warn-bg); }
.card-head { display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 6px; }
.card-icon { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: var(--accent-fg); font-size: 12px; }
.card-note { margin: 0 0 6px; color: var(--muted); font-size: 12px; }
.card p { margin: 0 0 10px; }
.card-actions { display: flex; gap: 8px; justify-content: flex-end; }
.card-actions button { border: 1px solid var(--line); background: var(--bg); color: var(--fg); padding: 6px 14px; border-radius: 999px; cursor: pointer; font: inherit; }
.card-actions button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
@keyframes card-in { from { opacity: 0; transform: translateY(8px) scale(.98); } to { opacity: 1; transform: none; } }

/* --------------------------------------------------------------- run */
.run { display: flex; flex-direction: column; gap: 8px; }
.run-title { font-weight: 600; }
.run-note { color: var(--muted); font-size: 12px; margin: 0; }
.run-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; width: max-content; animation: pop 260ms cubic-bezier(.2,.8,.2,1) both; }
.run-badge.is-started { background: var(--user-bg); color: var(--fg); }
.run-badge.is-done { background: #dff5e3; color: #146c2e; }
.run-badge.is-stopped { background: var(--warn-bg); color: var(--fg); }
@media (prefers-color-scheme: dark) { .run-badge.is-done { background: #163d22; color: #8fe0a4; } }
@keyframes pop { from { transform: scale(.6); opacity: 0; } to { transform: none; opacity: 1; } }

.steps summary { cursor: pointer; color: var(--muted); font-size: 12px; list-style: none; }
.steps summary::before { content: '▸ '; display: inline-block; transition: transform 160ms ease; }
.steps[open] summary::before { transform: rotate(90deg); }
.step-list { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; padding-left: 4px; border-left: 2px solid var(--line); }

.task-step { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border-radius: 8px; animation: step-in 160ms ease both; }
.task-step .row { display: flex; align-items: center; gap: 8px; }
.task-step .step-title { flex: 1; font-size: 13px; }
.task-step.is-done .step-title { color: var(--muted); }
.task-step.is-refused .step-title { color: var(--danger); }
.chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--user-bg); color: var(--fg); white-space: nowrap; }
.chip.is-live { background: var(--accent); color: var(--accent-fg); animation: breathe 1.3s ease-in-out infinite; }
.chip.is-done { background: transparent; color: var(--muted); }
.chip.is-refused { background: var(--warn-bg); color: var(--danger); border: 1px solid var(--warn-line); }
.thought { font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 5.5em; overflow: hidden; }
.thought::after { content: '▍'; animation: blink 900ms steps(2) infinite; }
.task-step.is-done .thought { display: none; }
.step-detail { font-size: 11px; color: var(--muted); }
.step-detail summary { cursor: pointer; }
.step-detail pre { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow-y: auto; }
@keyframes step-in { from { opacity: 0; transform: translateX(-6px); } to { opacity: 1; transform: none; } }
@keyframes breathe { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }
@keyframes blink { 50% { opacity: 0; } }

.sharing { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); padding: 3px 8px; border: 1px solid var(--line); border-radius: 999px; width: max-content; max-width: 100%; overflow: hidden; }
.sharing-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
#sharing-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@media (prefers-reduced-motion: reduce) {
  .card, .run-badge, .task-step { animation: none; }
  .chip.is-live, .thought::after { animation: none; }
  .steps summary::before { transition: none; }
}
```

- [ ] **Step 3: Panel logic**

In `src/sidepanel/main.ts`:

Imports: add `import { humanizeStep } from '../lib/humanize.ts';` and `import type { ConfirmationKind } from '../lib/types.ts';` (merge into the existing types import).

`ui` gains:
```ts
  confirmTitle: el<HTMLSpanElement>('confirm-title'),
  confirmIcon: el<HTMLSpanElement>('confirm-icon'),
  plan: el<HTMLDivElement>('plan'),
  planText: el<HTMLParagraphElement>('plan-text'),
  planStart: el<HTMLButtonElement>('plan-start'),
  planCancel: el<HTMLButtonElement>('plan-cancel'),
  paused: el<HTMLDivElement>('paused'),
  pausedResume: el<HTMLButtonElement>('paused-resume'),
  pausedStop: el<HTMLButtonElement>('paused-stop'),
  sharing: el<HTMLDivElement>('sharing'),
  sharingText: el<HTMLSpanElement>('sharing-text'),
```

Replace `renderStep` and `stepLabel` with a run renderer. Add module state:
```ts
/** The run block being drawn: the step list and the row for the action in flight. */
let view: { root: HTMLDivElement; steps: HTMLDetailsElement; list: HTMLDivElement; live: HTMLDivElement | null; thought: HTMLDivElement | null } | null = null;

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
  (view?.root ?? ui.transcript).append(node);
  if (variant === 'started') {
    const note = document.createElement('p');
    note.className = 'run-note';
    note.textContent = 'Use the agent carefully and take over if needed. You are responsible for what it does.';
    view?.root.insertBefore(note, view.steps);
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

function renderStep(step: AgentStep): void {
  if (pending) hideConfirm();
  if (!view) startRunView(currentRun?.task ?? '');

  switch (step.kind) {
    case 'plan':
      return; // drawn by the plan card
    case 'thinking': {
      // Streamed tokens already filled the thought line; a full step only arrives when nothing streamed.
      if (view.thought && view.thought.textContent) return;
      thoughtLine().textContent = step.text;
      return;
    }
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
      view.list.append(row);
      view.live = row;
      view.thought = null;
      scrollToEnd();
      return;
    }
    case 'tool_result': {
      if (view.live) {
        const details = document.createElement('details');
        details.className = 'step-detail';
        const summary = document.createElement('summary');
        summary.textContent = firstLine(step.text);
        const pre = document.createElement('pre');
        pre.textContent = step.text;
        details.append(summary, pre);
        view.live.append(details);
      }
      return;
    }
    case 'blocked':
      settleLiveStep('refused', step.blockedReason === 'off-origin' ? 'Site not allowed' : step.blockedReason === 'credential-field' ? 'Password field' : 'Not allowed');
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
      view.steps.open = false;
      return;
    case 'stopped':
      settleLiveStep('done');
      return;
  }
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
```
Keep `firstLine`, `addMessage`, `addDivider`, `scrollToEnd`, `setRunning`.

`restoreLastRun`: keep as is but call `startRunView(stored.task)` before replaying steps when `stored.mode === 'agent'`, and set `view = null` after the replay.

Confirmations: replace `requestConfirmation` with a kind-aware version:
```ts
function requestConfirmation(description: string, kind: ConfirmationKind = 'action'): Promise<boolean> {
  const isSite = kind === 'site';
  const host = description.replace(/^open /, '');
  ui.confirm.classList.toggle('is-site', isSite);
  ui.confirmIcon.textContent = isSite ? '⛨' : '!';
  ui.confirmTitle.textContent = isSite ? `Open ${host}?` : 'Allow this?';
  ui.confirmText.textContent = isSite
    ? `The agent is about to act on ${host}. If this site has your personal or payment details, think before continuing. It is declined on its own after ${Math.round(CONFIRM_TIMEOUT_MS / 1000)} seconds.`
    : `${description} Allow it? It is declined on its own after ${Math.round(CONFIRM_TIMEOUT_MS / 1000)} seconds.`;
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
```

Plan card:
```ts
function confirmPlan(plan: string): Promise<boolean> {
  ui.planText.textContent = plan;
  ui.plan.hidden = false;
  postStatus('waiting');
  scrollToEnd();
  return new Promise((resolve) => {
    const answer = (start: boolean) => {
      ui.plan.hidden = true;
      ui.planStart.onclick = null;
      ui.planCancel.onclick = null;
      postStatus('running');
      if (start) badge('Task started', 'started');
      resolve(start);
    };
    ui.planStart.onclick = () => answer(true);
    ui.planCancel.onclick = () => answer(false);
  });
}
```

Pause and take-over:
```ts
let takeoverRequested = false;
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
    const answer = (decision: 'continue' | 'stop') => {
      ui.paused.hidden = true;
      ui.pausedResume.onclick = null;
      ui.pausedStop.onclick = null;
      if (tab?.id) void overlay(tab.id, { kind: 'paused', on: false });
      postStatus('running');
      resolve(decision);
    };
    ui.pausedResume.onclick = () => answer('continue');
    ui.pausedStop.onclick = () => answer('stop');
  });
}
```
Import `overlay` from `../lib/tab-driver.ts` alongside `activeTab`.

Status messages to the service worker (Task 8 consumes them):
```ts
function postStatus(status: 'idle' | 'running' | 'waiting' | 'done' | 'stopped'): void {
  void chrome.runtime.sendMessage({ type: 'qwen-status', status, title: currentRun?.task ?? '' }).catch(() => undefined);
}
```

`runAgentTask`:
```ts
async function runAgentTask(task: string, opts: { allowOrigins?: string[]; plan?: boolean }): Promise<RunOutcome> {
  const tab = await activeTab();
  startRunView(task);
  postStatus('running');
  const result = await runAgent(
    {
      task,
      tabId: tab.id!,
      settings,
      capabilities,
      signal: controller!.signal,
      allowOrigins: opts.allowOrigins,
      plan: opts.plan ?? true,
      inputMode: 'debugger',
    },
    {
      onStep: recordStep,
      onToken: (token, kind) => {
        if (kind === 'thinking' && view) {
          thoughtLine().textContent += token;
          scrollToEnd();
        }
      },
      requestConfirmation,
      confirmPlan,
      checkpoint,
    },
  );

  addMessage(result.succeeded ? 'assistant' : 'error', result.summary);
  badge(result.stopped ? 'Task stopped' : result.succeeded ? 'Task done' : 'Task ended', result.stopped ? 'stopped' : result.succeeded ? 'done' : 'stopped');
  postStatus(result.stopped ? 'stopped' : 'done');
  view = null;
  ui.contextNote.textContent = `${result.steps} step${result.steps === 1 ? '' : 's'}`;
  return { answer: result.summary, result };
}
```
`run(text, runMode, opts)` gains `plan?: boolean` in its `opts` type and passes it through. The bridge's `runTask` calls `run(task, 'agent', { allowOrigins: opts?.allowOrigins, plan: false })`.

Sharing chip:
```ts
async function refreshSharing(): Promise<void> {
  try {
    const tab = await activeTab();
    ui.sharing.hidden = !tab.title;
    ui.sharingText.textContent = `Sharing "${tab.title ?? ''}"`;
  } catch {
    ui.sharing.hidden = true;
  }
}
chrome.tabs.onActivated.addListener(() => void refreshSharing());
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.title || info.status === 'complete') void refreshSharing(); });
void refreshSharing();
```
The fake Chrome in tests has no `tabs.onActivated`; the panel is not unit-tested, but guard anyway: `chrome.tabs.onActivated?.addListener(...)`.

Stop button: also `takeoverRequested = false` and hide `ui.paused`. `reset()` in the bridge: also `view = null; ui.plan.hidden = true; ui.paused.hidden = true;`.

- [ ] **Step 4: Typecheck, build, load**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS|not ok"` then `npm run build`.
Expected: clean. Reload the unpacked extension in Chrome (chrome://extensions → reload arrow), open the panel, switch to Agent, run "find the cheapest round trip flight to Las Vegas January 8 to 10" from a new tab. Expect: plan card → Start task → "Opening google.com as this task's site" (or kayak) → cursor visible in the page → steps with chips → summary + Task done. Note anything that misbehaves for Task 9.

- [ ] **Step 5: Commit**

```bash
git add src/sidepanel/index.html src/sidepanel/main.ts src/sidepanel/sidepanel.css src/sidepanel/bridge.ts
git commit -m "Rebuild the panel around a plan card, plain-English steps and take-over

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 8: Badge and toast from the service worker

**Files:**
- Modify: `src/background/service-worker.ts`
- Modify: `src/manifest.json` (add `"notifications"` to `permissions`)

- [ ] **Step 1: Implement**

Append to `src/background/service-worker.ts`:
```ts
/**
 * Task status on the toolbar icon and, at the moments that need the user, a
 * toast. The panel posts these; the worker only has to be alive to receive
 * a message, which Chrome guarantees.
 */
type Status = 'idle' | 'running' | 'waiting' | 'done' | 'stopped';
const BADGE: Record<Status, { text: string; color: string }> = {
  idle: { text: '', color: '#3b5bdb' },
  running: { text: '…', color: '#3b5bdb' },
  waiting: { text: '!', color: '#f0b429' },
  done: { text: '✓', color: '#146c2e' },
  stopped: { text: '', color: '#3b5bdb' },
};
let clearTimer: ReturnType<typeof setTimeout> | undefined;

chrome.runtime.onMessage.addListener((message: { type?: string; status?: Status; title?: string }) => {
  if (message?.type !== 'qwen-status' || !message.status) return;
  const badge = BADGE[message.status];
  void chrome.action.setBadgeBackgroundColor({ color: badge.color });
  void chrome.action.setBadgeText({ text: badge.text });
  clearTimeout(clearTimer);
  if (message.status === 'done') clearTimer = setTimeout(() => void chrome.action.setBadgeText({ text: '' }), 10_000);

  if (message.status === 'waiting' || message.status === 'done') {
    const title = (message.title ?? '').slice(0, 60) || 'Qwen task';
    chrome.notifications
      .create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title,
        message: message.status === 'waiting' ? 'Waiting for your help' : 'Done',
        silent: true,
      })
      .catch(() => undefined);
  }
});
```
In `src/manifest.json` add `"notifications"` to the `permissions` array.

- [ ] **Step 2: Build and check**

Run: `npm run check 2>&1 | grep -E "^ℹ (tests|pass|fail)|error TS"` then `npm run build`. Reload the extension; run a task; expect the "…" badge, "!" on the plan card, a toast on completion, and the ✓ clearing after ten seconds.

- [ ] **Step 3: Commit**

```bash
git add src/background/service-worker.ts src/manifest.json
git commit -m "Show task status on the toolbar badge and toast when the user is needed

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 9: Gauntlet and the real task

**Files:** none new; fixes go where the failures point.

- [ ] **Step 1: Mock suites**

From Git Bash:
```bash
cd /c/Users/matth/OneDrive/Documents/qwen-gauntlet/gauntlet
export GAUNTLET_NO_XVFB=1 EXT="C:/Users/matth/OneDrive/Documents/qwen 3.8 chrome extention/dist"
node scripts/run.js --mode=mock --extension=stub-extension 2>&1 | grep -E "FAIL|passed,"
node scripts/run.js --mode=mock --extension="$EXT" 2>&1 | grep -E "FAIL|^\s{8}\S|passed,"
```
Expected: `22 passed, 0 failed, 2 skipped` both times. Likely trouble spots: G12 expects the type step's first observation line to contain "submitted" (kept in Task 5); G18 expects the confirmation surface for risky actions unchanged (it is); G19/G20 rely on `blocked` journal entries (kept). If the debugger path is refused inside the harness's Chromium, the driver falls back and the feed shows the one-line notice; that is acceptable.

- [ ] **Step 2: Real suite, twice**

```bash
node scripts/run.js --mode=real --extension="$EXT" 2>&1 | grep -E "FAIL|^\s{8}\S|passed,"
node scripts/run.js --mode=real --extension="$EXT" 2>&1 | grep -E "FAIL|^\s{8}\S|passed,"
```
Expected: `22 passed` both times. Use `GAUNTLET_DUMP=1` and `results/traffic/real.<id>.json` to read any failure rather than guess.

- [ ] **Step 3: The flight task on Matthew's Chrome**

Reload the unpacked extension. From a new tab, Agent mode: "find the cheapest round trip flight to Las Vegas January 8th to 10th". Expected: plan card; Start task; the agent opens a flight site on its own; the cursor is visible in the page and Chrome's debugging bar appears; steps read as sentences; a fare is reported; Task done badge and toast. Record what happens; fix and re-run until it holds.

- [ ] **Step 4: Commit any fixes**

```bash
git add -A
git commit -m "Make the gauntlet and the Vegas flight task pass with the visible agent

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

## Self-review

- Spec §1 scope policy → Task 1. §2 plan card → Task 6 (loop) + Task 7 (card). §3 driver → Task 4 + Task 5. §4 overlay → Task 5. §5 pause/take-over → Task 5 (checkpoint, detach) + Task 7 (paused card, `qwen-takeover`). §6 site card → Task 1 (kind) + Task 7 (rendering). §7 panel → Task 7; toast/badge → Task 8. §8 prompt → Task 3. Testing → Tasks 1, 2, 4, 5, 6 unit; Task 9 gauntlet and manual.
- Names used across tasks: `humanizeStep`, `attachInputDriver`, `InputDriver.mode/click/insertText/pressKey/detach/onDetached`, `applyOverlay`, `OverlayOp`, `Located`, `locateElement`, `overlay`, `isBlankStart`, `ConfirmationKind`, `AgentCallbacks.checkpoint/confirmPlan`, `AgentRunOptions.plan/inputMode`, `AgentStep.target`, step kind `'plan'`, messages `qwen-takeover` and `qwen-status`. Each is defined in the task that introduces it and used with the same signature afterwards.
- No placeholders remain.
