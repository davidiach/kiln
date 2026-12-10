// The map editor: a panel over the code for the tilemap(`...`, tiles) literal
// the caret is in. It draws the map with its tiles' pixels (from the last
// compile), reads the cells with parseMap and writes them back with mapText,
// one edit per stroke, so undo takes a stroke back and a running program
// picks up the new level like any other live edit.

import { parseMap, mapText, CELLS, MAX_MAP } from '../src/maps.js';
import { isDark } from './spriteedit.js';

/** A tile's pixels as a canvas, to draw scaled. */
function tileCanvas({ w, h, colors }) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const img = new ImageData(w, h);
  colors.forEach((v, i) => {
    if (v < 0) return;
    img.data[i * 4] = (v >> 16) & 255;
    img.data[i * 4 + 1] = (v >> 8) & 255;
    img.data[i * 4 + 2] = v & 255;
    img.data[i * 4 + 3] = 255;
  });
  c.getContext('2d').putImageData(img, 0, 0);
  return c;
}

/**
 * host: the element to put the panel in (positioned). onEdit(text) replaces
 * the literal's text; onClose() is called when the panel is dismissed.
 */
export function createMapEditor(host, { onEdit, onClose }) {
  const el = document.createElement('div');
  el.className = 'sprite-ed map-ed';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Map editor');
  el.innerHTML = `
    <div class="se-head">
      <span class="se-title">Map</span>
      <label title="Width in cells">W <input class="se-w" type="number" min="1" max="${MAX_MAP}"></label>
      <label title="Height in cells">H <input class="se-h" type="number" min="1" max="${MAX_MAP}"></label>
      <button class="se-tool se-fill" aria-pressed="false" title="Fill: paint an area of one tile">Fill</button>
      <button class="se-close" aria-label="Close the map editor" title="Close (Esc)">×</button>
    </div>
    <div class="se-body me-body"><canvas class="se-grid me-grid"></canvas></div>
    <div class="se-pal me-pal" role="radiogroup" aria-label="Tiles"></div>
    <div class="se-foot"><span class="se-at"></span></div>
    <p class="se-error" role="alert" hidden></p>`;
  host.append(el);
  const grid = el.querySelector('.me-grid');
  const pal = el.querySelector('.me-pal');
  const wIn = el.querySelector('.se-w');
  const hIn = el.querySelector('.se-h');
  const fillBtn = el.querySelector('.se-fill');
  const atText = el.querySelector('.se-at');
  const errText = el.querySelector('.se-error');

  let rows = null; // tile indices, -1: empty
  let tiles = []; // { w, h, colors } each, from the last compile
  let images = []; // a canvas per tile
  let oldText = '';
  let tile = 0; // the tile being painted (-1: empty)
  let fill = false;
  let cell = 16; // px per cell on screen
  let stroke = null; // { value } while a button is down
  let view = null; // { key } of the literal last shown

  const dpr = () => window.devicePixelRatio || 1;

  function draw() {
    const h = rows.length;
    const w = rows[0].length;
    const tw = tiles[0]?.w ?? 8;
    const th = tiles[0]?.h ?? 8;
    // whole device pixels per tile pixel, as big as fit beside the code
    const r = dpr();
    const room = Math.min(560, host.clientWidth - 50);
    const zoom = Math.max(1, Math.min(4, Math.floor((room * r) / (w * tw)) / r));
    cell = tw * zoom;
    const cellH = th * zoom;
    grid.width = w * cell * r;
    grid.height = h * cellH * r;
    grid.style.width = `${w * cell}px`;
    grid.style.height = `${h * cellH}px`;
    const g = grid.getContext('2d');
    g.setTransform(r, 0, 0, r, 0, 0);
    g.imageSmoothingEnabled = false;
    const dark = isDark(el);
    g.fillStyle = dark ? '#1b1f2b' : '#e4e0d7';
    g.fillRect(0, 0, w * cell, h * cellH);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = rows[y][x];
        if (v >= 0 && images[v]) g.drawImage(images[v], x * cell, y * cellH, cell, cellH);
        else if (v < 0) {
          g.fillStyle = (x + y) % 2 ? (dark ? '#232838' : '#ebe8e1') : dark ? '#1b1f2b' : '#e4e0d7';
          g.fillRect(x * cell, y * cellH, cell, cellH);
        }
      }
    }
    if (cell >= 8) {
      g.strokeStyle = dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.10)';
      g.lineWidth = 1 / r;
      g.beginPath();
      for (let x = 1; x < w; x++) {
        g.moveTo(x * cell, 0);
        g.lineTo(x * cell, h * cellH);
      }
      for (let y = 1; y < h; y++) {
        g.moveTo(0, y * cellH);
        g.lineTo(w * cell, y * cellH);
      }
      g.stroke();
    }
    grid.dataset.cellH = cellH;
    wIn.value = w;
    hIn.value = h;
    el.querySelector('.se-title').textContent = `Map ${w}×${h}`;
  }

  function drawPalette() {
    pal.innerHTML = '';
    const add = (v, title) => {
      const b = document.createElement('button');
      b.className = 'se-swatch me-tile';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(v === tile));
      b.setAttribute('aria-label', title);
      b.title = title;
      if (v >= 0) {
        const c = document.createElement('canvas');
        const t = tiles[v];
        const s = Math.max(1, Math.floor(20 / Math.max(t.w, t.h)));
        c.width = t.w * s;
        c.height = t.h * s;
        const g = c.getContext('2d');
        g.imageSmoothingEnabled = false;
        g.drawImage(images[v], 0, 0, c.width, c.height);
        b.append(c);
      } else b.classList.add('none');
      const label = document.createElement('span');
      label.textContent = v >= 0 ? CELLS[v] : '.';
      b.append(label);
      b.addEventListener('click', () => {
        tile = v;
        drawPalette();
      });
      pal.append(b);
    };
    add(-1, 'Empty (right button)');
    tiles.forEach((_, v) => add(v, `Tile ${CELLS[v]}`));
  }

  function cellAt(e) {
    const b = grid.getBoundingClientRect();
    const x = Math.floor((e.clientX - b.left) / cell);
    const y = Math.floor((e.clientY - b.top) / Number(grid.dataset.cellH || cell));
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
    const text = mapText(rows, oldText);
    if (text === oldText) return;
    oldText = text;
    onEdit(text);
  }

  grid.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.addEventListener('pointerdown', (e) => {
    const at = cellAt(e);
    if (!at || (e.button !== 0 && e.button !== 2)) return;
    e.preventDefault();
    const v = e.button === 2 ? -1 : tile;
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
    const w = Math.max(1, Math.min(MAX_MAP, Math.round(+wIn.value) || rows[0].length));
    const h = Math.max(1, Math.min(MAX_MAP, Math.round(+hIn.value) || rows.length));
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
     * Show the literal whose text is `text`, drawn with `tilesNow` ({ w, h,
     * colors } each), its top at `top` (px in the host), or at `below` if it
     * would cover the code up to `right` (px). Returns false if the text
     * isn't cells yet. Shown again for the same `key`, it keeps the tile
     * being painted.
     */
    show(text, tilesNow, top, { below = top, right = 0, key = null } = {}) {
      if (stroke) return true;
      const p = parseMap(text, tilesNow.length);
      if (p.error) {
        // keep showing the last good cells while the text is being typed, with what's wrong
        errText.hidden = !rows;
        errText.textContent = p.error;
        if (!rows) return false;
      } else {
        errText.hidden = true;
        const again = key !== null && key === view?.key;
        const fresh = tilesNow !== tiles || !again || el.hidden;
        if (tilesNow !== tiles) {
          tiles = tilesNow;
          images = tiles.map(tileCanvas);
        }
        rows = p.rows;
        oldText = text;
        if (!again) tile = tiles.length > 1 ? 1 : 0;
        if (tile >= tiles.length) tile = tiles.length - 1;
        if (fresh) drawPalette();
        draw();
        view = { key };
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
