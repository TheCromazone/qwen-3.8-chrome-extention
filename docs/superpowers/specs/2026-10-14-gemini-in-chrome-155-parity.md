# Gemini in Chrome 155 parity

Date: 2026-10-14. Asked for in conversation: "make sure my qwen extension has all the
features and utility of Gemini's Chrome extension, with different models, connectors
to its apps and browser automations".

## How the feature list was obtained

Gemini in Chrome is not an extension. It is Chrome's built-in "glic" WebUI, which hosts
the Gemini web client and exposes a browser API to it. That host bundle ships inside
Chrome:

- `C:\Program Files\Google\Chrome\Application\155.0.8059.41\resources.pak` was unpacked
  with `node scripts/unpak.mjs <pak> <outdir> glic` (pak v5, 5,940 resources, gzip and
  Chrome-framed brotli), keeping the resources that mention `glic`.
- Resource 18950 (485,658 bytes) is the glic API host: `GlicBrowserHost`, the mojo
  `WebClientHandler`, the actor, skills, zero-state suggestions and annotation handlers.
- REA (`rea-agents`, `analyze-javascript-application`) analysed it as an extracted
  JavaScript tree. Evidence `ev_eab797c567afea4908ff1f5a0f43dccedc23e31cad41da5bff746e0cd6083274`,
  artifact sha256 `5d79ef79…7a61` for `glic_api_host.js`; 2,171 functions recovered,
  semantic coverage partial (REA's analyser is Electron-oriented, so IPC counts are 0
  and meaningless here). The method names below come from that function inventory and
  from the host's feature-flag gate (`enableScrollTo`, `enableSkills`, …).

This is static evidence of what the browser offers the Gemini client. What the Gemini
service does with it (models, Workspace connectors) runs on Google's servers and is not
in the artifact.

## What glic exposes, and where Qwen stands

| Gemini in Chrome (glic API) | Qwen before | Built here |
|---|---|---|
| `getContextFromFocusedTab`, `getContextFromTab`, `captureScreenshot` | yes | — |
| `createTask`, `performActions`, pause/resume/interrupt/stop actor task | yes | — |
| `pinTabs`, `unpinTabs`, `openPinnedTabPicker`, `setMaximumNumberOfPinnedTabs` | only "tabs" keyword | `@` picker pins tabs to the question |
| `createSkill`, `getSkillPreviews`, `showManageSkillsUi`, contextual skills | no | Skills: `/` in the composer, save a prompt as a skill, manage in settings |
| `getZeroStateSuggestionsForFocusedTab` | fixed chips | Suggestions for the page, from its type and from the model |
| `scrollTo` + `dropScrollToHighlight` (AnnotationHandler) | no | Cited phrases are chips that scroll the page to the passage and highlight it |
| `setMicrophonePermissionState`, `stopMicrophone`, `setAudioDucking` | no | Voice input on Chrome's on-device recognizer, answers read aloud |
| `captureRegion` | no | Select an area of the page to ask about |
| `getImageBytesFromTab` | no | Right-click an image, "Ask Qwen about this image"; paste an image |
| `registerConversation`, `switchConversation` | one chat | Chat history |
| `getUserProfileInfo` | no | "About you" context in settings, plus today's date and time zone |
| `modelQualityClientId`, server-side model choice | one model tag | Model picker in the panel, speed/depth switch, OpenAI-compatible servers |
| Gemini Apps (Gmail, Calendar, Drive, Maps, YouTube, Flights…) — server side | no | `@Gmail` etc. run a task in that app with your own sign-in; MCP connectors for any other app |
| Omnibox `@gemini` | no | `q` keyword in the address bar |

Not built, on purpose: the journal (debug feedback upload), several concurrent actor
tasks with a task list, the autofill-suggestions dialog and Gmail OTP reading (both
hand the model personal data from Chrome's stores), detaching the panel into a floating
window, the OS-wide hotkey, and location. Each is listed in the README.

## 2026-10-20: Chrome 155.0.8059.85, and what the first pass missed

Re-unpacked from 155.0.8059.85: resource 18950 is 485,656 bytes against 485,658 on
.41, the same 24 feature flags, so the glic surface did not change. Reading it again
turned up two interfaces the table above left out:

| Gemini in Chrome (glic API) | Qwen before | Built 2026-10-20 |
|---|---|---|
| `AiOverlayTools.FollowLink` from a search, `PerformSearch` | results on another site refused | Search results pages (Google, Bing, DuckDuckGo, …) are put to the user like the agent's own choice; `search_web` uses the default engine |
| `ActorTaskInterruptReason.kWaitingUserClarification`, `kWaitingUserInput` | the task had to end to ask | `ask_user`: the question appears in the chat and the composer answers it; the task carries on |
| Actor mouse move and drag (`kWebDragDrop`) | no | `hover` and `drag`, trusted through the debugger (HTML5 drags intercepted and dropped the way Playwright does), page-script fallback |
| `kWaitingUserConfirmation` on a page dialog | a page with alert/confirm hung the step | Dialogs are reported in place of the observation and answered with `handle_dialog`; OK on a consequential confirm is gated like the click |
| `PlayVideo`, `PauseVideo`, `SeekToTimestamp` | seek from a cited timestamp only | `control_media` play, pause, seek, mute |
| `CloseCurrentTab`, `SwitchTab` | switch only; trusted input stayed on the first tab | `close_tab` for tabs the task opened; the debugger follows the agent to the tab it is on |
| Long actor tasks | older observations trimmed, facts lost | `note`: kept in the conversation as tool calls, which trimming never cuts |
| `TranslatePage`, `AddBookmark`, `RemoveBookmark`, `GoForward`, `ReloadPage`, `SetFullscreen` | no | not built |

Measured with `scripts/live.js` on the gauntlet branch: the real model on real public
sites. On the build before these changes, 3 of 9 hard tasks passed (hover, drag,
dialogs, frames, three-page HN research, separate tabs, a question to the user);
the model answered the hover task from memory with the wrong name and claimed to
have opened tabs it had not.

## 2026-12-06: Chrome 158.0.8127.108

Re-unpacked (`resources.pak` now holds 5,962 resources; 106 mention `glic`). The host
moved to resource 19960 and shrank to 461,291 bytes. REA 6.4.0
(`analyze-javascript-application`; `rea-agents@latest` refuses Node 24.11) gave evidence
`ev_659b409bbfa78b3804d16831d33648493554cc6c5e5b284fc70e406be63dca37`, artifact sha256
`1916d5aa…a915`: 1,340 functions, 603 distinct names, coverage partial as before.
The mojo surface was enumerated with `/([A-Z]\w+)_(\w+)_ParamsSpec/`: 19 interfaces,
`WebClientHandler` 83 methods, `AiOverlayTools` 24, `ActorHandler` 22, 25 feature flags.

| Gemini in Chrome 158 (glic API) | Qwen before | Built 2026-12-06 |
|---|---|---|
| `AiOverlayTools.GoForward`, `ReloadPage` | back only | `go_forward`, `reload` |
| `AiOverlayTools.AddBookmark`, `RemoveBookmark` | no | `bookmark` (add, or remove with `remove: true`), on the page the agent is on |
| `AiOverlayTools.AnalyzeAndManageTabs` (new in 158) | list and switch; closed only its own tabs | `group_tabs` names a tab group; `close_tab` takes a number from `list_tabs`, and a tab the task did not open is closed only after the user allows it |
| `ActorHandler.CreateActorTab`, `UpdateActorTaskStepProgress` (new) | `open_tab`, the step list | — |
| `ClickElement`, `SetText`, `SelectOption`, `Scroll`, `FindAndHighlight`, `OpenUrl`, `OpenPage(query)` | `click`, `type_text`, `select_option`, `scroll`, `find_text`, `navigate`, `search_web` | — |
| `AiOverlayTools.SetFullscreen` | no | not built |
| `AiOverlayTools.TranslatePage` | `/translate` answers in the panel | not built in place: Chrome's translate bar has no extension API |
| `GetSendTabToSelfDevices`, `SyncCookies`, `GeminiEnterpriseHandler` (sign-in tabs), `ExperimentalTriggeringClient` (`UploadEncryptedScreenshot`) | no | not built: no extension API for the first, and the rest exist to reach Google's servers |
| `ActorClient.RequestToShowCredentialSelectionDialog`, autofill and Gmail OTP dialogs | no | not built, on purpose, as before |

One bug surfaced while wiring the optional `index`: `argInt` read a missing argument as
0 (`Number('')`), so `wait` with no `ms` waited 0 ms, and `control_media seek` with no
`seconds` went to the start. A missing argument is now `null`.

## Design notes

- **Providers.** `createClient(settings)` returns `OllamaClient` or `OpenAIClient`
  (LM Studio, llama.cpp, vLLM, Jan, OpenRouter, any `/v1` server). The API key lives in
  `chrome.storage.local`, never in synced settings.
- **Connectors.** MCP over Streamable HTTP. Each enabled connector's tools join the agent's
  tools as `<connector>__<tool>`. A tool that does not declare `readOnlyHint` asks before
  it runs (bypass skips the ask). Tool output is wrapped as untrusted, like page text.
- **Apps.** An `@App` mention runs as a task that starts in a new tab on the app and is
  fenced to the app's host. Nothing new is trusted: it is the user's own session, used
  the way the user would.
- **Suggestions are questions.** Model-made suggestions come from page text, so a click
  runs them as a question, never as a task, the same rule as the right-click prompts.
- **Citations** use the CSS Custom Highlight API, so the page's DOM is not modified.
