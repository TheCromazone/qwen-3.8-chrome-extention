# Open Source Model Browser Extension

A Chrome extension that answers questions about the page you are on, and runs
long browser tasks for you — powered by an open-source model (Qwen, Nanbeige, Gemma…) running locally on your own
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
the shop"") with an orb on the one in flight. The model's reasoning streams in
under the step it leads to, then folds to "Thought for 4s"; open it to read it
again. The run ends with a summary and a Task done badge. Press Take over in
the panel, or Escape in the page, to pause; dismiss Chrome's bar to stop it.

You can steer a running task the way you would a coding agent: type in the
composer (the button reads Steer) and the agent reads your message before its
next step, or before it finishes if it was about to. A site you name there joins
the task, as it would in the task itself. A message the task ended before
reading is put back in the composer for you to send as a follow-up.

A task started from a new tab opens whichever site the model picks. Started on a
page, it stays on that site plus any you named in the task ("compare this with
the same boot on amazon.com"). Any other site the model wants to visit is put to
you first, unless the page suggested it, in which case it is refused outright.
A search engine's results page is the exception: its links answer the agent's
own query, so opening a result is put to you like the agent's own choice.

Besides clicking and typing, the agent can hover (menus and text that only show
under the mouse), drag (sliders, sortable lists, drop zones), answer a page's
alert or confirm dialog, play, pause or seek the page's video, search the web
with your default search engine, go back, forward and reload, open and close
its own tabs, bookmark the page, and write notes
as it goes, so a long task that visits many pages still has every fact when
older pages are trimmed from its context. Ask it to tidy a crowded window and
it puts tabs into named groups; it can close a tab you had open too, but only
after you allow it for that tab. When a task is ambiguous it asks you
in the chat and carries on with your answer, rather than guessing or stopping;
type the answer in the composer.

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

Right-click a selection for **Ask about "…"**, or a page for **Summarize
this page**. These always run as questions: selected text is page
content, and it must not be able to start a task. Right-click an image for
**Ask about this image** to attach it to the composer, or type
`q <anything>` in the address bar to send it to the panel.

## Everything Gemini in Chrome does, locally

The feature list comes from Chrome itself: Gemini in Chrome is Chrome's
built-in "glic" WebUI, and its host bundle in Chrome's `resources.pak` was
unpacked and analysed with [REA](https://rea.tools/), first on Chrome 155 and
again on 158. The method-by-method
comparison is in
[docs/superpowers/specs/2026-10-14-gemini-in-chrome-155-parity.md](docs/superpowers/specs/2026-10-14-gemini-in-chrome-155-parity.md).

- **Models.** Pick any model your server has from the menu under the composer.
  A model that thinks gets a Fast / Balanced / Deep switch beside it. Besides
  Ollama, the extension talks to any OpenAI-compatible server — LM Studio,
  llama.cpp, vLLM, Jan, Colibrì, or a hosted one like OpenRouter — set in
  settings.
- **Skills.** Type `/` for saved prompts: Summarize, Key takeaways, Explain
  simply, Translate, Draft a reply, Compare tabs, Fact check, Key moments.
  `/translate Spanish` fills the skill's `{input}`. Any answer has **Save as
  skill** under it; edit them all in settings. A skill can be a task too
  ("/cheapest-flight Lisbon in May").
- **@ to share tabs.** Type `@` and pick open tabs: they show as chips and are
  read in full with every question until you remove them, the way Gemini pins
  tabs.
- **@ apps.** `@Gmail`, `@Calendar`, `@Drive`, `@Docs`, `@Sheets`, `@Keep`,
  `@Tasks`, `@Maps`, `@Flights`, `@Hotels`, `@YouTube`, `@YouTubeMusic`,
  `@Photos`, `@Messages`, `@Spotify`, `@WhatsApp`, `@GitHub`. The task opens
  the app in a new tab and works it with your own sign-in, fenced to that app.
  Gemini's app connections run on Google's servers; these run in your browser.
- **Connectors.** Any MCP server over Streamable HTTP (Notion, Linear, GitHub,
  Zapier, Composio, or your own) can be added in settings with its URL and a
  token header. Mention it as `@Name` in a task and the agent gets its tools.
  Tools that do not declare themselves read-only ask before they run.
- **Suggestions.** An empty chat offers questions for the page in front of
  you: instant ones from the page type, then three the model writes for this
  page. Those run as questions only, never as tasks, because they came from
  page text.
- **Citations.** Answers mark the passage they rely on with a small numbered
  chip. Click it and the page scrolls to the passage and highlights it.
- **Voice.** The microphone uses Chrome's on-device speech recognition only;
  where Chrome cannot do it on-device, voice input stays off rather than send
  audio away. A spoken question's answer is read back; any answer has Listen.
- **Look at part of the page.** The corner-brackets button lets you drag over
  an area (or click for the whole page) and ask about it. Pasting an image into
  the composer attaches it too.
- **History.** The clock in the header lists recent chats; open one to carry
  on where it left off.
- **About you.** Tell it where you live, which airport you use, how you like
  replies, in settings. That and today's date go with every request.

## Requirements

- Google Chrome 120 or newer.
- [Ollama](https://ollama.com/download) 0.40.21 or newer, installed and
  running. An older Ollama refuses the default model with "requires a newer
  version of Ollama"; update it first.
- A GPU with enough VRAM for the model. The default, `qwen4:35b-a3b`
  (Qwen4-35B-A3B, Apache-2.0), is a 37 GB download with a 1M native context and
  reports vision, tool calling and thinking. It is a mixture-of-experts model
  with about 3B parameters active per token, so it is fast for its size.
  Measured on an RTX 5090 at the default 64k context: 22 GB of VRAM, all of it
  on the GPU, about 69 tokens a second written and 6,700 a second read. The
  first answer after a cold load takes over a minute; the panel loads the
  model when it opens so that wait is usually behind you. Other tags (MLX for
  Apple Silicon, full precision) are on
  [its Ollama page](https://ollama.com/library/qwen4/tags).

## Setup

### 1. Pull the model

```bash
ollama pull qwen4:35b-a3b
```

On a smaller card, `qwen3.8:27b` (18 GB, 256K context, the previous default)
still works well; pick it from the model menu under the composer.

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
| Reasoning effort | Low | Thinking models ship at their highest effort and overthink routine browsing steps badly. |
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
- **On an OpenAI-compatible server** the reasoning effort goes out as
  `reasoning_effort`, and the quick requests (routing a message, the plan,
  suggested questions) ask for no thinking with `enable_thinking: false`.
  Servers disagree on which of these they take, and on JSON schemas, so one
  that answers 400 is asked again without the field it refused, and is not
  sent it again until the panel is reopened. Context size and model loading
  are the server's own; set **Context window** here to what the server gives
  the model, because the page text budget is sized from it.

### Colibrì

[Colibrì](https://github.com/JustVugg/colibri) serves mixture-of-experts models
larger than the graphics card by keeping the experts the card cannot hold in
RAM. `coli serve --model <dir>` listens on port 8000; in settings choose
**OpenAI-compatible**, set the URL to `http://127.0.0.1:8000/v1`, and pick the
model id that `coli status` prints. A key is needed only if the server was
started with `COLI_API_KEY`. If it refuses the extension's requests, start it
with `--cors-origin chrome-extension://<the extension's id>`.

Its Qwen3.8 engine thinks unless told not to and refuses grammar constraints;
the extension handles both as described above. This was written from Colibrì's
API documentation and tested against a stand-in server, not a running Colibrì.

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
  that names the host and reminds you to think before continuing. Results on a
  search engine's page (Google, Bing, DuckDuckGo, Brave, Yahoo, Ecosia,
  Startpage, Kagi) count as the model's own choice and are asked about, since
  the engine picked them for the agent's query; `search_web` lands on your own
  default engine, which needs no card. A site you name in answer to one of the
  agent's questions joins the task as if you had named it in the task.
- **Password and payment fields are never filled.** Whatever the model was told,
  by you or by the page. The run ends there and asks you to sign in yourself.
  This is checked against the live field in the page as well as in the agent,
  so a stale or misleading element list cannot get around it.
- **Browser-internal pages are off limits.** `chrome://`, other extensions,
  local files.

And one that can ask, if you turn it on in settings: clicking something that
reads as a purchase, a send, a delete, or a confirmation, or submitting a form
that is not a search, waits for you — with silence counting as no after a minute.
Pressing OK on a page's confirm dialog is judged by the dialog's text the same way.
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
built extension through mocked pages against a scripted model, and
`scripts/live.js` there runs the real model on real public sites (Wikipedia,
Hacker News, DuckDuckGo, the-internet.herokuapp.com): hover, drag, dialogs,
frames, multi-page and multi-tab research, and a question put to the user.
`scripts/forms.js` runs the real model through a local multi-step form built
the awkward way (hidden inputs, ARIA radios, div cards and a div Next, facts on
step one that later steps need, a chart that is only a picture) and judges it
on the form's own state. Its test bridge
(`window.__qwenGauntlet`) only exists when `chrome.storage.local` contains
`{ gauntlet: true }`; in ordinary use it is not defined.

## How it works

```
side panel  ──  agent loop, page questions, all model calls, skills, history, voice
     │
     ├── chrome.scripting ──▶ content script ──  text extraction, element index,
     │                                            actions, YouTube transcripts,
     │                                            citation highlight, area select
     ├── fetch ─────────────▶ Ollama (localhost:11434) or an OpenAI-compatible /v1 server
     └── fetch ─────────────▶ MCP connectors (Streamable HTTP), only for @Name tasks

service worker  ──  opens the side panel, right-click entries, address-bar keyword, toolbar badge.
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
Slack) scrolling moves the pane that actually scrolls. `read_page` returns the
whole page's text in one step when the task depends on a long passage.

**Forms are listed the way they look, not the way they are built.** A styled
radio or checkbox usually hides its real input (opacity 0, or one clipped pixel)
and draws a label; the input is listed under the label's name and the click goes
to the label. An answer card that is only a `div` with a script listener is
listed as `clickable`, found by its pointer cursor. Every choice says whether it
is chosen (`value="checked"`, from the input, from ARIA, or failing both from a
class named for it), so the model can see a click took and does not click a
checkbox off again. Options are grouped under the question they answer, taken
from the legend, the ARIA group, or the text just above the first option, so
the "Yes" under one question is not the "Yes" under the next. A table row is one
line with ` | ` between cells, and a picture big enough to be content leaves
`[image with no text description]` where it sits, which is the model's cue to
take a screenshot of a chart the text cannot convey.

**A click that cannot land is not reported as one.** Before a trusted click the
live element is checked: a disabled control is refused with the likely reason
(something before it is unanswered), and when a banner or sticky bar sits on
top of the target the page's own click is used instead. A click that leaves the
page reading exactly as before is told so once, rather than left for the model
to repeat until the run is stopped as stuck.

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
- Hover and drag are trusted input through the debugger. Without it (another
  debugger holds the tab), they fall back to page-script events, which script
  listeners see but CSS `:hover` effects do not.
- From Gemini's overlay tools, not built: translating the page in place
  (Chrome's translate bar has no extension API; `/translate` answers in the
  panel) and fullscreen.
- Parts of Gemini in Chrome left out on purpose: reading one-time codes from
  Gmail and filling forms from Chrome's autofill data (both hand the model
  personal data from Chrome's stores), several tasks running at once, a
  floating panel window, an OS-wide hotkey, location, and the feedback journal.
- `@App` tasks drive the app's website, so they are as fast as the agent, not
  as fast as Gemini's server-side integrations, and they stop at a sign-in page
  for you to sign in.
- Connectors speak MCP's Streamable HTTP transport with header tokens. A server
  that only offers OAuth sign-in, or only runs over stdio, needs a local bridge
  (for example `npx mcp-remote` or `supergateway`).
- An OpenAI-compatible server does not say what a model can do, so the
  extension assumes tool calling, vision and thinking there; turn screenshots
  off in settings for a text-only model. A server that ignores the request not
  to think, rather than refusing it, can spend a plan's short token budget on
  reasoning and show "Could not make a plan".
