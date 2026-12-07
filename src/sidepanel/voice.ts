/**
 * Voice in and out, for the microphone glic gives Gemini. Speech is recognised
 * by Chrome's on-device model only: the ordinary Web Speech service streams
 * audio to Google, and this extension's promise is that nothing leaves the
 * machine, so where on-device recognition is unavailable voice input is off
 * rather than quietly sent away. Answers are read with a local voice.
 */

/* Chrome's on-device additions to Web Speech are newer than the DOM typings. */
interface Recognition extends EventTarget {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}
interface RecognitionCtor {
  new (): Recognition;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
  install?: (options: { langs: string[]; processLocally: boolean }) => Promise<boolean>;
}

const Ctor = ((globalThis as Record<string, unknown>).SpeechRecognition ?? (globalThis as Record<string, unknown>).webkitSpeechRecognition) as
  | RecognitionCtor
  | undefined;

export interface Dictation {
  stop(): void;
}

export interface DictationEvents {
  /** The words so far; `final` once the user stops speaking. */
  onText: (text: string, final: boolean) => void;
  /** Something the user should read: a missing model, a download, a refusal. */
  onNotice: (text: string) => void;
  onEnd: () => void;
}

/**
 * Starts listening. Resolves null when on-device recognition cannot run here,
 * after saying why through onNotice. A side panel cannot show Chrome's
 * microphone prompt, so a first refusal opens a tab that can.
 */
export async function startDictation(events: DictationEvents, lang = navigator.language || 'en-US'): Promise<Dictation | null> {
  if (!Ctor) {
    events.onNotice('This Chrome has no speech recognition.');
    return null;
  }
  const options = { langs: [lang], processLocally: true };
  const status = Ctor.available ? await Ctor.available(options).catch(() => 'unavailable') : 'unavailable';
  if (status === 'unavailable') {
    events.onNotice(`On-device speech recognition is not available for ${lang} in this Chrome, so voice input is off. Nothing was sent anywhere.`);
    return null;
  }
  if (status === 'downloadable' || status === 'downloading') {
    events.onNotice('Downloading the on-device speech model; this happens once…');
    if (!(await Ctor.install?.(options).catch(() => false))) {
      events.onNotice('Could not download the on-device speech model.');
      return null;
    }
  }

  const recognition = new Ctor();
  recognition.lang = lang;
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.processLocally = true;
  let text = '';
  recognition.onresult = (event) => {
    let interim = '';
    let final = false;
    for (let i = 0; i < event.results.length; i++) {
      const result = event.results[i]!;
      if (result.isFinal) final = true;
      interim += result[0].transcript;
    }
    text = interim.trim();
    events.onText(text, final);
  };
  recognition.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      events.onNotice('Allow the microphone in the tab that just opened, then press the microphone again.');
      void chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel/mic.html') });
    } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
      events.onNotice(`Voice input stopped: ${event.error}.`);
    }
  };
  recognition.onend = () => events.onEnd();
  recognition.start();
  return { stop: () => recognition.stop() };
}

/** Reads text aloud with an on-device voice when there is one. Markdown and citations are not read out. */
export function speak(text: string, onEnd?: () => void): void {
  stopSpeaking();
  const plain = text
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/```[\s\S]*?```/g, ' code block. ')
    .replace(/[*_`#>|~]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  const utterance = new SpeechSynthesisUtterance(plain);
  utterance.lang = navigator.language || 'en-US';
  const local = speechSynthesis.getVoices().find((v) => v.localService && v.lang.startsWith(utterance.lang.slice(0, 2)));
  if (local) utterance.voice = local;
  utterance.onend = () => onEnd?.();
  speechSynthesis.speak(utterance);
}

export function stopSpeaking(): void {
  if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
}
