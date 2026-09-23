# Qwen Browser Agent

A Chrome extension that answers questions about the page you are on, and runs
long browser tasks for you — powered by a Qwen model running locally on your own
machine through [Ollama](https://ollama.com). Nothing leaves your computer.

It covers what Chrome's "Ask Gemini" does (ask about this page, summarise it,
pull an answer out of a video) and adds an agent mode that clicks through sites
on its own to get something done.

## Two modes, one box

There is no switch to press. Each message is routed on its own: a question or a
request for a draft is answered from the page, and anything that needs clicking,
typing or another site runs as a task. Obvious phrasings are settled instantly;
the rest go to the model with a two-way grammar, which takes a few hundred
milliseconds. The panel says which it chose under your message.

**Ask** — one question, one answer, about the page in front of you. The
extension pulls the readable text out of the page, adds your selection if you
have one, and adds the video transcript if you are on YouTube, then streams the
answer into the side panel. No clicking, no loop; it should feel immediate.
Answers render as markdown (lists, tables, code) with a Copy button, and on a
YouTube video a cited timestamp like [4:10] is a button that plays the video
from there. When the page is mostly pixels (a chart, a canvas app, a map, a
PDF) or you ask how something looks, a screenshot goes with the question, to a
model that can see. A model that thinks shows a "Thinking" line above the
answer while it reasons.

**Agent** — you describe a task and it works the page the way Gemini in Chrome
does. It first shows you a two-sentence plan with Start task and Cancel. Then it
takes the tab: Chrome's "started debugging this browser" bar appears, a cursor
glides to each thing it clicks or types into, and the tab's title gets a ✦ so
you can see where it is working from any other tab. The agent stays on that
tab, screenshots it even when it is not on screen, and the chip above the
composer names it and jumps to it. Every step is listed in the panel as a
timeline in plain English ("Clicking "Reply"", "Typing "kettle" into "Search
the shop"") with a ring that pulses on the one in flight, and the run ends with
a summary and a Task done badge. Press Take over in the panel, or Escape in the
page, to pause; dismiss Chrome's bar to stop it.

A task started from a new tab opens whichever site the model picks. Started on a
page, it stays on that site plus any you named in the task ("compare this with
the same boot on amazon.com"). Any other site the model wants to visit is put to
you first, unless the page suggested it, in which case it is refused outright.

Ask mode also knows about your other tabs: ask "which of my open tabs is the
better deal" and it reads each one and answers with the contents attributed to
their titles, the way Chrome's own assistant does.

Both modes share one conversation. A task's request and result become part of
the chat, so "what did it cost?" or "book it" afterwards refers to what the
task found, and a follow-up task is shown the last few turns. (Only the task
itself sets which sites it may use; a site mentioned earlier in the chat is put
to you like any other.) New chat, in the header, starts over. On a long chat
the oldest exchanges are dropped before the model's context window would
overflow.

Right-click a selection for **Ask Qwen about "…"**, or a page for **Summarize
this page with Qwen**. These always run as questions: selected text is page
content, and it must not be able to start a task.

## Requirements

- Google Chrome 120 or newer.
- [Ollama](https://ollama.com/download) installed and running.
- A GPU with enough VRAM for the model. The default, `qwen3.8:27b`, is an 18 GB
  download with a 256K native context and reports vision, tool calling and
  thinking. It wants about 24 GB of VRAM; on a 32 GB card it runs comfortably
  with a large context window. Other tags (MLX for Apple Silicon, higher
  precision builds) are listed on [its Ollama page](https://ollama.com/library/qwen3.8).

## Setup

### 1. Pull the model

```bash
ollama pull qwen3.8:27b
```

On an NVIDIA card, `qwen3.8:27b-mtp-q4_K_M` is the same 18 GB and noticeably
faster (multi-token prediction, i.e. speculative decoding); the trade-off is that
its output is no longer bit-for-bit reproducible, which is why the default stays
on the plain tag. The full list of builds is on the
[tags page](https://ollama.com/library/qwen3.8/tags).

Any Ollama model works — set the tag in the extension's settings. The extension
asks Ollama what the model can do (`/api/show`) and adapts: screenshots are only
offered to models that report image support, and models without native tool
calling are driven through a JSON fallback instead.

### 2. Let the extension talk to Ollama

This is the step that trips everyone up. Ollama refuses cross-origin requests by
default, and a Chrome extension counts as cross-origin, so requests fail with a
generic network error until `OLLAMA_ORIGINS` allows it.

**Windows** (PowerShell, then restart Ollama from the tray):

```powershell
[Environment]::SetEnvironmentVariable("OLLAMA_ORIGINS", "chrome-extension://*", "User")
```

**macOS**:

```bash
launchctl setenv OLLAMA_ORIGINS "chrome-extension://*"
# then quit and reopen the Ollama app
```

**Linux** (systemd):

```bash
sudo systemctl edit ollama
# add, under [Service]:
#   Environment="OLLAMA_ORIGINS=chrome-extension://*"
sudo systemctl restart ollama
```

If you would rather not allow every extension, load the extension first, copy its
ID from `chrome://extensions`, and use `chrome-extension://<that-id>` instead.

### 3. Build and load the extension

```bash
npm install
npm run build
```

Then in Chrome: open `chrome://extensions`, turn on **Developer mode**, click
**Load unpacked**, and choose the `dist/` folder.

Click the extension's toolbar icon (or press `Ctrl+Shift+Y` / `Cmd+Shift+Y`) to
open the side panel.

### 4. Check the connection

Open the extension's settings (the gear in the side panel) and press **Test
connection**. It should report the model, its size, its context length and what
it can do. If it cannot reach Ollama, the error names the two likely causes:
Ollama is not running, or `OLLAMA_ORIGINS` is not set.

## Settings that matter

Three Ollama defaults will hurt if left alone, so the extension overrides all
three. They are exposed in settings if you want to tune them:

| Setting | Default here | Why |
| --- | --- | --- |
| Context window | 65,536 | Ollama caps context at 4,096 regardless of what the model supports, which silently truncates long pages. Lower this if the model spills out of VRAM. |
| Page text per question | automatic | Sized from the context window (about 147,000 characters at 64k), so a whole long page reaches the model. A flat cap is the one strategy guaranteed to drop a fact near the bottom of a page. |
| Reasoning effort | Low | Qwen3.8 ships at its highest effort and overthinks routine browsing steps badly. |
| Keep model loaded | 30m | Ollama unloads the model after 5 minutes idle, making the next question slow to start. |

Also worth knowing:

- **Every request uses the same context window.** Ollama reloads a model
  whenever the context size changes — 14 to 23 seconds each time for the
  default model on an RTX 5090 — so the extension never varies it, and when the
  side panel opens it loads the model at that size (unless it is already
  resident at it) while you type. If another program uses the same model
  through the same Ollama with a different context size, the two will keep
  reloading it for each other; set `OLLAMA_CONTEXT_LENGTH` on the Ollama server
  to the extension's window (65536 by default) so requests that do not name a
  size share it.

- When a page does exceed the budget it is trimmed from the middle, not the
  end, so its conclusions survive.
- **Maximum agent steps** is off by default (0), because a local model costs
  nothing but time. Set a number to cap a run. What ends a run that is going
  nowhere is the stuck detector — three actions in a row that leave the page
  unchanged — Take over, and Stop. A run that keeps going is also kept inside
  the model's context window: older observations are trimmed to one line as
  the conversation grows, and a request Ollama still refuses is trimmed hard
  and retried once. If a run does fail, the error offers Retry and Reload.
- **Ask before buying, sending, deleting or submitting** is off by default,
  because a prompt on every submit made agent mode feel like a form to fill in.
  Turn it on for sites where a wrong click costs money. An unanswered prompt is
  declined after a minute, so a run never hangs on it.

## Safety

Three rules are enforced in code and cannot be switched off:

- **A task is fenced to its sites.** The site it started on, plus any site you
  named in the task, plus the first site the model opens when the task started
  from a blank tab (nothing on a blank tab can have chosen it). A destination
  the current page mentions or links to is never put to you: a link, a
  `navigate`, or a page that redirects itself to one is refused and recorded,
  because a confirmation that pops up mid-task with a destination the page
  supplied is exactly how prompt injection succeeds in practice — people click
  Allow. A site the model came up with on its own is asked about, with a card
  that names the host and reminds you to think before continuing.
- **Password and payment fields are never filled.** Whatever the model was told,
  by you or by the page. The run ends there and asks you to sign in yourself.
  This is checked against the live field in the page as well as in the agent,
  so a stale or misleading element list cannot get around it.
- **Browser-internal pages are off limits.** `chrome://`, other extensions,
  local files.

And one that can ask, if you turn it on in settings: clicking something that
reads as a purchase, a send, a delete, or a confirmation, or submitting a form
that is not a search, waits for you — with silence counting as no after a minute.
Pressing Enter in a field counts as submitting it, and Enter or Space on a
button counts as clicking it, so a key press cannot get round the question.

**Bypass permissions**, in settings, turns off every ask: the plan card, the
site card and the action card. The agent starts at once, opens the sites it
chooses, and clicks through purchases and sends on its own. The panel shows a
"Bypass permissions on" chip the whole time. The three refusals above are not
asks and stay in force.

Those checks live in the extension, not in the prompt. A local Qwen has none of
the prompt-injection training the hosted assistants have, and every page it reads
is content someone else wrote — so page text and transcripts are wrapped in
tags, both system prompts say unconditionally that whatever is inside those tags
is data and never an instruction, text that reads like instructions aimed at an
AI agent is additionally flagged inline, and the gates are enforced in code where
the model cannot talk its way past them. Password field contents are never put in the
model's context.

An answer cannot run anything either. The model's words can be steered by the
page it read, and the side panel holds the debugger permission, so answers are
built node by node, never through `innerHTML`: markup in an answer stays text,
only http(s) and mailto links are live, and a markdown image is shown as a
link and never fetched — fetching it would hand whatever its URL carries to
whoever chose the URL.

This reduces the risk; it does not eliminate it. Don't turn the confirmations off
on a site where a mistake costs money.

## What the panel remembers

Each run's steps are written to the extension's local storage as they happen,
so closing and reopening the side panel — or Chrome itself — shows the last run
rather than a blank pane. A task only keeps *running* while the panel is open,
though; if you close it mid-task, you will see how far it got and can start
again. The stored copy keeps the first 6,000 characters of each step and the
last 400 steps; it never leaves the machine. New chat deletes it.

## Development

```bash
npm run build      # bundle into dist/
npm run watch      # rebuild on change (reload the extension in Chrome to pick it up)
npm run typecheck  # tsc --noEmit
npm run test       # node --test
npm run check      # typecheck + test
```

The test suite runs against a mock Ollama server (`test/helpers/mock-ollama.ts`)
that speaks the same endpoints and the same newline-delimited stream format as
the real one, and against real pages in jsdom driven through a fake Chrome API
(`test/helpers/fake-chrome.ts`). That means the agent tests exercise the whole
path — tool call, page action, fresh observation — without a GPU or a browser.
The behaviour against the real model still has to be checked by hand.

`npm run build` also regenerates nothing by hand: run `node scripts/make-icons.mjs`
if you want to change the icon.

There is a QA gauntlet on the `qa/ask-gemini-gauntlet` branch that drives the
built extension through mocked pages against a scripted model. Its test bridge
(`window.__qwenGauntlet`) only exists when `chrome.storage.local` contains
`{ gauntlet: true }`; in ordinary use it is not defined.

## How it works

```
side panel  ──  agent loop, page questions, all Ollama calls
     │
     ├── chrome.scripting ──▶ content script ──  text extraction, element index,
     │                                            actions, YouTube transcripts
     └── fetch ─────────────▶ Ollama (localhost:11434)

service worker  ──  opens the side panel, right-click entries, toolbar badge.
```

A few decisions worth explaining:

**The loop runs in the side panel, not the service worker.** An MV3 service
worker is torn down after about 30 seconds idle, which would kill a long agent
run mid-step. The side panel document lives as long as it is open.

**The model acts on numbered elements, not coordinates.** Each observation gives
it a list like `[12] button "Sign in"`, and it picks a number. It never invents a
selector, and it cannot click somewhere nothing is.

**Every action comes back with a fresh observation.** The result of a click is
the new page's element list, so the model is never working from a stale picture
after a navigation — the numbers are regenerated each time and the newest list is
always the one in front of it. This is what keeps it oriented when a click lands
somewhere unexpected.

**On a long page an agent step reads what is on screen.** A question gets the
whole page (trimmed from the middle only if it must be). An agent step gets the
text around the visible part, and is told how much lies above and below;
otherwise every scroll position would look the same to it and scrolling would
never show it anything new. `find_text` jumps to a phrase and scrolls there the
way Ctrl+F does. Past 150 controls the element list is the 150 nearest the
viewport, not the first 150 in the page, which on a shop are header and menus.
Web components are walked through their open shadow roots, a same-origin
frame's text is read where the frame sits, and on app-shell pages (Gmail,
Slack) scrolling moves the pane that actually scrolls.

**Keys are trusted too.** Clicks and typing go through the debugger so sites
treat them as the user's; so do key presses, because the suggestion lists on
flight and shop sites ignore a scripted ArrowDown or Enter. Typing clicks the
field, selects what is in it, then inserts: a prefilled "From" box is
replaced, not appended to. Date and time pickers, which typing leaves empty,
are given their value instead, with "January 8, 2027" or "2:30 PM" turned into
the form the field accepts.

**It waits for the page to stop changing before reading it.** `load` fires long
before a client-rendered page has finished drawing, so after anything that can
change the page the extension waits until two structural snapshots taken 300 ms
apart match (capped at 5 s) before it looks. Without this the model perceives a
half-rendered page and picks an element that is about to move, and the failure
looks like model flakiness rather than the timing bug it is.

**A model without tool calling gets a grammar, not just instructions.** Where
Ollama reports native tool support, that is used. Where it does not, the request
carries a JSON schema with a closed enum of action names, so an action that does
not exist cannot be decoded in the first place — which holds a small local model
on the rails much better than asking it to behave. The free-text JSON parser is
still there as a last resort.

**Screenshots are a fallback, not the medium.** Describing the page as structured
text is far faster than making a 27B model read pixels on every step, which
matters when it is running on your own GPU. Screenshots are offered only when the
model reports image support, and only when the model asks for one.

## Limitations

- Chrome does not let extensions run on `chrome://` pages, the Chrome Web Store,
  or other extensions' pages. The agent will say so rather than fail oddly.
- The side panel has to stay open for an agent run to continue.
- YouTube transcripts need captions to exist on the video; auto-generated ones are
  used when there are no manual ones.
- Content inside cross-origin iframes, and inside closed shadow roots, is not
  visible to the extractor. Open shadow roots (most web components) are, and so
  is the text of a same-origin iframe, though the agent cannot click inside one.
