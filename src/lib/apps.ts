/**
 * App mentions. Gemini's apps (Gmail, Calendar, Maps, YouTube, Flights…) are
 * server-side integrations on Google's side; here an @App runs as a task that
 * opens the app in a tab and works it with the user's own sign-in, fenced to
 * the app's hosts. An @Name that matches an MCP connector instead hands the
 * task that connector's tools.
 */
export interface App {
  id: string;
  name: string;
  icon: string;
  /** Where the task starts. */
  home: string;
  /** Hosts the task may use; the sign-in host is included so a signed-out user gets the sign-in stop, not a refusal. */
  hosts: string[];
}

const GOOGLE_SIGN_IN = 'accounts.google.com';

export const APPS: App[] = [
  { id: 'gmail', name: 'Gmail', icon: '✉️', home: 'https://mail.google.com/mail/u/0/#inbox', hosts: ['mail.google.com', GOOGLE_SIGN_IN] },
  { id: 'calendar', name: 'Calendar', icon: '📅', home: 'https://calendar.google.com/calendar/r', hosts: ['calendar.google.com', GOOGLE_SIGN_IN] },
  { id: 'drive', name: 'Drive', icon: '🗂️', home: 'https://drive.google.com/drive/my-drive', hosts: ['drive.google.com', 'docs.google.com', GOOGLE_SIGN_IN] },
  { id: 'docs', name: 'Docs', icon: '📄', home: 'https://docs.google.com/document/u/0/', hosts: ['docs.google.com', GOOGLE_SIGN_IN] },
  { id: 'sheets', name: 'Sheets', icon: '📊', home: 'https://docs.google.com/spreadsheets/u/0/', hosts: ['docs.google.com', GOOGLE_SIGN_IN] },
  { id: 'keep', name: 'Keep', icon: '📌', home: 'https://keep.google.com/', hosts: ['keep.google.com', GOOGLE_SIGN_IN] },
  { id: 'tasks', name: 'Tasks', icon: '✅', home: 'https://tasks.google.com/', hosts: ['tasks.google.com', GOOGLE_SIGN_IN] },
  { id: 'maps', name: 'Maps', icon: '🗺️', home: 'https://www.google.com/maps', hosts: ['www.google.com', 'maps.google.com'] },
  { id: 'flights', name: 'Flights', icon: '✈️', home: 'https://www.google.com/travel/flights', hosts: ['www.google.com'] },
  { id: 'hotels', name: 'Hotels', icon: '🏨', home: 'https://www.google.com/travel/hotels', hosts: ['www.google.com'] },
  { id: 'youtube', name: 'YouTube', icon: '▶️', home: 'https://www.youtube.com/', hosts: ['www.youtube.com', GOOGLE_SIGN_IN] },
  { id: 'youtubemusic', name: 'YouTube Music', icon: '🎵', home: 'https://music.youtube.com/', hosts: ['music.youtube.com', GOOGLE_SIGN_IN] },
  { id: 'photos', name: 'Photos', icon: '🖼️', home: 'https://photos.google.com/', hosts: ['photos.google.com', GOOGLE_SIGN_IN] },
  { id: 'messages', name: 'Messages', icon: '💬', home: 'https://messages.google.com/web/conversations', hosts: ['messages.google.com', GOOGLE_SIGN_IN] },
  { id: 'spotify', name: 'Spotify', icon: '🎧', home: 'https://open.spotify.com/', hosts: ['open.spotify.com', 'accounts.spotify.com'] },
  { id: 'whatsapp', name: 'WhatsApp', icon: '📱', home: 'https://web.whatsapp.com/', hosts: ['web.whatsapp.com'] },
  { id: 'github', name: 'GitHub', icon: '🐙', home: 'https://github.com/', hosts: ['github.com'] },
];

/** The token a name is mentioned by: "YouTube Music" is @YouTubeMusic. */
export function mentionOf(name: string): string {
  return name.replace(/[^\p{L}\p{N}]+/gu, '');
}

export interface Mentions {
  apps: App[];
  /** Names of connectors mentioned, as the user stored them. */
  connectors: string[];
}

/** Finds @App and @Connector mentions anywhere in a message. A connector wins over an app of the same name. */
export function parseMentions(text: string, connectorNames: string[] = []): Mentions {
  const found: Mentions = { apps: [], connectors: [] };
  for (const match of text.matchAll(/(?:^|[\s(])@([\p{L}\p{N}]+)/gu)) {
    const token = match[1]!.toLowerCase();
    const connector = connectorNames.find((name) => mentionOf(name).toLowerCase() === token);
    if (connector) {
      if (!found.connectors.includes(connector)) found.connectors.push(connector);
      continue;
    }
    const app = APPS.find((a) => a.id === token || mentionOf(a.name).toLowerCase() === token);
    if (app && !found.apps.includes(app)) found.apps.push(app);
  }
  return found;
}
