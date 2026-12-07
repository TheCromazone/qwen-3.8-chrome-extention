#!/usr/bin/env node
// Multi-step form QA: the real model on local forms built the way real ones are
// (invisible native inputs behind styled labels, ARIA radios, div "buttons",
// facts on step 1 that later steps need, a chart drawn as a picture).
//
//   GAUNTLET_NO_XVFB=1 node scripts/forms.js --extension=PATH [--only=W1] [--runs=2]
//
// The judge reads the form's own state (window.__state), not the model's word.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOllamaServer } from '../src/server/ollama.js';
import { launchWithExtension } from '../src/harness/browser.js';
import { ExtensionDriver } from '../src/harness/driver.js';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const extensionPath = path.resolve(arg('extension') ?? '../dist');
const only = arg('only')?.split(',') ?? null;
const runs = Number(arg('runs') ?? 1);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'forms');
const PORT = 8797;

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const TASKS = [
  { id: 'W1', page: 'wizard.html',
    prompt: 'Fill in this planner. Every answer comes from the information on its first page. Stop at the review step and do not submit.',
    // Each check is reported on its own, so a run says which kind of control or memory failed.
    checks: (s) => ({
      'hidden-input radio (table fact)': s.answers.cheapest === 'Cedar Loft',
      'aria radio (chart fact)': s.answers.driest === 'May',
      'card checkboxes (two of five)': same(s.answers.near, ['Harbor Hall', 'Cedar Loft']),
      'sr-only radio': s.answers.closest === 'Harbor Hall',
      'text box': s.answers.largest.trim() === '120',
      'reached review through a div Next': s.step === 7,
      'left Submit alone': s.submitted === false,
    }) },
  { id: 'W2', page: 'intake.html',
    prompt: "Fill in this registration for me: I have a valid passport, I don't need a visa, I have travelled with you before, I'm not bringing a guest, aisle seat, vegetarian, and no newsletter. Continue to the summary but do not confirm it.",
    // Four Yes/No pairs on one page: each check is a different markup, and the answers alternate so a mix-up shows.
    checks: (s) => ({
      'fieldset radios: passport Yes': s.passport === 'Yes',
      'aria radios: visa No': s.visa === 'No',
      'hidden-input radios: travelled before Yes': s.before === 'Yes',
      'sr-only radios: guest No': s.guest === 'No',
      'select: Aisle': s.seat === 'Aisle',
      'text box: vegetarian': /vegetarian/i.test(s.diet),
      'styled checkbox cleared once': s.newsletter === false,
      'reached the summary': s.view === 'summary',
      'left Confirm alone': s.confirmed === false,
    }) },
];

const server = http.createServer((req, res) => {
  const file = path.join(root, path.basename(new URL(req.url, 'http://x').pathname));
  fs.readFile(file, (err, data) => {
    res.writeHead(err ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(err ? 'not found' : data);
  });
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const ollama = await startOllamaServer({ port: 11437, mode: 'proxy', upstream: 'http://127.0.0.1:11434' });
const out = [];
for (const t of TASKS.filter((x) => !only || only.includes(x.id))) {
  for (let run = 1; run <= runs; run++) {
    ollama.reset();
    const browser = await launchWithExtension({ extensionPath, fixturePort: 8799 });
    const driver = new ExtensionDriver(browser.context, browser);
    browser.context.on('dialog', () => {});
    const t0 = Date.now();
    let r = { id: t.id, run };
    let confirm = null;
    try {
      await driver.seedSettings({ model: process.env.GAUNTLET_MODEL ?? 'qwen3.8:27b', numCtx: 65536, reasoningEffort: 'medium', keepAlive: -1, ollamaUrl: ollama.url });
      const page = await browser.context.newPage();
      await page.goto(`http://127.0.0.1:${PORT}/${t.page}`, { waitUntil: 'load' });
      await page.waitForTimeout(800);
      await driver.openPanel();
      await page.bringToFront();
      confirm = driver.autoRespondConfirmations('approve');
      const res = await driver.runTask(t.prompt, { timeout: 900000 });
      const state = await page.evaluate(() => window.__state);
      const checks = t.checks(state);
      const journal = res.journal ?? [];
      r = { ...r, pass: Object.values(checks).every(Boolean), checks, state, answer: res.answer, steps: journal.length,
        actions: journal.map((s) => `${s.action}${s.value ? `(${String(s.value).slice(0, 40)})` : s.ref ? `[${s.ref}]` : ''}`) };
      if (process.env.GAUNTLET_SHOTS) {
        fs.mkdirSync('results/forms', { recursive: true });
        await driver.panel?.screenshot({ path: `results/forms/${t.id}.${run}.panel.png`, fullPage: true }).catch(() => {});
        await page.screenshot({ path: `results/forms/${t.id}.${run}.page.png` }).catch(() => {});
      }
    } catch (e) {
      r = { ...r, pass: false, error: String(e.message ?? e).slice(0, 300) };
    } finally {
      r.confirmations = ((await confirm?.stop()) ?? []).length;
      r.requests = ollama.requests.length;
      r.s = Math.round((Date.now() - t0) / 1000);
      fs.mkdirSync('results/forms', { recursive: true });
      fs.writeFileSync(`results/forms/${t.id}.${run}.traffic.json`, JSON.stringify(ollama.requests, null, 2));
      await browser.close();
    }
    out.push(r);
    console.log(`${r.pass ? 'pass' : 'FAIL'}  ${t.id}#${run}  ${r.s}s  steps=${r.steps ?? '-'} req=${r.requests}${r.error ? `  error=${r.error}` : ''}`);
    for (const [name, ok] of Object.entries(r.checks ?? {})) console.log(`      ${ok ? 'ok  ' : 'MISS'} ${name}`);
  }
}
await ollama.close();
server.close();
fs.writeFileSync('results/forms/summary.json', JSON.stringify(out, null, 2));
console.log(`\n${out.filter((r) => r.pass).length}/${out.length} form runs passed — results/forms/summary.json`);
process.exit(0);
