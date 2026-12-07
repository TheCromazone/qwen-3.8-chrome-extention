/** Picks the model server for the current settings. Both clients speak Ollama's request and chunk shapes. */
import { OllamaClient } from './ollama.ts';
import { OpenAIClient } from './openai.ts';
import type { Settings } from './types.ts';

export type ModelClient = Pick<OllamaClient, 'listModels' | 'capabilities' | 'warm' | 'chat'>;

export function createClient(settings: Pick<Settings, 'provider' | 'ollamaUrl' | 'apiUrl' | 'apiKey'>): ModelClient {
  return settings.provider === 'openai' ? new OpenAIClient(settings.apiUrl, settings.apiKey) : new OllamaClient(settings.ollamaUrl);
}
