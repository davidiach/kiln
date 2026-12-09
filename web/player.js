// The standalone player: the script that `kiln html` and the playground's
// Export button put in a page next to one compiled program
// (window.KILN_PROGRAM, see export.js). It is also the program's worker: the
// page starts a worker from this script's own text, so the runtime ships once.

import { createHost } from './host.js';
import { Runner } from './runner.js';
import { AudioEngine } from './audio.js';
import { TouchPad, padLayout, touchFirst } from './pad.js';

const SPEAKER = '<path class="body" d="M2 6h2.5L8 3v10L4.5 10H2z"/>';
const WAVES = '<path d="M10.5 6a2.5 2.5 0 0 1 0 4M12.5 4a5.3 5.3 0 0 1 0 8"/>';
const CROSS = '<path d="M10.5 6l4 4M14.5 6l-4 4"/>';
const MAX_LINES = 500;

function play(P, workerSource) {
  const $ = (id) => document.getElementById(id);
  const program = {
    binary: Uint8Array.from(atob(P.binary), (c) => c.charCodeAt(0)),
    traps: P.traps,
    positions: P.positions,
    width: P.width,
    height: P.height,
  };
  const canvas = $('screen');
  const out = $('out');
  const error = $('error');
  const sound = $('sound');
  const audio = P.sound ? new AudioEngine({ onChange: showSound }) : null;
  const runner = new Runner({
    canvas,
    width: P.width,
    height: P.height,
    workerSource,
    audio,
    onPrint(lines, dropped) {
      if (dropped) lines = [`… ${dropped} more lines not shown`, ...lines];
      out.textContent += lines.map((l) => l + '\n').join('');
      const all = out.textContent.split('\n');
      if (all.length > MAX_LINES) out.textContent = all.slice(-MAX_LINES).join('\n');
      out.hidden = false;
      document.body.classList.add('has-out');
      out.scrollTop = out.scrollHeight;
    },
    onError(err) {
      error.textContent = `runtime error: ${err.message}`;
      error.hidden = false;
    },
  });

  // Buttons for the keys the program reads, on touch screens; gamepads work anywhere.
  const keys = P.keys ?? [];
  const { actions } = padLayout(keys);
  if (actions.length) runner.actionKeys = actions;
  if (keys.length && touchFirst()) {
    const pad = new TouchPad($('pad'), (code, down) => runner.hold(code, down));
    pad.setKeys(keys);
    pad.show(true);
    document.body.classList.add('has-pad');
  }

  const start = () => {
    error.hidden = true;
    out.textContent = '';
    runner.start(program);
    canvas.focus({ preventScroll: true });
  };
  $('restart').addEventListener('click', start);
  $('fullscreen').addEventListener('click', () => {
    $('wrap')
      .requestFullscreen?.()
      ?.then(() => canvas.focus())
      .catch(() => {});
  });

  // Browsers only start audio after a click or a key press on the page.
  function showSound() {
    if (!audio) return;
    const state = audio.state;
    $('hint').hidden = state !== 'locked';
    sound.hidden = state === 'locked';
    sound.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${SPEAKER}${state === 'on' ? WAVES : CROSS}</svg>`;
    sound.title = state === 'on' ? 'Mute' : 'Unmute';
    sound.setAttribute('aria-label', sound.title);
  }
  if (audio) {
    for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, () => audio.unlock(), { capture: true });
    sound.addEventListener('click', () => audio.setMuted(!audio.muted));
    showSound();
  }
  start();
}

if (typeof window === 'undefined') {
  const host = createHost((msg, transfer) => self.postMessage(msg, transfer));
  self.onmessage = (e) => host.handle(e.data);
} else {
  play(window.KILN_PROGRAM, document.currentScript?.textContent ?? null);
}
