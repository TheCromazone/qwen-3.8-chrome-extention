/**
 * The composer's extras. Typing / lists skills; typing @ lists open tabs (to
 * share with the question, glic's pinTabs), apps and connectors. Shared tabs
 * show as chips, attached images as thumbnails; a pasted image is attached.
 */
import { APPS, mentionOf } from '../lib/apps.ts';
import { commandOf, matchSkills, type Skill } from '../lib/skills.ts';
import { imageToBase64 } from '../lib/tab-driver.ts';

export interface ComposerParts {
  input: HTMLTextAreaElement;
  picker: HTMLDivElement;
  pins: HTMLDivElement;
  attachments: HTMLDivElement;
}

export interface ComposerSources {
  skills: () => Skill[];
  connectors: () => string[];
  tabs: () => Promise<chrome.tabs.Tab[]>;
  /** Called for the "Manage skills" entry. */
  manageSkills: () => void;
  notice: (text: string) => void;
}

interface Item {
  icon: string;
  label: string;
  detail: string;
  pick: () => void;
}

/** Most tabs a question can share, matching ask.ts's MAX_TABS less the current one. */
const MAX_PINS = 5;

export class Composer {
  private readonly pinned = new Map<number, string>();
  private readonly images: string[] = [];
  private items: Item[] = [];
  private selected = 0;

  constructor(
    private readonly parts: ComposerParts,
    private readonly sources: ComposerSources,
  ) {
    parts.input.addEventListener('input', () => void this.refreshPicker());
    parts.input.addEventListener('click', () => void this.refreshPicker());
    parts.input.addEventListener('blur', () => setTimeout(() => this.closePicker(), 150));
    parts.input.addEventListener('paste', (event) => {
      const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      void imageToBase64(file).then((b64) => this.attach(b64), () => sources.notice('Could not read the pasted image.'));
    });
  }

  /** True when the picker took the key, so the caller must not also handle it. */
  handleKey(event: KeyboardEvent): boolean {
    if (this.parts.picker.hidden || !this.items.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this.selected = (this.selected + (event.key === 'ArrowDown' ? 1 : this.items.length - 1)) % this.items.length;
      this.paint();
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      this.items[this.selected]?.pick();
    } else if (event.key === 'Escape') {
      this.closePicker();
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  }

  pinnedTabIds(): number[] {
    return [...this.pinned.keys()];
  }

  pinnedTabs(): Array<{ id: number; title: string }> {
    return [...this.pinned].map(([id, title]) => ({ id, title }));
  }

  attachedImages(): string[] {
    return [...this.images];
  }

  attach(base64: string): void {
    if (this.images.length >= 4) {
      this.sources.notice('Four images at most per message.');
      return;
    }
    this.images.push(base64);
    this.paintAttachments();
    this.parts.input.focus();
  }

  /** Attachments go with one message; shared tabs stay for the conversation. */
  clearAttachments(): void {
    this.images.length = 0;
    this.paintAttachments();
  }

  clearPins(): void {
    this.pinned.clear();
    this.paintPins();
  }

  pin(id: number, title: string): void {
    if (this.pinned.size >= MAX_PINS && !this.pinned.has(id)) {
      this.sources.notice(`${MAX_PINS} shared tabs at most.`);
      return;
    }
    this.pinned.set(id, title);
    this.paintPins();
  }

  /* ---------------------------------------------------------------- picker */

  /** The "/word" or "@word" being typed at the caret, if any. */
  private token(): { sigil: '/' | '@'; query: string; start: number } | null {
    const { value, selectionStart } = this.parts.input;
    const before = value.slice(0, selectionStart ?? value.length);
    const match = /(^|\s)([/@])([^\s/@]*)$/.exec(before);
    if (!match) return null;
    const sigil = match[2] as '/' | '@';
    const start = before.length - match[3]!.length - 1;
    // A skill is a command: only at the start of the message.
    if (sigil === '/' && before.slice(0, start).trim()) return null;
    return { sigil, query: match[3]!.toLowerCase(), start };
  }

  private async refreshPicker(): Promise<void> {
    const token = this.token();
    if (!token) return this.closePicker();
    this.items = token.sigil === '/' ? this.skillItems(token) : await this.mentionItems(token);
    if (!this.items.length) return this.closePicker();
    this.selected = 0;
    this.parts.picker.hidden = false;
    this.paint();
  }

  private replaceToken(start: number, text: string): void {
    const { input } = this.parts;
    const end = input.selectionStart ?? input.value.length;
    input.value = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
    const caret = start + text.length;
    input.setSelectionRange(caret, caret);
    input.focus();
    this.closePicker();
  }

  private skillItems(token: { query: string; start: number }): Item[] {
    const items: Item[] = matchSkills(this.sources.skills(), token.query).map((skill) => ({
      icon: skill.icon,
      label: skill.name,
      detail: `/${commandOf(skill)} · ${skill.prompt.replace(/\{input(?::[^}]*)?\}/g, '…')}`,
      pick: () => this.replaceToken(token.start, `/${commandOf(skill)} `),
    }));
    items.push({ icon: '⚙', label: 'Manage skills', detail: 'Add, edit or remove skills in settings', pick: () => (this.closePicker(), this.sources.manageSkills()) });
    return items;
  }

  private async mentionItems(token: { query: string; start: number }): Promise<Item[]> {
    const q = token.query;
    const hit = (text: string) => !q || text.toLowerCase().includes(q);
    const tabs = (await this.sources.tabs().catch(() => [] as chrome.tabs.Tab[])).filter(
      (tab) => tab.id !== undefined && /^https?:/i.test(tab.url ?? '') && !tab.active && (hit(tab.title ?? '') || hit(tab.url ?? '')),
    );
    const tabItems: Item[] = tabs.slice(0, 8).map((tab) => ({
      icon: '🗔',
      label: tab.title || tab.url || 'Tab',
      detail: `Share this tab · ${hostOfUrl(tab.url)}`,
      pick: () => {
        this.replaceToken(token.start, '');
        this.pin(tab.id!, tab.title || tab.url || 'Tab');
      },
    }));
    const connectorItems: Item[] = this.sources.connectors()
      .filter((name) => hit(name))
      .map((name) => ({ icon: '🔌', label: name, detail: 'Connector · use its tools', pick: () => this.replaceToken(token.start, `@${mentionOf(name)} `) }));
    const appItems: Item[] = APPS.filter((app) => hit(app.name) || hit(app.id)).map((app) => ({
      icon: app.icon,
      label: app.name,
      detail: `App · works in ${hostOfUrl(app.home)} with your sign-in`,
      pick: () => this.replaceToken(token.start, `@${mentionOf(app.name)} `),
    }));
    return [...tabItems, ...connectorItems, ...appItems];
  }

  private closePicker(): void {
    this.parts.picker.hidden = true;
    this.items = [];
  }

  private paint(): void {
    const { picker } = this.parts;
    picker.replaceChildren(
      ...this.items.map((item, index) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'pick';
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(index === this.selected));
        const icon = document.createElement('span');
        icon.className = 'pick-icon';
        icon.textContent = item.icon;
        const text = document.createElement('span');
        text.className = 'pick-text';
        const label = document.createElement('span');
        label.className = 'pick-label';
        label.textContent = item.label;
        const detail = document.createElement('span');
        detail.className = 'pick-detail';
        detail.textContent = item.detail;
        text.append(label, detail);
        row.append(icon, text);
        // mousedown, not click: the textarea's blur would close the list first.
        row.addEventListener('mousedown', (event) => {
          event.preventDefault();
          item.pick();
        });
        return row;
      }),
    );
    picker.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  /* ----------------------------------------------------- chips and images */

  private paintPins(): void {
    this.parts.pins.replaceChildren(
      ...[...this.pinned].map(([id, title]) => {
        const chip = document.createElement('span');
        chip.className = 'pin';
        const label = document.createElement('span');
        label.className = 'pin-label';
        label.textContent = title;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'pin-x';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Stop sharing ${title}`);
        remove.addEventListener('click', () => {
          this.pinned.delete(id);
          this.paintPins();
        });
        chip.append(label, remove);
        return chip;
      }),
    );
  }

  private paintAttachments(): void {
    const { attachments } = this.parts;
    attachments.hidden = !this.images.length;
    attachments.replaceChildren(
      ...this.images.map((b64, index) => {
        const wrap = document.createElement('span');
        wrap.className = 'thumb';
        const img = document.createElement('img');
        img.src = `data:image/jpeg;base64,${b64}`;
        img.alt = `Attached image ${index + 1}`;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'thumb-x';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Remove image ${index + 1}`);
        remove.addEventListener('click', () => {
          this.images.splice(index, 1);
          this.paintAttachments();
        });
        wrap.append(img, remove);
        return wrap;
      }),
    );
  }
}

function hostOfUrl(url: string | undefined): string {
  try {
    return new URL(url ?? '').hostname.replace(/^www\./, '');
  } catch {
    return url ?? '';
  }
}
