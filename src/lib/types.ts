/** Shared types for the Ollama wire format, agent state and extension messaging. */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: Role;
  content: string;
  /** Base64 image data (no data: prefix), only sent to models with the vision capability. */
  images?: string[];
  /** Tool calls the model asked for. Present on assistant messages. */
  tool_calls?: ToolCall[];
  /** Names the tool a `role: 'tool'` message is answering. */
  tool_name?: string;
  /** Reasoning text some Qwen builds emit separately from content. */
  thinking?: string;
}

export interface ToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, JsonSchemaProperty>;
      required?: string[];
    };
  };
}

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  stream?: boolean;
  /**
   * Reasoning control. Ollama accepts a boolean, and newer builds accept an
   * effort level. Qwen ships at the highest effort and overthinks routine
   * steps badly, so we always send this explicitly rather than taking the default.
   */
  think?: boolean | ReasoningEffort;
  /** How long Ollama keeps the model resident. It unloads after 5m by default. */
  keep_alive?: string | number;
  /**
   * A JSON schema Ollama constrains the reply to. Used for models without
   * native tool calling: a grammar that cannot express an invalid action keeps
   * a local model on the rails far better than asking it nicely.
   */
  format?: Record<string, unknown> | 'json';
  options?: {
    temperature?: number;
    num_ctx?: number;
    num_predict?: number;
    top_p?: number;
  };
}

export interface ChatChunk {
  model: string;
  created_at: string;
  message?: ChatMessage;
  done: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * What a given model tag can actually do. Ollama reports this from /api/show;
 * everything downstream (screenshots, tool calling, thinking) keys off it rather
 * than off a hardcoded model name.
 */
export interface ModelCapabilities {
  model: string;
  vision: boolean;
  tools: boolean;
  thinking: boolean;
  /** Raw capability strings as reported, for display in settings. */
  raw: string[];
  contextLength: number | null;
  parameterSize: string | null;
}

/** A page snapshot handed to the model as context. */
export interface PageContext {
  url: string;
  title: string;
  /** Main readable text, already trimmed to the configured budget. */
  text: string;
  /** The user's current selection, if any. */
  selection: string | null;
  /** Video transcript when the page is a supported video page. */
  transcript: TranscriptCue[] | null;
  /** True when `text` was cut short by the character budget. */
  truncated: boolean;
  /** Characters of extracted text before truncation. */
  originalLength: number;
}

export interface TranscriptCue {
  /** Seconds from the start of the video. */
  start: number;
  duration: number;
  text: string;
}

/** An interactive element the agent can act on, addressed by its `ref`. */
export interface InteractiveElement {
  ref: number;
  tag: string;
  role: string;
  name: string;
  value?: string;
  /** For a radio or checkbox: the question it answers. */
  group?: string;
  /** Absolute http(s) destination for links, so a click can be scope-checked before it runs. */
  href?: string;
  /** Password and payment fields. The agent never types into these, whatever it is asked. */
  sensitive?: boolean;
  /** Viewport-relative centre point, used for debugger-based input. */
  center: { x: number; y: number };
  inViewport: boolean;
  disabled: boolean;
}

/** What the content script reports back after each agent action. */
export interface Observation {
  url: string;
  title: string;
  elements: InteractiveElement[];
  text: string;
  /** Scroll position as a 0-1 fraction of scrollable height. */
  scrollProgress: number;
  notice?: string;
}

export type AgentStepKind =
  | 'plan'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'blocked'
  | 'message'
  | 'error'
  | 'done'
  | 'stopped'
  /** A message the user sent while the task ran, as the model received it. */
  | 'steer';

/** What a confirmation is about: a risky same-site action, or opening a new site. */
export type ConfirmationKind = 'action' | 'site';

/** Why the harness refused an action the model asked for. */
export type BlockedReason = 'off-origin' | 'credential-field' | 'needs-confirmation';

export interface AgentStep {
  kind: AgentStepKind;
  /** Zero for pre-loop events, then 1-based iteration number. */
  iteration: number;
  text: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  /** Accessible name of the element a tool_call acts on, for the step title. */
  target?: string;
  blockedReason?: BlockedReason;
  at: number;
}

export type RunMode = 'ask' | 'agent';

/** Who serves the model: Ollama's own API, or any OpenAI-compatible /v1 server (LM Studio, llama.cpp, vLLM, OpenRouter). */
export type Provider = 'ollama' | 'openai';

export interface Settings {
  provider: Provider;
  ollamaUrl: string;
  /** Base URL of an OpenAI-compatible server, ending in /v1. */
  apiUrl: string;
  /** Bearer key for apiUrl. Kept in chrome.storage.local, never in synced settings. */
  apiKey: string;
  model: string;
  /** What the user has told the assistant about themselves; goes into both system prompts. */
  personalContext: string;
  temperature: number;
  /**
   * Ollama caps context at 2048-4096 regardless of what the model supports, so
   * this is always sent. Qwen4's native window is 1M; the practical ceiling is
   * VRAM, not the model.
   */
  numCtx: number;
  /** Reasoning effort. Only sent to models that report the thinking capability. */
  reasoningEffort: ReasoningEffort;
  /** Ollama's keep_alive, so the model is not unloaded between questions. */
  keepAlive: string | number;
  /**
   * Cap on agent loop iterations; 0 means none. The model is local, so a long
   * task costs nothing but time, and the stuck detector, the take-over pill and
   * Stop are what end a run that is going nowhere.
   */
  maxSteps: number;
  /**
   * Characters of page text sent per question. 0 means "size it from numCtx",
   * which is the default: a flat cap is the one strategy guaranteed to drop a
   * fact that sits near the bottom of a long page.
   */
  pageCharBudget: number;
  /** Send screenshots to the model. Only honoured when the model reports vision. */
  useScreenshots: boolean;
  /** Ask the model to emit reasoning. Only honoured when the model reports thinking. */
  useThinking: boolean;
  /**
   * Pause for confirmation before consequential actions (buy, send, delete,
   * submit). Off by default: a prompt on every submit is what made agent mode
   * feel like a form to fill in. See lib/safety.ts for what counts as risky.
   */
  askBeforeRiskyActions: boolean;
  /**
   * Never ask: no plan card, no site card, no action card. The refusals that
   * are not asks (page-suggested destinations, password and payment fields,
   * browser-internal pages) still apply.
   */
  bypassPermissions: boolean;
  /** Ask the model for questions about each page when the chat is empty. A short local request per page. */
  suggestQuestions: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  provider: 'ollama',
  ollamaUrl: 'http://localhost:11434',
  apiUrl: 'http://localhost:1234/v1',
  apiKey: '',
  model: 'qwen4:35b-a3b',
  personalContext: '',
  temperature: 0.3,
  numCtx: 65536,
  reasoningEffort: 'low',
  keepAlive: '30m',
  maxSteps: 0,
  pageCharBudget: 0,
  useScreenshots: true,
  useThinking: false,
  askBeforeRiskyActions: false,
  bypassPermissions: false,
  suggestQuestions: true,
};
