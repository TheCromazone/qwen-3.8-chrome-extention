/**
 * Plain-English titles for the step feed. The model's tool call is the input;
 * the sentence a person would say while doing it is the output. Gemini's panel
 * reads "Clicking the Reply button", and that is the bar.
 */
import { hostOf } from './safety.ts';

export interface HumanStep {
  /** `Clicking "Reply"` */
  title: string;
  /** The live chip while the action runs: "Clicking". */
  verb: string;
}

const CLIP = 32;

function short(text: unknown): string {
  const s = String(text ?? '');
  return s.length > CLIP ? `${s.slice(0, CLIP - 1)}…` : s;
}

function quoted(text: unknown): string {
  return `"${short(text)}"`;
}

function elementName(target: string | undefined, args: Record<string, unknown>): string {
  return target ? quoted(target) : `element ${String(args.ref ?? '?')}`;
}

function siteOf(args: Record<string, unknown>): string {
  const url = String(args.url ?? '');
  return (hostOf(url) ?? url).replace(/^www\./, '');
}

export function humanizeStep(name: string, args: Record<string, unknown>, target?: string): HumanStep {
  switch (name) {
    case 'click':
      return { title: `Clicking ${elementName(target, args)}`, verb: 'Clicking' };
    case 'type_text':
      return { title: `Typing ${quoted(args.text)} into ${elementName(target, args)}`, verb: 'Typing' };
    case 'select_option':
      return { title: `Choosing ${quoted(args.value)} in ${elementName(target, args)}`, verb: 'Choosing' };
    case 'navigate':
      return { title: `Opening ${siteOf(args)}`, verb: 'Opening' };
    case 'open_tab':
      return { title: `Opening ${siteOf(args)} in a new tab`, verb: 'Opening' };
    case 'go_back':
      return { title: 'Going back a page', verb: 'Opening' };
    case 'go_forward':
      return { title: 'Going forward a page', verb: 'Opening' };
    case 'reload':
      return { title: 'Reloading the page', verb: 'Opening' };
    case 'bookmark':
      return { title: args.remove === true ? 'Removing the bookmark' : 'Bookmarking the page', verb: 'Working' };
    case 'group_tabs':
      return { title: `Grouping tabs as ${quoted(args.title)}`, verb: 'Switching' };
    case 'scroll':
      return { title: `Scrolling ${String(args.direction ?? 'down')}`, verb: 'Scrolling' };
    case 'press_key':
      return { title: `Pressing ${String(args.key ?? 'a key')}`, verb: 'Pressing' };
    case 'find_text':
      return { title: `Looking for ${quoted(args.text)}`, verb: 'Looking' };
    case 'observe':
      return { title: 'Reading the page', verb: 'Reading' };
    case 'read_page':
      return { title: 'Reading the whole page', verb: 'Reading' };
    case 'hover':
      return { title: `Pointing at ${args.text ? quoted(args.text) : elementName(target, args)}`, verb: 'Looking' };
    case 'drag':
      return { title: `Dragging ${args.text ? quoted(args.text) : elementName(target, args)}`, verb: 'Dragging' };
    case 'search_web':
      return { title: `Searching the web for ${quoted(args.query)}`, verb: 'Searching' };
    case 'close_tab':
      return { title: 'Closing the tab', verb: 'Switching' };
    case 'control_media':
      return { title: `Video: ${String(args.action ?? 'control')}`, verb: 'Working' };
    case 'handle_dialog':
      return { title: `Answering the page's dialog with ${args.accept === false ? 'Cancel' : 'OK'}`, verb: 'Clicking' };
    case 'note':
      return { title: `Noting ${quoted(args.text)}`, verb: 'Noting' };
    case 'ask_user':
      return { title: 'Asking you a question', verb: 'Asking' };
    case 'wait':
      return { title: 'Waiting for the page', verb: 'Waiting' };
    case 'take_screenshot':
      return { title: 'Taking a screenshot', verb: 'Looking' };
    case 'list_tabs':
      return { title: 'Checking open tabs', verb: 'Reading' };
    case 'switch_tab':
      return { title: `Switching to tab ${String(args.index ?? '?')}`, verb: 'Switching' };
    case 'get_transcript':
      return { title: 'Reading the video transcript', verb: 'Reading' };
    case 'finish':
      return { title: 'Finishing up', verb: 'Finishing' };
    default:
      // A connector tool arrives as app__tool, from lib/mcp.ts.
      if (name.includes('__')) {
        const [app, ...tool] = name.split('__');
        return { title: `Using ${app} · ${tool.join('__').replace(/_/g, ' ')}`, verb: 'Using' };
      }
      return { title: name, verb: 'Working' };
  }
}
