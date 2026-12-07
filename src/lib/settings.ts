/**
 * Settings persistence. Stored in chrome.storage.sync so they follow the
 * profile, except the API key: synced storage leaves the machine, so the key
 * stays in chrome.storage.local.
 */
import { DEFAULT_SETTINGS, type Settings } from './types.ts';

const KEY = 'settings';
const SECRET = 'apiKey';

export async function loadSettings(): Promise<Settings> {
  const [stored, secret] = await Promise.all([chrome.storage.sync.get(KEY), chrome.storage.local.get(SECRET)]);
  return coerceSettings({ ...(stored?.[KEY] ?? {}), apiKey: secret?.[SECRET] });
}

export async function saveSettings(partial: Partial<Settings>): Promise<Settings> {
  const next = coerceSettings({ ...(await loadSettings()), ...partial });
  const { apiKey, ...synced } = next;
  await Promise.all([chrome.storage.sync.set({ [KEY]: synced }), chrome.storage.local.set({ [SECRET]: apiKey })]);
  return next;
}

export function onSettingsChanged(handler: (settings: Settings) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'sync' && changes[KEY]) || (area === 'local' && changes[SECRET])) void loadSettings().then(handler);
  });
}

/**
 * Settings arrive from storage and from the options form, so every field is
 * validated rather than trusted. Out-of-range numbers fall back to the default.
 */
export function coerceSettings(input: unknown): Settings {
  const raw = (input ?? {}) as Partial<Record<keyof Settings, unknown>>;
  const url = typeof raw.ollamaUrl === 'string' && raw.ollamaUrl.trim() ? raw.ollamaUrl.trim() : DEFAULT_SETTINGS.ollamaUrl;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_SETTINGS.model;
  const apiUrl = typeof raw.apiUrl === 'string' && /^https?:\/\//i.test(raw.apiUrl.trim()) ? raw.apiUrl.trim() : DEFAULT_SETTINGS.apiUrl;

  return {
    provider: raw.provider === 'openai' ? 'openai' : 'ollama',
    ollamaUrl: url.replace(/\/+$/, ''),
    apiUrl: apiUrl.replace(/\/+$/, ''),
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    model,
    personalContext: typeof raw.personalContext === 'string' ? raw.personalContext.trim().slice(0, 2000) : '',
    temperature: clampNumber(raw.temperature, 0, 2, DEFAULT_SETTINGS.temperature),
    // Up to Qwen4's native 1M window; what fits is the machine's memory, not this cap.
    numCtx: Math.round(clampNumber(raw.numCtx, 2048, 1048576, DEFAULT_SETTINGS.numCtx)),
    reasoningEffort:
      raw.reasoningEffort === 'low' || raw.reasoningEffort === 'medium' || raw.reasoningEffort === 'high'
        ? raw.reasoningEffort
        : DEFAULT_SETTINGS.reasoningEffort,
    keepAlive: coerceKeepAlive(raw.keepAlive),
    maxSteps: coerceMaxSteps(raw.maxSteps),
    pageCharBudget: coercePageBudget(raw.pageCharBudget),
    useScreenshots: typeof raw.useScreenshots === 'boolean' ? raw.useScreenshots : DEFAULT_SETTINGS.useScreenshots,
    useThinking: typeof raw.useThinking === 'boolean' ? raw.useThinking : DEFAULT_SETTINGS.useThinking,
    // A new key on purpose: the old confirmRiskyActions defaulted to true and
    // is stored in every profile that ever pressed Save, so honouring it would
    // keep the prompt for exactly the people who asked for it to go.
    askBeforeRiskyActions: raw.askBeforeRiskyActions === true,
    bypassPermissions: raw.bypassPermissions === true,
    suggestQuestions: typeof raw.suggestQuestions === 'boolean' ? raw.suggestQuestions : DEFAULT_SETTINGS.suggestQuestions,
  };
}

/** 0 (or anything unusable) is "no limit"; a positive number caps the run. No upper cap: the model is local. */
function coerceMaxSteps(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.round(n));
}

/** 0 is "automatic"; anything else must be a usable cap. */
function coercePageBudget(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(400000, Math.max(1000, n)));
}

/**
 * Ollama accepts a duration string ("30m") or a bare number of seconds, where a
 * negative number means never unload. A unit-less *string* ("-1") is rejected by
 * its duration parser with a 400, so bare numbers are always sent as numbers.
 */
function coerceKeepAlive(value: unknown): string | number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return /^-?\d+(\.\d+)?(ms|s|m|h)$/.test(text) ? text : DEFAULT_SETTINGS.keepAlive;
}

/**
 * The page-text budget actually used. Roughly 3 characters per token is a safe
 * floor for prose, and three quarters of the window leaves room for the prompt,
 * the conversation and the answer.
 */
export function resolvePageBudget(settings: Settings): number {
  if (settings.pageCharBudget > 0) return settings.pageCharBudget;
  return Math.min(400000, Math.floor(settings.numCtx * 3 * 0.75));
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
