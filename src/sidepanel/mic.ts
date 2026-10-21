/**
 * A side panel cannot show Chrome's permission prompt, so this tab asks for
 * the microphone once on the extension's behalf; the grant then covers the panel.
 */
export {};

const line = document.getElementById('status')!;

try {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  for (const track of stream.getTracks()) track.stop();
  line.textContent = 'Microphone allowed. Go back to the side panel and press the microphone again.';
  setTimeout(() => window.close(), 1500);
} catch {
  line.textContent = 'The microphone was not allowed. You can change that from the icon at the end of the address bar.';
}
