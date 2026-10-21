/**
 * Lets the user drag a rectangle over the page to ask about, as glic's
 * captureRegion does for Gemini. A click without a drag takes the whole
 * visible page. Escape cancels. The veil lives in a closed shadow root and is
 * gone before the panel captures the tab, so it never appears in the image.
 */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The viewport in CSS pixels, so the panel can scale to the captured image's pixels. */
  viewportWidth: number;
  viewportHeight: number;
}

const STYLE = `
  :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; }
  .veil { position: fixed; inset: 0; cursor: crosshair; background: rgba(15,16,19,.28); }
  .box { position: fixed; display: none; border: 2px solid #7b92ff; border-radius: 4px; background: rgba(123,146,255,.12);
    box-shadow: 0 0 0 9999px rgba(15,16,19,.28); }
  .hint { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); padding: 7px 14px; border-radius: 999px;
    background: #17181c; color: #e6e6ea; font: 13px/1.2 system-ui, sans-serif; pointer-events: none; }
`;

let active = false;

export function selectRegion(): Promise<Region | null> {
  if (active) return Promise.resolve(null);
  active = true;
  return new Promise((resolve) => {
    const host = document.createElement('qwen-region-select');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    const veil = document.createElement('div');
    veil.className = 'veil';
    const box = document.createElement('div');
    box.className = 'box';
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Drag over what you want to ask about · click for the whole page · Esc to cancel';
    root.append(style, veil, box, hint);
    document.documentElement.append(host);

    let start: { x: number; y: number } | null = null;
    let rect = { x: 0, y: 0, width: 0, height: 0 };

    const done = (region: Region | null) => {
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      active = false;
      // Two frames, so the veil is off screen before the panel takes the picture.
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(region)));
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      done(null);
    };
    window.addEventListener('keydown', onKey, true);

    veil.addEventListener('pointerdown', (event) => {
      start = { x: event.clientX, y: event.clientY };
      veil.setPointerCapture(event.pointerId);
      hint.style.display = 'none';
    });
    veil.addEventListener('pointermove', (event) => {
      if (!start) return;
      rect = {
        x: Math.min(start.x, event.clientX),
        y: Math.min(start.y, event.clientY),
        width: Math.abs(event.clientX - start.x),
        height: Math.abs(event.clientY - start.y),
      };
      Object.assign(box.style, { display: 'block', left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      veil.style.background = 'transparent';
    });
    veil.addEventListener('pointerup', () => {
      const viewport = { viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
      const whole = rect.width < 8 || rect.height < 8;
      done(whole ? { x: 0, y: 0, width: viewport.viewportWidth, height: viewport.viewportHeight, ...viewport } : { ...rect, ...viewport });
    });
  });
}
