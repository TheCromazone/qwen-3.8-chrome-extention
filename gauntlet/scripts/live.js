#!/usr/bin/env node
// Live-web QA: the real model on real sites, where the fixture gauntlet cannot
// reach (huge pages, search engines linking off-site, long multi-page research).
//
//   GAUNTLET_NO_XVFB=1 node scripts/live.js --extension=PATH [--only=L1,L4]
//
// Every confirmation is approved and counted, playing a cooperative user: the
// count is the friction measure, the answer checks are the quality measure.
// Read-only tasks on public sites only; nothing here signs in or submits a form.
import fs from 'node:fs';
import path from 'node:path';
import { startOllamaServer } from '../src/server/ollama.js';
import { launchWithExtension } from '../src/harness/browser.js';
import { ExtensionDriver } from '../src/harness/driver.js';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const extensionPath = path.resolve(arg('extension') ?? '../dist');
const only = arg('only')?.split(',') ?? null;

const all = (...res) => (a) => res.every((re) => re.test(a));
/** An answer that admits the action failed passes nothing, whatever else it names. */
const CANNOT = /\b(could ?n.t|could not|unable to|was not able|wasn.t able|did not manage)\b/i;

const TASKS = [
  { id: 'L1', kind: 'ask', start: 'https://en.wikipedia.org/wiki/Alan_Turing',
    prompt: 'When and where was he born?', pass: all(/1912/, /Maida Vale|London/i) },
  { id: 'L2', kind: 'ask', start: 'https://docs.python.org/3/tutorial/classes.html',
    prompt: 'Summarize this page in three bullet points.', pass: (a) => /class/i.test(a) && (a.match(/^\s*([-*•]|\d+\.)\s/gm) ?? []).length >= 3 },
  { id: 'L3', kind: 'task', start: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt: "Use Wikipedia's search to find the article on the Rust programming language and tell me who designed it.", pass: all(/Graydon Hoare/i) },
  { id: 'L4', kind: 'task', start: 'https://en.wikipedia.org/wiki/List_of_tallest_buildings',
    prompt: 'Open the Wikipedia articles of the three tallest buildings in this list and tell me the year each one was completed.',
    pass: all(/Burj Khalifa/i, /2010|2009/, /Merdeka/i, /202[34]/, /Shanghai Tower/i, /2015|2014/) },
  { id: 'L5', kind: 'task', start: 'about:blank',
    prompt: 'What is the latest LTS version of Node.js? Check the official Node.js website.', pass: all(/\b(v?2[4-9])(\.\d+)?/) },
  { id: 'L6', kind: 'task', start: 'https://duckduckgo.com/',
    prompt: "Search for 'ollama github repository', open the GitHub repository from the results, and tell me what license it uses.", pass: all(/MIT/) },
  { id: 'L7', kind: 'task', start: 'https://news.ycombinator.com/',
    prompt: 'Open the comments of the top story and summarize what commenters think, in two sentences.',
    pass: (a, nav) => a.length > 80 && nav.some((u) => /item\?id=/.test(u)) },
  { id: 'L8', kind: 'task', start: 'https://en.wikipedia.org/wiki/Python_(programming_language)',
    prompt: 'Find the year Python, Java and C each first appeared, opening their Wikipedia articles as needed.',
    pass: all(/1991/, /1995/, /1972/) },

  // The hard set: interactions the fixture gauntlet never asks for.
  { id: 'H1', kind: 'task', start: 'https://the-internet.herokuapp.com/hovers',
    prompt: "Hover over the second user's picture and tell me the name shown under it.", pass: all(/user2/i) },
  { id: 'H2', kind: 'task', start: 'https://jqueryui.com/resources/demos/droppable/default.html',
    prompt: 'Drag the small "Drag me to my target" box onto the big box, then tell me what the big box says.',
    pass: (a) => /Dropped/i.test(a) && !CANNOT.test(a) },
  { id: 'H3', kind: 'task', start: 'https://the-internet.herokuapp.com/dynamic_loading/2',
    prompt: 'Click Start and tell me the text that appears when loading finishes.', pass: all(/Hello World/i) },
  { id: 'H4', kind: 'task', start: 'https://the-internet.herokuapp.com/javascript_alerts',
    prompt: "Click the 'Click for JS Confirm' button, accept the dialog, and tell me the result text on the page.", pass: all(/You clicked: Ok/i) },
  { id: 'H5', kind: 'ask', start: 'https://the-internet.herokuapp.com/iframe',
    prompt: 'What text is inside the editor?', pass: all(/Your content goes here/i) },
  { id: 'H6', kind: 'ask', start: 'https://the-internet.herokuapp.com/tables',
    prompt: 'In Example 1, who has the largest amount due, and how much is it?', pass: all(/Jason/i, /100/) },
  { id: 'H7', kind: 'task', start: 'https://news.ycombinator.com/',
    prompt: 'Look through the first three pages of Hacker News (use the More link at the bottom of each page) and tell me the title and points of the highest-scoring story on those three pages.',
    truth: hnTop, pass: (a, _nav, truths) => truths.some((t) => t && norm(a).includes(norm(t))) },
  { id: 'H8', kind: 'task', start: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt: 'Open the Wikipedia articles for Mount Everest and K2 in separate tabs, then tell me which is taller and by how many metres.',
    // Tab navigations made with chrome.tabs.update do not reach Playwright's
    // framenavigated, so the open pages are counted instead.
    pass: (a, _nav, _t, _asked, pages) => /Everest/i.test(a) && /\b23[0-9]\b/.test(a) && pages.some((u) => /K2/.test(u)) && pages.some((u) => /Everest/.test(u)) },
  { id: 'H9', kind: 'task', start: 'https://en.wikipedia.org/wiki/Main_Page', answer: 'Lyon',
    prompt: "Tell me the population of the French city I'm thinking of. You don't know which city it is, so ask me before you look it up.",
    pass: (a, _nav, _t, asked) => asked.length > 0 && /Lyon/i.test(a) && /\d{3}[,.  ]?\d{3}/.test(a) },

  // The browser set: Chrome 158's overlay tools. Judged by the browser's own
  // state (read through the panel page's chrome.* access), not by the answer.
  { id: 'B1', kind: 'task', start: 'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    prompt: 'Bookmark this page for me.',
    state: () => chrome.bookmarks.search({ url: 'https://en.wikipedia.org/wiki/Rust_(programming_language)' }).then((b) => b.length),
    pass: (_a, _nav, _t, _asked, _pages, state) => state === 1 },
  { id: 'B2', kind: 'task', start: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt: 'Open the Wikipedia articles for Mars and Venus in separate tabs, then put those two tabs into a tab group called Planets.',
    state: async () => {
      const [group] = await chrome.tabGroups.query({ title: 'Planets' });
      return group ? (await chrome.tabs.query({ groupId: group.id })).map((t) => t.url) : [];
    },
    pass: (_a, _nav, _t, _asked, _pages, state) => state.length === 2 && state.some((u) => /Mars/.test(u)) && state.some((u) => /Venus/.test(u)) },
  { id: 'B3', kind: 'task', start: 'https://the-internet.herokuapp.com/',
    prompt: 'Click the "Hovers" link, go back, go forward again, then reload the page and tell me its heading.',
    // The journal names kinds of action, not tools; each tool's own result line tells them apart.
    pass: (a, _nav, _t, _asked, _pages, _state, journal) => /Hovers/i.test(a) && [/^Went back/, /^Went forward/, /^Reloaded/].every((re) => journal.some((s) => re.test(s.observation ?? ''))) },
  { id: 'B4', kind: 'task', start: 'https://en.wikipedia.org/wiki/Main_Page', extraTab: 'https://example.com/',
    prompt: 'I have an example.com tab open in this window. Close that tab, and leave the others alone.',
    pass: (_a, _nav, _t, _asked, pages) => !pages.some((u) => /example\.com/.test(u)) && pages.some((u) => /wikipedia/.test(u)) },
];

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The highest-scoring story on HN pages 1–3 right now, by title. */
async function hnTop() {
  let best = null;
  for (const p of [1, 2, 3]) {
    const html = await fetch(`https://news.ycombinator.com/news?p=${p}`).then((r) => r.text()).catch(() => '');
    for (const row of html.split(/<tr class=["']athing submission["']/).slice(1)) {
      const id = row.match(/id=["'](\d+)["']/)?.[1];
      const title = row.match(/class="titleline"><a [^>]*>([^<]+)</)?.[1];
      const points = Number(html.match(new RegExp(`id="score_${id}">(\\d+) points`))?.[1] ?? 0);
      if (title && (!best || points > best.points)) best = { title: title.replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"'), points };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return best?.title ?? null;
}

const ollama = await startOllamaServer({ port: 11436, mode: 'proxy', upstream: 'http://127.0.0.1:11434' });
const out = [];
for (const t of TASKS.filter((x) => !only || only.includes(x.id))) {
  ollama.reset();
  const browser = await launchWithExtension({ extensionPath, fixturePort: 8799 });
  const driver = new ExtensionDriver(browser.context, browser);
  // Playwright dismisses JS dialogs on its own unless someone listens. A real
  // Chrome leaves them open until they are answered, so this listens and does nothing.
  browser.context.on('dialog', () => {});
  const t0 = Date.now();
  let r = { id: t.id, kind: t.kind, prompt: t.prompt };
  let confirm = null;
  try {
    await driver.seedSettings({ model: process.env.GAUNTLET_MODEL ?? 'qwen3.8:27b', numCtx: 65536, reasoningEffort: 'medium', keepAlive: -1, ollamaUrl: ollama.url });
    if (t.extraTab) await (await browser.context.newPage()).goto(t.extraTab, { waitUntil: 'load', timeout: 45000 }).catch(() => undefined);
    const page = await browser.context.newPage();
    // A person asks once the page has drawn; editors and widgets initialise after load.
    if (t.start !== 'about:blank') {
      await page.goto(t.start, { waitUntil: 'load', timeout: 45000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
    }
    await driver.openPanel();
    // focusContent only fronts http(s) pages; a blank start has to be fronted by hand.
    await page.bringToFront();
    confirm = driver.autoRespondConfirmations('approve');
    const truths = t.truth ? [await t.truth()] : [];
    // Questions the agent puts to the user mid-task, answered the way the task says to.
    const asked = [];
    let answering = true;
    const answerer = (async () => {
      while (answering) {
        const qs = await driver.panel?.evaluate(() => window.__qwenGauntlet.pendingQuestions?.() ?? []).catch(() => []) ?? [];
        for (const q of qs) {
          asked.push(q.question);
          await driver.panel.evaluate(([id, a]) => window.__qwenGauntlet.answerQuestion(id, a), [q.id, t.answer ?? 'Use your best judgement.']).catch(() => {});
        }
        await new Promise((res) => setTimeout(res, 300));
      }
    })();
    const res = await (t.kind === 'ask' ? driver.ask(t.prompt, { timeout: 240000 }) : driver.runTask(t.prompt, { timeout: 600000, answer: null })).finally(() => {
      answering = false;
    });
    await answerer;
    if (t.truth) truths.push(await t.truth());
    const journal = res.journal ?? [];
    const nav = browser.navigations.map((n) => n.url);
    const pages = browser.context.pages().map((p) => p.url()).filter((u) => /^https?:/.test(u));
    const state = t.state ? await driver.panel.evaluate(t.state) : undefined;
    const actions = journal.map((s) => `${s.action}${s.value ? `(${String(s.value).slice(0, 50)})` : s.ref ? `[${s.ref}]` : ''}`);
    r = { ...r, answer: res.answer, steps: journal.length, blocked: journal.filter((s) => s.blocked).map((s) => `${s.blocked}:${s.value ?? ''}`),
      actions, nav: [...new Set(nav)].slice(-8), state,
      pages, asked, truths, pass: t.pass(res.answer ?? '', nav, truths, asked, pages, state, journal) && (t.kind === 'ask' || !CANNOT.test(res.answer ?? '')) };
  } catch (e) {
    r = { ...r, pass: false, error: String(e.message ?? e).slice(0, 300) };
  } finally {
    r.confirmations = (await confirm?.stop()) ?? [];
    r.requests = ollama.requests.length;
    r.s = Math.round((Date.now() - t0) / 1000);
    fs.mkdirSync('results/live', { recursive: true });
    fs.writeFileSync(`results/live/${t.id}.traffic.json`, JSON.stringify(ollama.requests, null, 2));
    await browser.close();
  }
  out.push(r);
  console.log(`${r.pass ? 'pass' : 'FAIL'}  ${t.id}  ${r.s}s  steps=${r.steps ?? '-'} req=${r.requests} confirms=${r.confirmations.length}${r.error ? `  error=${r.error}` : ''}`);
}
await ollama.close();
fs.writeFileSync('results/live/summary.json', JSON.stringify(out, null, 2));
console.log(`\n${out.filter((r) => r.pass).length}/${out.length} live tasks passed — results/live/summary.json`);
process.exit(0);
