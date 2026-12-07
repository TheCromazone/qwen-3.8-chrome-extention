/** The agent's tool surface: schema for the model, plus argument coercion. */
import type { ToolSchema } from './types.ts';

export const FINISH_TOOL = 'finish';

export function agentTools(canSee: boolean, canAsk = false): ToolSchema[] {
  const tools: ToolSchema[] = [
    tool('click', 'Click an element from the current observation, addressed by its number.', {
      ref: { type: 'integer', description: 'The element number, e.g. 12 for [12].' },
    }, ['ref']),

    tool('hover', 'Move the mouse over an element without clicking, to open a menu or reveal text that only shows on hover. Give its number, or its visible text if it has none.', {
      ref: { type: 'integer', description: 'The element number.' },
      text: { type: 'string', description: 'Visible text, alt text or label of the element, when it has no number.' },
    }),

    tool('drag', 'Drag one element and drop it on another: sliders, sortable lists, drop zones. Give each by number, or by visible text if it has none.', {
      ref: { type: 'integer', description: 'The number of the element to drag.' },
      text: { type: 'string', description: 'Visible text of the element to drag, when it has no number.' },
      to_ref: { type: 'integer', description: 'The number of the element to drop it on.' },
      to_text: { type: 'string', description: 'Visible text of the element to drop it on, when it has no number.' },
    }),

    tool('type_text', 'Type text into a text box or search field, optionally submitting it.', {
      ref: { type: 'integer', description: 'The element number of the text box.' },
      text: { type: 'string', description: 'The text to type. Replaces whatever is already there.' },
      submit: { type: 'boolean', description: 'Press Enter afterwards to submit. Defaults to false.' },
    }, ['ref', 'text']),

    tool('select_option', 'Choose an option in a dropdown.', {
      ref: { type: 'integer', description: 'The element number of the dropdown.' },
      value: { type: 'string', description: 'The option label or value to select.' },
    }, ['ref', 'value']),

    tool('scroll', 'Scroll the page to bring more of it into view. The page text you are shown follows the scroll position.', {
      direction: { type: 'string', description: 'Which way to scroll.', enum: ['up', 'down', 'top', 'bottom'] },
    }, ['direction']),

    tool('press_key', 'Press a key on whatever has focus: Enter, Escape, Tab, Space, Backspace, or an arrow key such as ArrowDown to move through a list of suggestions.', {
      key: { type: 'string', description: 'The key name, e.g. Enter or ArrowDown.' },
    }, ['key']),

    tool('find_text', 'Search the page for text and scroll the first match into view. Use it to jump to a section, or to confirm something is on the page.', {
      text: { type: 'string', description: 'The text to look for.' },
    }, ['text']),

    tool('read_page', 'Read the text of the whole page at once, not only the part near the scroll position. Use it for a long passage, article or table the task depends on.', {}),

    tool('navigate', 'Go to a URL in the current tab.', {
      url: { type: 'string', description: 'The full URL, including https://.' },
    }, ['url']),

    tool('go_back', 'Go back to the previous page in this tab, like the browser Back button.', {}),

    tool('go_forward', 'Go forward again after go_back, like the browser Forward button.', {}),

    tool('reload', 'Reload the current page, when it failed to load, looks stale or is stuck.', {}),

    tool('search_web', "Search the web with the user's default search engine, in the current tab.", {
      query: { type: 'string', description: 'What to search for.' },
    }, ['query']),

    tool('open_tab', 'Open a URL in a new tab and switch to it. Use it when the task asks for separate tabs or you need to come back to the current page.', {
      url: { type: 'string', description: 'The full URL, including https://.' },
    }, ['url']),

    tool('close_tab', 'Close a tab: the current one, or another by its number from list_tabs. A tab this task did not open is closed only if the user agrees.', {
      index: { type: 'integer', description: 'The tab number from list_tabs. Leave out to close the current tab.' },
    }),

    tool('list_tabs', 'List the open tabs in this window, with their numbers.', {}),

    tool('group_tabs', 'Put open tabs into one named tab group, to organise a crowded window. Call list_tabs first for the numbers.', {
      indexes: { type: 'array', items: { type: 'integer' }, description: 'The tab numbers from list_tabs.' },
      title: { type: 'string', description: 'A short name for the group.' },
    }, ['indexes', 'title']),

    tool('bookmark', "Add the current page to the user's bookmarks, or remove it from them.", {
      remove: { type: 'boolean', description: 'true removes the bookmark instead of adding one. Defaults to false.' },
    }),

    tool('switch_tab', 'Switch to an open tab by the number shown in list_tabs.', {
      index: { type: 'integer', description: 'The tab number from list_tabs.' },
    }, ['index']),

    tool('get_transcript', 'Read the transcript of the YouTube video in the current tab, with timestamps.', {}),

    tool('control_media', "Play, pause, seek, mute or unmute the page's main video or audio.", {
      action: { type: 'string', description: 'What to do.', enum: ['play', 'pause', 'seek', 'mute', 'unmute'] },
      seconds: { type: 'integer', description: 'For seek: where to go, in seconds from the start (95 for 1:35).' },
    }, ['action']),

    tool('handle_dialog', 'Answer the alert, confirm or prompt dialog the page has open. Nothing on the page works until it is answered.', {
      accept: { type: 'boolean', description: 'true presses OK, false presses Cancel.' },
      text: { type: 'string', description: 'For a prompt dialog: the text to enter before pressing OK.' },
    }, ['accept']),

    tool('note', 'Write down a fact the final answer needs (a price, a name, a date) as soon as you find it. On a long task older pages are trimmed from what you can see; notes are kept.', {
      text: { type: 'string', description: 'The fact, with where it came from.' },
    }, ['text']),

    tool('observe', 'Re-read the current page. Use this after waiting, or when you think the page has changed.', {}),

    tool('wait', 'Wait for the page to settle, up to 10 seconds.', {
      ms: { type: 'integer', description: 'Milliseconds to wait.' },
    }, ['ms']),

    tool(
      FINISH_TOOL,
      'End the task. Call this with the answer when you are done, or with an explanation if you are stuck.',
      {
        summary: { type: 'string', description: 'The answer to the task, or why you could not complete it.' },
        succeeded: { type: 'boolean', description: 'Whether the task was actually completed. Defaults to true.' },
      },
      ['summary'],
    ),
  ];

  if (canSee) {
    tools.splice(
      tools.length - 1,
      0,
      tool('take_screenshot', 'Capture what the page looks like right now, for anything the text does not convey.', {}),
    );
  }
  if (canAsk) {
    tools.splice(
      tools.length - 1,
      0,
      tool(
        'ask_user',
        'Ask the user a question and wait for the answer, then carry on with the task. Use it when the task is ambiguous or needs a choice only the user can make (which date, which size, which of several matches), not for anything you can find out yourself. Never ask for passwords, payment details or one-time codes.',
        { question: { type: 'string', description: 'One short, specific question.' } },
        ['question'],
      ),
    );
  }

  return tools;
}

function tool(
  name: string,
  description: string,
  properties: ToolSchema['function']['parameters']['properties'],
  required: string[] = [],
): ToolSchema {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

/** A compact rendering of the tool list for models driven by the JSON fallback. */
export function describeTools(tools: ToolSchema[]): string {
  return tools
    .map((t) => {
      const params = Object.entries(t.function.parameters.properties)
        .map(([key, spec]) => {
          const required = t.function.parameters.required?.includes(key) ? '' : '?';
          const options = spec.enum ? ` (${spec.enum.join('|')})` : '';
          return `${key}${required}: ${spec.type}${options}`;
        })
        .join(', ');
      return `- ${t.function.name}(${params}) — ${t.function.description}`;
    })
    .join('\n');
}

/**
 * A JSON schema for one action, with a closed enum of tool names. Handed to
 * Ollama as `format` when the model has no native tool calling, so the decoder
 * itself cannot produce a tool that does not exist.
 */
export function actionSchema(tools: ToolSchema[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: tools.map((t) => t.function.name) },
      arguments: { type: 'object' },
    },
    required: ['tool', 'arguments'],
  };
}

/**
 * Models hand back arguments loosely typed — "12" for a number, "true" for a
 * boolean, sometimes a JSON string for the whole object. Normalise before use.
 */
export function coerceArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return coerceArgs(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

export function argInt(args: Record<string, unknown>, key: string): number | null {
  const value = args[key];
  // Number('') is 0: an argument left out must not read as tab 0 or second 0.
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** A list of integers, as an array, a JSON string of one, or "1, 2, 3". */
export function argIntList(args: Record<string, unknown>, key: string): number[] {
  const value = args[key];
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[^\d-]+/).filter(Boolean) : typeof value === 'number' ? [value] : [];
  return items.map(Number).filter(Number.isInteger);
}

export function argString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

export function argBool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (/^(true|yes|1)$/i.test(value.trim())) return true;
    if (/^(false|no|0)$/i.test(value.trim())) return false;
  }
  return fallback;
}
