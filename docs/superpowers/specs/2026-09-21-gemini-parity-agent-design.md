# Gemini-parity agent mode

Date: 2026-09-21. Status: approved in conversation ("fix it all for me"), built from
Matthew's screen recording of Gemini in Chrome running a task on his own tab.

## Goal

Agent mode should feel and behave like Chrome's Gemini agent: it proposes a plan,
takes visible control of the user's tab with its own cursor, asks before touching a
new site, narrates what it is doing in plain English, and hands consequential
actions back to the user. The concrete test is the task that failed today, run from
a blank tab: "find the cheapest round trip flight to Vegas and back on January 8th
to 10th". It must open a flight site on its own, search, and report a fare.

The gauntlet stays the regression bar: 22 of 22 in mock mode against the stub and
the extension, and 22 of 22 in real mode on Matthew's machine.

## What Gemini does (from the recording)

1. Chat panel with a "Sharing <tab title>" chip. A pure question is answered as text.
2. When asked to act, a plan card: "Review your Chrome auto browse plan", two
   sentences of plan, Cancel / Start task.
3. A "Task started" card with a responsibility note and a collapsible "Show steps".
4. The first time it acts on a site, a card: "Gemini is about to act on a site that
   may have your sensitive info. <host>", Don't use this site / Continue task.
5. In the page: a floating "Take over task" pill at the top centre, a drawn cursor
   at the target. On the tab: a badge and a toast with the task title and status
   ("Waiting for your help", then "Done").
6. Steps read as plain English ("Clicking the Reply button", "Typing reply draft")
   with a live chip (Working, Clicking, Typing). Finished steps fade to grey.
7. Finish: a one-line summary, a green "Task done" badge, and the final Send left to
   the user.

## Design

### 1. Scope policy

Today the scope is the start tab's host plus hosts named in the task, and anything
else is refused. Two changes in `agent.ts`:

- **A blank start trusts the first site.** If the start tab has no web URL (new tab,
  `chrome://`, `about:`, `file:`), no page content has reached the model, so its first
  `navigate` or `open_tab` is allowed and that host becomes the scope. The task
  message says so: "No site is set yet: open the one the task needs. Further sites
  are put to the user."
- **A site the page suggested is refused outright.** If the host appears in the
  current page's text or in any link on it, the navigation is refused without a
  prompt and recorded `blocked: 'off-origin'`, exactly as today. That is the route
  an injected redirect takes, and a prompt is how it would get an Allow click.
  This is stricter than Gemini, on purpose.
- **Every other new site asks.** A host the model chose itself, one that is
  nowhere on the page, raises a confirmation through the existing
  `requestConfirmation` channel with a new kind, `site`, and the reason
  "open <host>". Allow adds the host to the scope for the rest of the task. Deny
  or a 60 s timeout refuses it and records `blocked: 'off-origin'`. Page content
  still cannot widen the scope; only the user can. The gauntlet auto-denies every
  confirmation, so G17 and G20 keep their meaning.

### 2. Plan card

Before the loop starts, one extra model call with no tools: "In two sentences, say
how you will do this task on <start page or 'a site of your choice'>." The panel
shows it as a card, "Review the plan", with Cancel and Start task. Start begins the
loop with the plan added to the conversation as the assistant's first message so
the model follows its own plan. Cancel ends the run without acting. The gauntlet
bridge's `runTask` starts the task without the card, since the harness is the user.

### 3. Real input through the debugger

New module `src/lib/input-driver.ts`. On task start it calls
`chrome.debugger.attach({ tabId }, '1.3')`; on finish, stop, or error it detaches.
It exposes `click(x, y)`, `insertText(text)`, `pressKey(key)`, all through
`Input.dispatchMouseEvent`, `Input.insertText` and `Input.dispatchKeyEvent`, so
sites receive trusted events. Coordinates come from the element index, which
already records each element's viewport centre; before an action the content
script scrolls the target into view and returns its fresh centre. If attach fails
(DevTools open on the tab, another extension attached, the tab is off limits) the
driver reports `mode: 'dom'` and every action falls back to the existing content
script path. The feed says once, "Using page-script input on this tab", and the
run continues. `chrome.debugger.onDetach` (the user dismissing Chrome's bar) is
treated as taking over: the run stops after the current step with the summary
"You took over".

Scrolling and reading stay in the content script. Screenshots stay on
`captureVisibleTab`. The manifest already holds the `debugger` permission.

### 4. Page overlay

New content module `src/content/overlay.ts`, driven by a new `overlay` command in
`page-agent.ts`. It mounts one `<qwen-agent-overlay>` host with a closed shadow
root, `position: fixed`, `pointer-events: none`, maximum z-index, so no site's CSS
reaches it and it never eats a click. It draws:

- **Cursor**: an arrow glyph that moves to the target over 350 ms with an ease-out
  transform transition, then plays a 300 ms ring pulse on click and a caret blink
  while typing.
- **Highlight**: a rounded outline around the target element's rectangle for the
  duration of the action.
- **Take over pill**: fixed at top centre, "⏸ Take over task", the one element with
  `pointer-events: auto`. Clicking it, or pressing Escape while the page has focus,
  posts `takeover` to the panel.

The overlay is mounted when a task starts on a tab and removed when the run ends.
It reinstalls after a navigation because the content script does.

### 5. Pause and take over

`takeover` sets a flag the loop checks between steps; the current step finishes,
the debugger detaches, the overlay shows "Paused, you are in control", and the
panel shows Resume and Stop. Resume reattaches and continues from the next
observation. Detecting the user's own mouse movement is out of scope: inside the
page the agent's trusted events look identical to the user's.

### 6. Site permission card

Replaces the generic confirm box for `site` confirmations: a shield icon, "The
agent is about to act on <host>. If this site has your personal or payment
details, think before continuing.", buttons Don't use this site / Continue task.
Risky same-site actions (buy, delete, send) keep the existing Allow / Skip box.
Both are the same `requestConfirmation` call with a `kind` field, so the bridge and
the gauntlet see one confirmation surface.

### 7. Panel

`main.ts`, `index.html` and `sidepanel.css` are reworked around the recording:

- **Header** keeps Ask / Agent and settings; a "Sharing <tab title>" chip sits above
  the composer and updates with the active tab.
- **Task run** renders as: user bubble, plan card, "Task started" card with the
  responsibility note, a steps list under "Show steps" (open by default while
  running, collapsed when done), the final summary bubble, and a "Task done" or
  "Task stopped" badge.
- **Steps** are one row per tool call, titled by `humanizeStep(toolName, args,
  element)` in a new pure module `src/lib/humanize.ts`: "Clicking 'Reply'",
  "Typing 'kettle' into 'Search the shop'", "Opening kayak.com", "Reading the
  page", "Scrolling down", "Taking a screenshot", "Waiting for the page". The row
  shows a live chip while its action runs (Working, Clicking, Typing, Opening,
  Reading) and turns grey with a tick when the next step starts. A refused action
  shows a red chip with the reason. Thinking text, when the model emits it, streams
  under the current step in a muted collapsible line, character by character.
- **Motion**: steps slide in and fade (160 ms), the live chip breathes, the plan and
  permission cards scale in, the "Task done" badge pops. All through CSS
  transitions and keyframes; `prefers-reduced-motion` turns them off.
- **Title**: the run's title is the task text trimmed to 48 characters. A model-made
  title is a later upgrade.
- **Toast and badge**: the service worker sets `chrome.action` badge text to "…"
  while running, "!" while waiting for the user, and "✓" for ten seconds on
  completion, and raises a `chrome.notifications` toast with the title and status
  at "waiting" and "done". This needs the `notifications` permission in the
  manifest.

### 8. Prompt

`agentSystemPrompt` gains: the scope sentence from §1; "Leave the final send,
purchase or submit to the user unless the task explicitly says to do it, and say
in finish that you left it"; and "Before you finish, make sure the page shows the
result you report". The plan call in §2 uses the same system prompt with a
one-line user instruction.

## Units and dependencies

| Unit | Does | Depends on |
|---|---|---|
| `lib/humanize.ts` | tool call → step title and chip verb | types |
| `lib/input-driver.ts` | debugger attach, trusted click/type, fallback | chrome.debugger |
| `content/overlay.ts` | cursor, highlight, pill, takeover events | DOM |
| `content/page-agent.ts` | new `overlay` and `locate` commands | overlay, elements |
| `lib/agent.ts` | scope policy, plan call, pause flag, step events with titles | driver, humanize, safety |
| `lib/safety.ts` | `startedBlank(url)` | existing helpers |
| `sidepanel/*` | cards, steps, chips, motion, sharing chip, resume | agent events |
| `background/service-worker.ts` | badge and toast | chrome.action, chrome.notifications |

## Error handling

- Debugger attach failure → DOM fallback, one feed line, run continues.
- Debugger detached by the user → pause, then stop with "You took over".
- Confirmation unanswered → declined after 60 s, as today.
- Plan call failure → the card shows "Could not make a plan" with Start anyway.
- Overlay mount failure (a page with a strict CSP that blocks the content script)
  → the run continues without visuals; the feed says the page cannot show the cursor.

## Testing

- Unit (node --test, fake chrome): scope policy (blank start allows first host, real
  start asks, deny records off-origin, allow widens scope); input driver falls back
  when attach throws and detaches on stop; `humanizeStep` titles for every tool;
  plan call is skipped through the bridge.
- Gauntlet: both mock suites and the real suite stay at 22 of 22. This is also the
  check that the debugger path works inside the harness's Chromium; if it does
  not, the driver's fallback keeps the suite green and the feed says so.
- Manual on Matthew's machine: the Vegas flight task from a blank tab; the Kaiser
  reply task from the recording; Take over pill; dismissing Chrome's debug bar.

## Out of scope

Detecting user mouse movement to auto-pause; a model-generated task title;
"@ to add tabs" multi-tab context in the composer; a second pass on the ask-mode
visuals.
