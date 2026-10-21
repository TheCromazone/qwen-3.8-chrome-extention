/** Settings page. Reads and writes the same validated shape the runtime uses, plus skills and connectors. */
import { createClient } from '../lib/client.ts';
import { loadConnectors, loadToolset, parseHeaders, saveConnectors, type Connector } from '../lib/mcp.ts';
import { coerceSettings, loadSettings, saveSettings } from '../lib/settings.ts';
import { DEFAULT_SKILLS, commandOf, loadSkills, saveSkills, type Skill } from '../lib/skills.ts';
import { DEFAULT_SETTINGS, type Provider, type ReasoningEffort, type Settings } from '../lib/types.ts';

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const fields = {
  provider: el<HTMLSelectElement>('provider'),
  ollamaUrl: el<HTMLInputElement>('ollamaUrl'),
  apiUrl: el<HTMLInputElement>('apiUrl'),
  apiKey: el<HTMLInputElement>('apiKey'),
  model: el<HTMLInputElement>('model'),
  personalContext: el<HTMLTextAreaElement>('personalContext'),
  numCtx: el<HTMLInputElement>('numCtx'),
  reasoningEffort: el<HTMLSelectElement>('reasoningEffort'),
  temperature: el<HTMLInputElement>('temperature'),
  keepAlive: el<HTMLInputElement>('keepAlive'),
  pageCharBudget: el<HTMLInputElement>('pageCharBudget'),
  maxSteps: el<HTMLInputElement>('maxSteps'),
  useScreenshots: el<HTMLInputElement>('useScreenshots'),
  useThinking: el<HTMLInputElement>('useThinking'),
  suggestQuestions: el<HTMLInputElement>('suggestQuestions'),
  askBeforeRiskyActions: el<HTMLInputElement>('askBeforeRiskyActions'),
  bypassPermissions: el<HTMLInputElement>('bypassPermissions'),
};

const modelOptions = el<HTMLDataListElement>('model-options');
const probe = el<HTMLSpanElement>('probe');
const saved = el<HTMLSpanElement>('saved');
const visionHint = el<HTMLParagraphElement>('vision-hint');

function showProviderFields(): void {
  const openai = fields.provider.value === 'openai';
  el('ollama-fields').hidden = openai;
  el('openai-fields').hidden = !openai;
}
fields.provider.addEventListener('change', showProviderFields);

function render(settings: Settings): void {
  fields.provider.value = settings.provider;
  fields.ollamaUrl.value = settings.ollamaUrl;
  fields.apiUrl.value = settings.apiUrl;
  fields.apiKey.value = settings.apiKey;
  fields.model.value = settings.model;
  fields.personalContext.value = settings.personalContext;
  fields.numCtx.value = String(settings.numCtx);
  fields.reasoningEffort.value = settings.reasoningEffort;
  fields.temperature.value = String(settings.temperature);
  fields.keepAlive.value = String(settings.keepAlive);
  fields.pageCharBudget.value = String(settings.pageCharBudget);
  fields.maxSteps.value = String(settings.maxSteps);
  fields.useScreenshots.checked = settings.useScreenshots;
  fields.useThinking.checked = settings.useThinking;
  fields.suggestQuestions.checked = settings.suggestQuestions;
  fields.askBeforeRiskyActions.checked = settings.askBeforeRiskyActions;
  fields.bypassPermissions.checked = settings.bypassPermissions;
  showProviderFields();
}

function collect(): Settings {
  return coerceSettings({
    provider: fields.provider.value as Provider,
    ollamaUrl: fields.ollamaUrl.value,
    apiUrl: fields.apiUrl.value,
    apiKey: fields.apiKey.value,
    model: fields.model.value,
    personalContext: fields.personalContext.value,
    numCtx: Number(fields.numCtx.value),
    reasoningEffort: fields.reasoningEffort.value as ReasoningEffort,
    temperature: Number(fields.temperature.value),
    keepAlive: fields.keepAlive.value,
    pageCharBudget: Number(fields.pageCharBudget.value),
    maxSteps: Number(fields.maxSteps.value),
    useScreenshots: fields.useScreenshots.checked,
    useThinking: fields.useThinking.checked,
    suggestQuestions: fields.suggestQuestions.checked,
    askBeforeRiskyActions: fields.askBeforeRiskyActions.checked,
    bypassPermissions: fields.bypassPermissions.checked,
  });
}

function setProbe(text: string, state: 'ok' | 'error' | 'neutral'): void {
  probe.textContent = text;
  probe.classList.toggle('is-ok', state === 'ok');
  probe.classList.toggle('is-error', state === 'error');
}

/** Checks the server is reachable, lists its models, and reports what this one can do. */
async function testConnection(): Promise<void> {
  const settings = collect();
  setProbe('Checking…', 'neutral');
  const client = createClient(settings);

  try {
    const models = await client.listModels();
    modelOptions.replaceChildren(
      ...models.map((model) => {
        const option = document.createElement('option');
        option.value = model.name;
        return option;
      }),
    );

    if (!models.some((m) => m.name === settings.model)) {
      setProbe(
        settings.provider === 'ollama'
          ? `Connected, but "${settings.model}" is not pulled. Run: ollama pull ${settings.model}`
          : `Connected, but the server does not list "${settings.model}". Pick one of its ${models.length} models.`,
        'error',
      );
      return;
    }

    const capabilities = await client.capabilities(settings.model);
    const can = [
      capabilities.vision ? 'images' : null,
      capabilities.tools ? 'tool calling' : null,
      capabilities.thinking ? 'thinking' : null,
    ].filter(Boolean);

    visionHint.textContent =
      settings.provider === 'openai'
        ? 'This server does not say whether the model can see; screenshots are sent when this is on.'
        : capabilities.vision
          ? 'This model reports image support, so screenshots will be used when they help.'
          : 'This model does not report image support, so screenshots stay off whatever this is set to.';

    const context = capabilities.contextLength
      ? `, ${capabilities.contextLength.toLocaleString()} token context`
      : '';
    setProbe(
      `${capabilities.model}${capabilities.parameterSize ? ` (${capabilities.parameterSize})` : ''}${context} — ` +
        `${settings.provider === 'openai' ? 'OpenAI-compatible server' : can.length ? can.join(', ') : 'text only'}`,
      'ok',
    );
  } catch (error) {
    setProbe(error instanceof Error ? error.message : String(error), 'error');
  }
}

/* ------------------------------------------------------------------ skills */

let skills: Skill[] = await loadSkills();

function input(value: string, attrs: Record<string, string> = {}): HTMLInputElement {
  const node = document.createElement('input');
  node.type = 'text';
  node.value = value;
  for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, val);
  return node;
}

function button(label: string, onClick: () => void, className = ''): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  if (className) node.className = className;
  node.addEventListener('click', onClick);
  return node;
}

function renderSkills(): void {
  el('skill-list').replaceChildren(
    ...skills.map((skill, index) => {
      const item = document.createElement('div');
      item.className = 'item';
      const head = document.createElement('div');
      head.className = 'item-head';
      const icon = input(skill.icon, { class: 'icon', 'aria-label': 'Icon', maxlength: '4' });
      const name = input(skill.name, { 'aria-label': 'Name' });
      const command = document.createElement('code');
      command.textContent = `/${commandOf(skill)}`;
      icon.addEventListener('input', () => (skills[index] = { ...skills[index]!, icon: icon.value.trim() || '✦' }));
      name.addEventListener('input', () => {
        skills[index] = { ...skills[index]!, name: name.value };
        command.textContent = `/${commandOf(skills[index]!)}`;
      });
      head.append(icon, name, command, button('Remove', () => ((skills = skills.filter((_, i) => i !== index)), renderSkills()), 'danger'));
      const label = document.createElement('label');
      label.textContent = 'Prompt';
      const prompt = document.createElement('textarea');
      prompt.rows = 2;
      prompt.value = skill.prompt;
      prompt.setAttribute('aria-label', `Prompt for ${skill.name}`);
      prompt.addEventListener('input', () => (skills[index] = { ...skills[index]!, prompt: prompt.value }));
      label.append(prompt);
      item.append(head, label);
      return item;
    }),
  );
}

el('add-skill').addEventListener('click', () => {
  skills = [...skills, { id: `s${Date.now().toString(36)}`, name: 'New skill', icon: '✦', prompt: '' }];
  renderSkills();
  el('skill-list').lastElementChild?.querySelector<HTMLInputElement>('input:not(.icon)')?.select();
});
el('reset-skills').addEventListener('click', () => {
  skills = DEFAULT_SKILLS.map((s) => ({ ...s }));
  renderSkills();
});

/* -------------------------------------------------------------- connectors */

let connectors: Connector[] = await loadConnectors();

function headerText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

function renderConnectors(): void {
  el('connector-list').replaceChildren(
    ...connectors.map((connector, index) => {
      const update = (patch: Partial<Connector>) => (connectors[index] = { ...connectors[index]!, ...patch });
      const item = document.createElement('div');
      item.className = 'item';
      const head = document.createElement('div');
      head.className = 'item-head';
      const enabled = document.createElement('input');
      enabled.type = 'checkbox';
      enabled.checked = connector.enabled;
      enabled.setAttribute('aria-label', 'Enabled');
      enabled.addEventListener('change', () => update({ enabled: enabled.checked }));
      const name = input(connector.name, { 'aria-label': 'Name', placeholder: 'Notion' });
      name.addEventListener('input', () => update({ name: name.value.trim() }));
      head.append(enabled, name, button('Remove', () => ((connectors = connectors.filter((_, i) => i !== index)), renderConnectors()), 'danger'));

      const urlLabel = document.createElement('label');
      urlLabel.textContent = 'Server URL';
      const url = input(connector.url, { type: 'url', placeholder: 'http://localhost:3000/mcp', spellcheck: 'false' });
      url.type = 'url';
      url.addEventListener('input', () => update({ url: url.value.trim() }));
      urlLabel.append(url);

      const headersLabel = document.createElement('label');
      headersLabel.textContent = 'Headers';
      const headers = document.createElement('textarea');
      headers.rows = 2;
      headers.spellcheck = false;
      headers.placeholder = 'Authorization: Bearer …';
      headers.value = headerText(connector.headers);
      headers.addEventListener('input', () => update({ headers: parseHeaders(headers.value) }));
      headersLabel.append(headers);

      const row = document.createElement('div');
      row.className = 'row';
      const result = document.createElement('span');
      result.className = 'probe';
      row.append(
        button('Test', async () => {
          result.textContent = 'Connecting…';
          result.className = 'probe';
          const toolset = await loadToolset([{ ...connectors[index]!, enabled: true }]).catch((error: unknown) => ({ tools: [], errors: [String(error)] }));
          const ok = !toolset.errors.length;
          result.className = `probe ${ok ? 'is-ok' : 'is-error'}`;
          result.textContent = ok
            ? `${toolset.tools.length} tool${toolset.tools.length === 1 ? '' : 's'}: ${toolset.tools.map((t) => t.function.name.split('__')[1]).slice(0, 8).join(', ')}${toolset.tools.length > 8 ? '…' : ''}`
            : toolset.errors.join('; ');
        }),
        result,
      );
      item.append(head, urlLabel, headersLabel, row);
      return item;
    }),
  );
}

el('add-connector').addEventListener('click', () => {
  connectors = [...connectors, { id: `m${Date.now().toString(36)}`, name: '', url: '', headers: {}, enabled: true }];
  renderConnectors();
  el('connector-list').lastElementChild?.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.focus();
});

/* -------------------------------------------------------------------- save */

el<HTMLButtonElement>('save').addEventListener('click', async () => {
  const settings = await saveSettings(collect());
  skills = skills.filter((s) => s.name.trim() && s.prompt.trim());
  await saveSkills(skills);
  const before = connectors.length;
  await saveConnectors(connectors);
  connectors = await loadConnectors(); // what survived validation
  const dropped = connectors.length < before;
  render(settings); // show the validated values, not the raw input
  renderSkills();
  renderConnectors();
  saved.textContent = dropped ? 'Saved. A connector without a name or an http(s) URL was not kept.' : 'Saved.';
  saved.classList.add('is-ok');
  setTimeout(() => {
    saved.textContent = '';
    saved.classList.remove('is-ok');
  }, 2500);
});

el<HTMLButtonElement>('reset').addEventListener('click', () => render(DEFAULT_SETTINGS));
el<HTMLButtonElement>('test').addEventListener('click', () => void testConnection());

render(await loadSettings());
renderSkills();
renderConnectors();
if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
void testConnection();
