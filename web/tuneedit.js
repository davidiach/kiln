// The piano roll: a panel over the code for the tune(`...`) literal the caret
// is in. It reads the voices with parseTune and writes them back with
// tuneText, one edit per stroke, so undo takes a stroke back and a running
// program hears the new notes like any other live edit.
//
// Click a cell to put a note there (drag right to hold it longer, up or down
// to change its pitch), click a note to take it away, right-click to erase.
// Play loops the tune on the page's audio, from the text as it is now.

import { parseTune, tuneText, noteName, stepSeconds, WAVE_NAMES, MAX_STEPS, MAX_VOICES, REST, HOLD } from '../src/tunes.js';
import { isDark } from './spriteedit.js';

const hz = (m) => 440 * 2 ** ((m - 69) / 12);
const BLACK = new Set([1, 3, 6, 8, 10]);
/** A hue for each voice, the first an ember orange like the playground's accent. */
export const VOICE_HUES = [22, 212, 140, 285, 340, 48, 180, 250];
const GUTTER = 30;
const ROW = 10;
const LOW = 12; // C0
const HIGH = 119; // B8

/** The note covering a step of a voice's cells: { start, len, midi }, or null. */
function noteAt(cells, step) {
  let s = step;
  while (s > 0 && cells[s] === HOLD) s--;
  if (cells[s] === undefined || cells[s] < 0) return null;
  let len = 1;
  while (cells[s + len] === HOLD) len++;
  return step < s + len ? { start: s, len, midi: cells[s] } : null;
}

/** Holds with no note before them become rests. */
function tidy(cells) {
  for (let i = 0; i < cells.length; i++) if (cells[i] === HOLD && (i === 0 || cells[i - 1] === REST)) cells[i] = REST;
  return cells;
}

/**
 * host: the element to put the panel in (positioned). onEdit(text) replaces
 * the literal's text; onClose() is called when the panel is dismissed.
 * sound: { now(), play(events) } on the page's audio clock (now() is null
 * while there's no sound), for hearing notes as they're placed and played.
 */
export function createTuneEditor(host, { onEdit, onClose, sound }) {
  const el = document.createElement('div');
  el.className = 'sprite-ed tune-ed';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Piano roll');
  el.innerHTML = `
    <div class="se-head">
      <span class="se-title">Tune</span>
      <label title="Steps in every voice">Steps <input class="te-steps" type="number" min="1" max="${MAX_STEPS}"></label>
      <button class="se-tool te-play" aria-pressed="false" title="Play it over and over (Space)">Play</button>
      <button class="se-close" aria-label="Close the piano roll" title="Close (Esc)">×</button>
    </div>
    <div class="te-voices">
      <span class="te-tabs" role="radiogroup" aria-label="Voices"></span>
      <select class="te-wave" aria-label="This voice's wave" title="The wave this voice plays">${WAVE_NAMES.map((w, i) => `<option value="${i}">${w}</option>`).join('')}</select>
      <button class="se-tool te-add" title="Add a voice">+ Voice</button>
      <button class="se-tool te-remove" title="Remove this voice">Remove</button>
    </div>
    <div class="se-body te-body"><canvas class="te-grid"></canvas></div>
    <div class="se-foot">
      <button class="se-tool te-up" title="Show an octave more above">▲</button>
      <button class="se-tool te-down" title="Show an octave more below">▼</button>
      <span class="se-at"></span>
    </div>
    <p class="se-error" role="alert" hidden></p>`;
  host.append(el);
  const grid = el.querySelector('.te-grid');
  const body = el.querySelector('.te-body');
  const tabs = el.querySelector('.te-tabs');
  const waveSel = el.querySelector('.te-wave');
  const stepsIn = el.querySelector('.te-steps');
  const playBtn = el.querySelector('.te-play');
  const atText = el.querySelector('.se-at');
  const errText = el.querySelector('.se-error');

  let voices = null; // as parseTune gives them
  let steps = 0;
  let bpm = 120;
  let cur = 0; // the voice being edited
  let lo = 48;
  let hi = 72;
  let col = 16;
  let oldText = '';
  let stroke = null; // { base, start, midi, len } while a note is being placed
  let playing = null; // { t0, until, clock, timer, raf }
  let view = null; // { key, scroll }: the literal last shown, and where it was scrolled when hidden

  const dpr = () => window.devicePixelRatio || 1;
  const step = () => stepSeconds(bpm);

  /**
   * Show the notes of the voice being edited, with a few to spare and at
   * least two octaves, scrolled to its highest note. (Another voice's notes
   * outside that range aren't shown.)
   */
  function fitRange() {
    const all = voices[cur].cells.filter((c) => c >= 0);
    const mn = all.length ? Math.min(...all) : 60;
    const mx = all.length ? Math.max(...all) : 60;
    const span = Math.max(24, mx - mn + 6);
    lo = Math.round((mn + mx) / 2 - span / 2);
    lo = Math.max(LOW, Math.min(lo, HIGH - span));
    hi = lo + span;
    draw();
    body.scrollTop = Math.max(0, (hi - mx - 2) * ROW);
  }

  /** Show an octave more above (or below). */
  function extend(up) {
    if (up) hi = Math.min(HIGH, hi + 12);
    else lo = Math.max(LOW, lo - 12);
    draw();
    body.scrollTop = up ? 0 : body.scrollHeight;
  }

  function bars() {
    const b = voices.find((v) => v.bars.length)?.bars;
    if (b?.length) {
      const every = b[0];
      return b.every((x, i) => x === every * (i + 1)) ? (i) => i % every === 0 : (i) => b.includes(i);
    }
    return (i) => i % 8 === 0;
  }

  function draw() {
    if (!voices) return;
    const rows = hi - lo + 1;
    // columns as wide as fit beside the code (a phone too), within reason
    const room = Math.min(560, host.clientWidth - 50) - GUTTER;
    col = Math.max(9, Math.min(22, Math.floor(room / steps)));
    const w = GUTTER + steps * col;
    const h = rows * ROW;
    const r = dpr();
    grid.width = w * r;
    grid.height = h * r;
    grid.style.width = `${w}px`;
    grid.style.height = `${h}px`;
    const g = grid.getContext('2d');
    g.setTransform(r, 0, 0, r, 0, 0);
    const dark = isDark(el);
    const css = getComputedStyle(el);
    // the keys: black ones darker, a label on each C
    for (let m = hi; m >= lo; m--) {
      const y = (hi - m) * ROW;
      g.fillStyle = BLACK.has(m % 12) ? (dark ? '#0a1020' : '#e6e3db') : dark ? '#131b31' : '#fbfaf7';
      g.fillRect(GUTTER, y, w - GUTTER, ROW);
      g.fillStyle = BLACK.has(m % 12) ? (dark ? '#3a4560' : '#2a2f3d') : dark ? '#c9d2ea' : '#ffffff';
      g.fillRect(0, y, GUTTER - 2, ROW);
      if (m % 12 === 0) {
        g.fillStyle = dark ? '#2a3558' : '#cfcabe';
        g.fillRect(0, y + ROW - 1, w, 1);
        g.fillStyle = '#5a637c';
        g.font = `9px ${css.getPropertyValue('--mono')}`;
        g.textBaseline = 'middle';
        g.fillText(noteName(m), 3, y + ROW / 2 + 0.5);
      }
    }
    // steps, beats (2 steps) and bars
    const isBar = bars();
    for (let i = 1; i < steps; i++) {
      g.fillStyle = isBar(i) ? (dark ? '#4a5a8a' : '#a9a294') : i % 2 === 0 ? (dark ? '#26304d' : '#ddd8cd') : dark ? '#1a2238' : '#eeebe4';
      g.fillRect(GUTTER + i * col, 0, 1, h);
    }
    // the other voices faintly, then this one
    const paint = (k, solid) => {
      const hue = VOICE_HUES[k % VOICE_HUES.length];
      const cells = voices[k].cells;
      for (let s = 0; s < steps; s++) {
        const m = cells[s];
        if (m < 0 || m < lo || m > hi) continue;
        let len = 1;
        while (cells[s + len] === HOLD) len++;
        const x = GUTTER + s * col + 1;
        const y = (hi - m) * ROW + 1;
        g.fillStyle = solid ? `hsl(${hue} 80% ${dark ? 62 : 50}%)` : `hsl(${hue} 60% ${dark ? 50 : 60}% / 0.35)`;
        g.fillRect(x, y, len * col - 2, ROW - 2);
        if (solid) {
          g.fillStyle = `hsl(${hue} 85% ${dark ? 80 : 32}%)`;
          g.fillRect(x, y, 2, ROW - 2);
        }
      }
    };
    voices.forEach((_, k) => k !== cur && paint(k, false));
    paint(cur, true);
    if (playing) {
      const x = GUTTER + playheadAt() * col;
      g.fillStyle = dark ? '#ff7b47' : '#d4460c'; // the playground's ember
      g.fillRect(x - 1, 0, 2, h);
    }
    el.querySelector('.se-title').textContent = `Tune · ${steps} steps · ${bpm} bpm`;
    stepsIn.value = steps;
  }

  function drawTabs() {
    tabs.innerHTML = '';
    voices.forEach((v, k) => {
      const b = document.createElement('button');
      b.className = 'te-tab';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(k === cur));
      b.style.setProperty('--h', VOICE_HUES[k % VOICE_HUES.length]);
      b.textContent = `${k + 1} ${WAVE_NAMES[v.wave]}`;
      b.title = `Voice ${k + 1}: ${WAVE_NAMES[v.wave]}`;
      b.addEventListener('click', () => {
        cur = k;
        drawTabs();
        fitRange();
      });
      tabs.append(b);
    });
    waveSel.value = String(voices[cur].wave);
    el.querySelector('.te-add').disabled = voices.length >= MAX_VOICES;
    el.querySelector('.te-remove').disabled = voices.length <= 1;
  }

  function cellAt(e) {
    const b = grid.getBoundingClientRect();
    const x = e.clientX - b.left;
    const y = e.clientY - b.top;
    const m = hi - Math.floor(y / ROW);
    if (y < 0 || m < lo || m > hi) return null;
    const s = Math.floor((x - GUTTER) / col);
    return { step: x < GUTTER ? -1 : s < steps ? s : -2, midi: m };
  }

  function hear(m, len = 1, wave = voices[cur].wave) {
    const t = sound?.now();
    if (t == null) return;
    sound.play([{ at: t + 0.01, wave, freq: hz(m), to: hz(m), dur: Math.min(0.5, Math.max(0.15, len * step())), vol: 0.3 }]);
  }

  function commit() {
    const text = tuneText(voices, oldText);
    if (text === oldText) return;
    oldText = text;
    onEdit(text);
  }

  /** Put a note in the voice being edited, over whatever was there. */
  function place(base, start, len, m) {
    const c = base.slice();
    c[start] = m;
    for (let k = 1; k < len; k++) c[start + k] = HOLD;
    for (let i = start + len; c[i] === HOLD; i++) c[i] = REST;
    return c;
  }

  function erase(cells, at) {
    const n = noteAt(cells, at);
    if (!n) return false;
    for (let k = 0; k < n.len; k++) cells[n.start + k] = REST;
    return true;
  }

  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('pointerdown', (e) => {
    const at = cellAt(e);
    if (!at || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    if (at.step === -1) {
      hear(at.midi); // a key in the gutter: just listen
      return;
    }
    if (at.step < 0) return;
    const v = voices[cur];
    const n = noteAt(v.cells, at.step);
    if (e.button === 2 || (n && n.midi === at.midi)) {
      if (erase(v.cells, at.step)) {
        draw();
        commit();
      }
      return;
    }
    grid.setPointerCapture(e.pointerId);
    stroke = { base: v.cells.slice(), start: at.step, midi: at.midi, len: 1 };
    v.cells = place(stroke.base, at.step, 1, at.midi);
    hear(at.midi);
    draw();
  });
  grid.addEventListener('pointermove', (e) => {
    const at = cellAt(e);
    atText.textContent = at && at.step >= 0 ? `${noteName(at.midi)} · step ${at.step + 1}` : at ? noteName(at.midi) : '';
    if (!stroke || !at) return;
    const len = Math.max(1, Math.min((at.step === -2 ? steps - 1 : Math.max(at.step, 0)) - stroke.start + 1, steps - stroke.start));
    if (len === stroke.len && at.midi === stroke.midi) return;
    if (at.midi !== stroke.midi) hear(at.midi);
    stroke.len = len;
    stroke.midi = at.midi;
    voices[cur].cells = place(stroke.base, stroke.start, len, at.midi);
    draw();
  });
  const endStroke = () => {
    if (!stroke) return;
    stroke = null;
    commit();
  };
  grid.addEventListener('pointerup', endStroke);
  grid.addEventListener('pointercancel', endStroke);
  grid.addEventListener('pointerleave', () => (atText.textContent = ''));
  el.querySelector('.te-up').addEventListener('click', () => extend(true));
  el.querySelector('.te-down').addEventListener('click', () => extend(false));

  stepsIn.addEventListener('change', () => {
    const n = Math.max(1, Math.min(MAX_STEPS, Math.round(+stepsIn.value) || steps));
    for (const v of voices) v.cells = tidy(Array.from({ length: n }, (_, i) => v.cells[i] ?? REST));
    steps = n;
    draw();
    commit();
  });
  waveSel.addEventListener('change', () => {
    voices[cur].wave = Number(waveSel.value);
    drawTabs();
    commit();
  });
  el.querySelector('.te-add').addEventListener('click', () => {
    if (voices.length >= MAX_VOICES) return;
    voices.push({ wave: voices.length === 1 && voices[0].wave !== 1 ? 1 : voices[cur].wave, cells: Array(steps).fill(REST), names: [], bars: [] });
    cur = voices.length - 1;
    drawTabs();
    draw();
    commit();
    body.scrollTop = Math.max(0, (body.scrollHeight - body.clientHeight) / 2);
  });
  el.querySelector('.te-remove').addEventListener('click', () => {
    if (voices.length <= 1) return;
    voices.splice(cur, 1);
    cur = Math.min(cur, voices.length - 1);
    drawTabs();
    fitRange();
    commit();
  });

  // ---- playing it: notes go to the audio a moment ahead, like a program's loop()

  const clockNow = (p) => (p.clock === 'audio' ? sound.now() ?? performance.now() / 1000 : performance.now() / 1000);
  function playheadAt() {
    const len = steps * step();
    const t = (clockNow(playing) - playing.t0) % len;
    return Math.max(0, t / step());
  }

  function tick() {
    if (!playing || !voices) return;
    const now = clockNow(playing);
    const ahead = now + 0.12;
    const from = Math.max(playing.until, now);
    if (playing.clock === 'audio' && from < ahead) {
      const sp = step();
      const len = steps * sp;
      const events = [];
      for (let k = Math.max(0, Math.floor((from - playing.t0) / len)); playing.t0 + k * len < ahead; k++) {
        voices.forEach((v) => {
          v.cells.forEach((m, s) => {
            if (m < 0) return;
            const at = playing.t0 + k * len + s * sp;
            if (at < from || at >= ahead) return;
            let n = 1;
            while (v.cells[s + n] === HOLD) n++;
            events.push({ at, wave: v.wave, freq: hz(m), to: hz(m), dur: n * sp, vol: 0.3 });
          });
        });
      }
      if (events.length) sound.play(events);
    }
    playing.until = ahead;
  }

  function startPlaying() {
    const t = sound?.now();
    playing = { clock: t == null ? 'page' : 'audio', until: 0 };
    playing.t0 = (t ?? performance.now() / 1000) + 0.05;
    playing.until = playing.t0;
    playing.timer = setInterval(tick, 25);
    const frame = () => {
      if (!playing) return;
      draw();
      playing.raf = requestAnimationFrame(frame);
    };
    playing.raf = requestAnimationFrame(frame);
    tick();
    playBtn.setAttribute('aria-pressed', 'true');
    playBtn.textContent = 'Stop';
  }

  function stopPlaying() {
    if (!playing) return;
    clearInterval(playing.timer);
    cancelAnimationFrame(playing.raf);
    playing = null;
    playBtn.setAttribute('aria-pressed', 'false');
    playBtn.textContent = 'Play';
    draw();
  }

  playBtn.addEventListener('click', () => (playing ? stopPlaying() : startPlaying()));
  el.querySelector('.se-close').addEventListener('click', () => {
    hide();
    onClose?.();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      hide();
      onClose?.();
    } else if (e.key === ' ' && !/^(INPUT|SELECT)$/.test(e.target.tagName)) {
      e.preventDefault();
      if (e.target === playBtn) return; // its own click
      playing ? stopPlaying() : startPlaying();
    }
  });

  function hide() {
    stopPlaying();
    if (view && voices) view.scroll = body.scrollTop;
    el.hidden = true;
    voices = null;
    stroke = null;
  }

  return {
    get open() {
      return !el.hidden;
    },
    get busy() {
      return !!stroke;
    },
    get playing() {
      return !!playing;
    },
    element: el,
    /**
     * Show the literal whose text is `text`, at a tempo, its top at `top` (px
     * in the host), or at `below` if it would cover the code up to `right`
     * (px). Returns false if the text isn't a tune yet. Shown again for the
     * same `key` (after an undo, say), it keeps the voice and the view.
     */
    show(text, tempo, top, { below = top, right = 0, key = null } = {}) {
      if (stroke) return true;
      const p = parseTune(text);
      if (p.error) {
        // keep showing the last good notes while the text is being typed, with what's wrong
        errText.hidden = !voices;
        errText.textContent = p.error;
        if (!voices) return false;
      } else {
        errText.hidden = true;
        const again = key !== null && key === view?.key;
        const fresh = (el.hidden || !voices) && !again;
        voices = p.voices;
        steps = p.steps;
        bpm = tempo;
        oldText = text;
        cur = fresh ? 0 : Math.min(cur, voices.length - 1);
        drawTabs();
        el.hidden = false; // so the body can be scrolled
        if (fresh) fitRange();
        else if (voices[cur].cells.some((c) => c >= 0 && (c < lo || c > hi))) fitRange();
        else draw();
        if (again && view.scroll !== null) {
          body.scrollTop = view.scroll;
          view.scroll = null;
        }
        view = { key, scroll: null };
      }
      el.hidden = false;
      const room = host.clientHeight - el.offsetHeight - 8;
      const at = el.offsetLeft < right + 12 ? below : top;
      el.style.top = `${Math.max(8, Math.min(at, room))}px`;
      return true;
    },
    hide,
  };
}
