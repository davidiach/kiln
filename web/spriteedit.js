// The pixel editor: a panel over the code for the sprite(`...`) literal the
// caret is in. It reads the literal's rows with parseSprite and writes them
// back with spriteText, one edit per stroke, so undo takes a stroke back and
// a running program picks up the new pixels like any other live edit.

import { parseSprite, spriteText, DIGITS, MAX_SPRITE } from '../src/sprites.js';

const hex6 = (c) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;

/** Whether an element is drawn on a dark background (the page's theme can differ from the system's). */
export function isDark(el) {
  const m = /(\d+), (\d+), (\d+)/.exec(getComputedStyle(el).backgroundColor);
  return m ? 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] < 128 : matchMedia('(prefers-color-scheme: dark)').matches;
}

/**
 * host: the element to put the panel in (positioned). onEdit(text) replaces
 * the literal's text; onClose() is called when the panel is dismissed.
 */
export function createSpriteEditor(host, { onEdit, onClose }) {
  const el = document.createElement('div');
  el.className = 'sprite-ed';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Pixel editor');
  el.innerHTML = `
    <div class="se-head">
      <span class="se-title">Sprite</span>
      <label title="Width in pixels">W <input class="se-w" type="number" min="1" max="${MAX_SPRITE}"></label>
      <label title="Height in pixels">H <input class="se-h" type="number" min="1" max="${MAX_SPRITE}"></label>
      <button class="se-tool se-fill" aria-pressed="false" title="Fill: paint an area of one color (F)">Fill</button>
      <button class="se-tool se-flip" title="Flip left to right">Flip</button>
      <button class="se-close" aria-label="Close the pixel editor" title="Close (Esc)">×</button>
    </div>
    <div class="se-body"><canvas class="se-grid"></canvas></div>
    <div class="se-pal" role="radiogroup" aria-label="Colors"></div>
    <div class="se-foot"><canvas class="se-preview" title="Actual size, and twice that"></canvas><span class="se-at"></span></div>
    <p class="se-error" role="alert" hidden></p>`;
  host.append(el);
  const grid = el.querySelector('.se-grid');
  const preview = el.querySelector('.se-preview');
  const pal = el.querySelector('.se-pal');
  const wIn = el.querySelector('.se-w');
  const hIn = el.querySelector('.se-h');
  const fillBtn = el.querySelector('.se-fill');
  const atText = el.querySelector('.se-at');
  const errText = el.querySelector('.se-error');

  let rows = null; // palette indices, -1: none
  let palette = [];
  let oldText = '';
  let color = 0; // the palette index being painted (-1: none)
  let fill = false;
  let cell = 16;
  let stroke = null; // { value } while a mouse button is down

  const dpr = () => window.devicePixelRatio || 1;

  function draw() {
    const h = rows.length;
    const w = rows[0].length;
    cell = Math.max(4, Math.min(24, Math.floor(256 / Math.max(w, h))));
    const r = dpr();
    grid.width = w * cell * r;
    grid.height = h * cell * r;
    grid.style.width = `${w * cell}px`;
    grid.style.height = `${h * cell}px`;
    const g = grid.getContext('2d');
    g.setTransform(r, 0, 0, r, 0, 0);
    const dark = isDark(el);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = rows[y][x];
        if (v >= 0 && palette[v] !== undefined) {
          g.fillStyle = hex6(palette[v]);
          g.fillRect(x * cell, y * cell, cell, cell);
        } else {
          // see-through: a checkerboard
          const half = cell / 2;
          const [a, b] = dark ? ['#262b3a', '#1b1f2b'] : ['#ebe8e1', '#d6d2c9'];
          for (let k = 0; k < 4; k++) {
            g.fillStyle = k === 0 || k === 3 ? a : b;
            g.fillRect(x * cell + (k % 2) * half, y * cell + (k >> 1) * half, half, half);
          }
        }
      }
    }
    if (cell >= 8) {
      g.strokeStyle = dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)';
      g.lineWidth = 1 / r;
      g.beginPath();
      for (let x = 1; x < w; x++) {
        g.moveTo(x * cell, 0);
        g.lineTo(x * cell, h * cell);
      }
      for (let y = 1; y < h; y++) {
        g.moveTo(0, y * cell);
        g.lineTo(w * cell, y * cell);
      }
      g.stroke();
    }
    // the preview: actual size and twice that, on the program's black
    const pw = w * 3 + 6;
    const ph = h * 2;
    preview.width = pw * r;
    preview.height = ph * r;
    preview.style.width = `${pw}px`;
    preview.style.height = `${ph}px`;
    const p = preview.getContext('2d');
    p.setTransform(r, 0, 0, r, 0, 0);
    p.imageSmoothingEnabled = false;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = rows[y][x];
        if (v < 0 || palette[v] === undefined) continue;
        p.fillStyle = hex6(palette[v]);
        p.fillRect(x, y + (ph - h) / 2, 1, 1);
        p.fillRect(w + 6 + x * 2, y * 2, 2, 2);
      }
    }
    wIn.value = w;
    hIn.value = h;
    el.querySelector('.se-title').textContent = `Sprite ${w}×${h}`;
  }

  function drawPalette() {
    pal.innerHTML = '';
    const add = (v, title) => {
      const b = document.createElement('button');
      b.className = 'se-swatch';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(v === color));
      b.setAttribute('aria-label', title);
      b.title = title;
      if (v >= 0) b.style.setProperty('--sw', hex6(palette[v]));
      else b.classList.add('none');
      b.textContent = v >= 0 ? DIGITS[v] : '.';
      b.addEventListener('click', () => {
        color = v;
        drawPalette();
      });
      pal.append(b);
    };
    add(-1, 'None: see-through (right button)');
    palette.forEach((c, v) => add(v, `${DIGITS[v]}: ${hex6(c)}`));
  }

  function cellAt(e) {
    const b = grid.getBoundingClientRect();
    const x = Math.floor((e.clientX - b.left) / cell);
    const y = Math.floor((e.clientY - b.top) / cell);
    return x >= 0 && y >= 0 && y < rows.length && x < rows[0].length ? { x, y } : null;
  }

  function floodFill(x, y, v) {
    const from = rows[y][x];
    if (from === v) return;
    const todo = [[x, y]];
    while (todo.length) {
      const [i, j] = todo.pop();
      if (j < 0 || j >= rows.length || i < 0 || i >= rows[0].length || rows[j][i] !== from) continue;
      rows[j][i] = v;
      todo.push([i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]);
    }
  }

  function commit() {
    const text = spriteText(rows, oldText);
    if (text === oldText) return;
    oldText = text;
    onEdit(text);
  }

  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('pointerdown', (e) => {
    const at = cellAt(e);
    if (!at || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    const v = e.button === 2 ? -1 : color;
    if (fill) {
      floodFill(at.x, at.y, v);
      draw();
      commit();
      return;
    }
    grid.setPointerCapture(e.pointerId);
    stroke = { value: v };
    rows[at.y][at.x] = v;
    draw();
  });
  grid.addEventListener('pointermove', (e) => {
    const at = cellAt(e);
    atText.textContent = at ? `x ${at.x}, y ${at.y}` : '';
    if (!stroke || !at || rows[at.y][at.x] === stroke.value) return;
    rows[at.y][at.x] = stroke.value;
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

  const resize = () => {
    const w = Math.max(1, Math.min(MAX_SPRITE, Math.round(+wIn.value) || rows[0].length));
    const h = Math.max(1, Math.min(MAX_SPRITE, Math.round(+hIn.value) || rows.length));
    rows = Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => rows[y]?.[x] ?? -1));
    draw();
    commit();
  };
  wIn.addEventListener('change', resize);
  hIn.addEventListener('change', resize);
  fillBtn.addEventListener('click', () => {
    fill = !fill;
    fillBtn.setAttribute('aria-pressed', String(fill));
  });
  el.querySelector('.se-flip').addEventListener('click', () => {
    rows = rows.map((r) => [...r].reverse());
    draw();
    commit();
  });
  el.querySelector('.se-close').addEventListener('click', () => {
    hide();
    onClose?.();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      hide();
      onClose?.();
    }
  });

  function hide() {
    el.hidden = true;
    rows = null;
    stroke = null;
  }

  return {
    get open() {
      return !el.hidden;
    },
    get busy() {
      return !!stroke;
    },
    element: el,
    /**
     * Show the literal whose text is `text`, with these colors, its top at
     * `top` (px in the host), or at `below` if it would cover the code up to
     * `right` (px). Returns false if the text isn't pixels yet.
     */
    show(text, colors, top, { below = top, right = 0 } = {}) {
      if (stroke) return true;
      palette = colors;
      const p = parseSprite(text, colors.length);
      if (p.error) {
        // keep showing the last good pixels while the text is being typed, with what's wrong
        errText.hidden = !rows;
        errText.textContent = p.error;
        if (!rows) return false;
      } else {
        errText.hidden = true;
        const same = rows && text === oldText;
        rows = p.rows;
        oldText = text;
        if (color >= colors.length) color = colors.length - 1;
        if (!same || el.hidden) drawPalette();
        draw();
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
