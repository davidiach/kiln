// A small code editor: a transparent <textarea> on top of a highlighted
// <pre>, with line numbers, auto-indent, error underlines, a tooltip saying
// what the name under the mouse is, and, for the name at the caret, its
// declaration and other uses marked (Ctrl/Cmd+click or F12 goes to the
// declaration, F2 renames it everywhere), and a list of the names that can
// go where you're typing (Ctrl+Space opens it). With the caret in a
// sprite(`...`) literal, a pixel editor opens over the code (see
// spriteedit.js), in a tune(`...`) literal a piano roll (tuneedit.js), and
// in a tilemap(`...`, tiles) literal a map editor (mapedit.js).

import { highlightKiln, escapeHtml, findSprites, findTunes, findMaps } from './highlight.js';
import { createSpriteEditor } from './spriteedit.js';
import { createTuneEditor } from './tuneedit.js';
import { createMapEditor } from './mapedit.js';
import { PALETTE } from '../src/sprites.js';
import { DEFAULT_BPM } from '../src/tunes.js';
import { completions, signatureAt } from './complete.js';
import { format, mapOffset } from '../src/format.js';

export function createEditor(root, { onChange, onRun, onRename, onBreakpoints, sound }) {
  root.classList.add('editor');
  root.innerHTML = `
    <div class="gutter" aria-hidden="true"><div class="gutter-inner"></div></div>
    <div class="code">
      <div class="debug-line" aria-hidden="true" hidden></div>
      <pre class="hl" aria-hidden="true"><code></code></pre>
      <textarea spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Kiln source code"></textarea>
    </div>`;
  const ta = root.querySelector('textarea');
  const pre = root.querySelector('pre');
  const code = pre.querySelector('code');
  const gutter = root.querySelector('.gutter-inner');
  let marks = [];
  let errorLines = new Set();
  let lineCount = 0;
  let heat = null; // line -> 0..1, from the Profile tab
  let useMarks = []; // [start, end, 'use' | 'use def'] for the name at the caret
  let linkMark = null; // [start, end, 'link'] for the name under the mouse while Ctrl/Cmd is held
  // Stepping through a frame: lines to stop at (clicked in the gutter, or F9),
  // and the line the program is stopped before.
  let breakpoints = new Set();
  let debugLine = null;
  let debugValues = null; // while stopped: where each variable is declared -> its value there
  const debugBar = root.querySelector('.debug-line');
  let lastValue = '';
  // Sprites, tunes and maps: the literals in the code, with their colors,
  // tempo or tiles, and the one the pixel editor, piano roll or map editor shows.
  let sprites = [];
  let tunes = [];
  let maps = [];
  let compiledSprites = null; // { list, source }: what the last compile found, for palettes given by name
  let compiledTunes = null; // the same for tempos given by name
  let compiledMaps = null; // and for the tiles of maps, which only the compiler knows
  let litShown = null; // where the call of the literal in the open panel starts
  let litDismissed = null; // the literal whose panel was closed: not again until the caret leaves it
  const litEdit = (list) => (text) => {
    const s = list().find((x) => x.call === litShown);
    if (!s) return;
    ta.focus();
    ta.setSelectionRange(s.start, s.end);
    insert(text);
  };
  const litClose = () => {
    litDismissed = litShown;
    litShown = null;
    ta.focus();
  };
  const spriteEd = createSpriteEditor(root.querySelector('.code'), { onEdit: litEdit(() => sprites), onClose: litClose });
  const tuneEd = createTuneEditor(root.querySelector('.code'), { onEdit: litEdit(() => tunes), onClose: litClose, sound });
  const mapEd = createMapEditor(root.querySelector('.code'), { onEdit: litEdit(() => maps), onClose: litClose });
  const panels = [spriteEd, tuneEd, mapEd];
  const closePanels = () => panels.forEach((p) => p.open && p.hide());

  /** The colors of each sprite literal: written after it, the default ones, or (by name) from the last compile. */
  function findSpriteColors() {
    const found = findSprites(ta.value);
    const known = compiledSprites?.list ?? [];
    found.forEach((s, i) => {
      if (s.palette !== null) s.palette ??= PALETTE;
      else if (compiledSprites?.source === ta.value) s.palette = known.find((k) => k.start === s.start - 1)?.palette ?? null;
      else s.palette = known.length === found.length ? known[i].palette : null;
    });
    return found;
  }

  /** The tempo of each tune literal: written after it, the default, or (by name) from the last compile. */
  function findTuneTempos() {
    const found = findTunes(ta.value);
    const known = compiledTunes?.list ?? [];
    found.forEach((t, i) => {
      if (t.bpm === undefined) t.bpm = DEFAULT_BPM;
      else if (t.bpm === null) {
        if (compiledTunes?.source === ta.value) t.bpm = known.find((k) => k.start === t.start - 1)?.bpm ?? null;
        else t.bpm = known.length === found.length ? known[i].bpm : null;
      }
    });
    return found;
  }

  /** The tiles of each map literal, from the last compile: where it starts, or (code changed since) its place in the list. */
  function findMapTiles() {
    const found = findMaps(ta.value);
    const known = compiledMaps?.list ?? [];
    found.forEach((m, i) => {
      if (compiledMaps?.source === ta.value) m.tiles = known.find((k) => k.start === m.start - 1)?.tiles ?? null;
      else m.tiles = known.length === found.length ? known[i].tiles : null;
    });
    return found;
  }

  /** Open the pixel editor, piano roll or map editor on the literal the caret is in, or close it when the caret leaves. */
  function updateLiteralEditor() {
    if (document.activeElement !== ta && !panels.some((p) => p.open)) return;
    if (panels.some((p) => p.busy)) return;
    const at = ta.selectionStart;
    const caret = ta.selectionStart === ta.selectionEnd;
    // the caret in a literal, or all of its text selected, as an undo of a panel's edit leaves it
    const inside = (x) => x.closed && (caret ? at >= x.start && at <= x.end : at === x.start && ta.selectionEnd === x.end);
    const sp = sprites.find(inside);
    const tn = sp ? null : tunes.find(inside);
    const mp = sp || tn ? null : maps.find(inside);
    const s = sp ?? tn ?? mp;
    const ed = sp ? spriteEd : tn ? tuneEd : mapEd;
    if (litDismissed !== null && s?.call !== litDismissed) litDismissed = null;
    if (!s || (sp ? !sp.palette : tn ? tn.bpm == null : !mp.tiles) || s.call === litDismissed) {
      if (document.activeElement === ta) closePanels();
      litShown = null;
      return;
    }
    for (const p of panels) if (p !== ed && p.open) p.hide();
    if (litShown !== s.call) ed.hide();
    metrics ??= measure();
    const line = ta.value.slice(0, s.call).split('\n').length;
    const top = metrics.padT + line * metrics.lineH - ta.scrollTop + 4;
    // beside the pixels if there's room, else under them
    const text = ta.value.slice(s.start, s.end);
    const lines = ta.value.slice(lineStartOf(s.call), s.end + 2).split('\n');
    const right = metrics.padL + Math.max(...lines.map((l) => l.length)) * metrics.charW - ta.scrollLeft;
    const below = metrics.padT + (line + text.split('\n').length) * metrics.lineH - ta.scrollTop + 4;
    const shown = sp
      ? spriteEd.show(text, sp.palette, top, { below, right })
      : tn
        ? tuneEd.show(text, tn.bpm, top, { below, right, key: s.call })
        : mapEd.show(text, mp.tiles, top, { below, right, key: s.call });
    litShown = shown ? s.call : null;
  }

  function render() {
    sprites = findSpriteColors();
    tunes = findTuneTempos();
    maps = findMapTiles();
    code.innerHTML = highlightKiln(ta.value, linkMark ? [...marks, ...useMarks, linkMark] : [...marks, ...useMarks], sprites, tunes, maps) + '\n';
    const n = ta.value.split('\n').length;
    if (n !== lineCount || errorLines.size || gutter.querySelector('.bad')) {
      lineCount = n;
      let html = '';
      for (let i = 1; i <= n; i++) html += `<div${errorLines.has(i) ? ' class="bad"' : ''}>${i}</div>`;
      gutter.innerHTML = html;
      paintHeat();
    }
    paintStops();
    sync();
    updateLiteralEditor();
  }

  /** Mark the lines with breakpoints, and the one the program is stopped before. */
  function paintStops() {
    const rows = gutter.children;
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('bp', breakpoints.has(i + 1));
      rows[i].classList.toggle('cur', debugLine === i + 1);
    }
    debugBar.hidden = debugLine === null;
    if (debugLine !== null) {
      metrics ??= measure();
      debugBar.style.top = `${metrics.padT + (debugLine - 1) * metrics.lineH}px`;
      debugBar.style.height = `${metrics.lineH}px`;
    }
  }

  function toggleBreakpoint(line) {
    if (breakpoints.has(line)) breakpoints.delete(line);
    else breakpoints.add(line);
    paintStops();
    onBreakpoints?.(new Set(breakpoints));
  }

  // a click in the gutter sets or clears a breakpoint on that line
  root.querySelector('.gutter').addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    metrics ??= measure();
    const y = e.clientY - gutter.getBoundingClientRect().top - metrics.padT;
    const line = Math.floor(y / metrics.lineH) + 1;
    if (line >= 1 && line <= lineCount) toggleBreakpoint(line);
  });

  /** After an edit, breakpoints below where it changed the number of lines move with their lines. */
  function shiftBreakpoints(before, after) {
    if (!breakpoints.size) return;
    const delta = after.split('\n').length - before.split('\n').length;
    if (!delta) return;
    let p = 0;
    while (p < before.length && p < after.length && before[p] === after[p]) p++;
    const line = before.slice(0, p).split('\n').length;
    breakpoints = new Set([...breakpoints].map((l) => (l > line ? Math.max(line, l + delta) : l)));
    onBreakpoints?.(new Set(breakpoints));
  }

  /** Tint the line numbers of hot lines. */
  function paintHeat() {
    const rows = gutter.children;
    for (let i = 0; i < rows.length; i++) {
      const h = heat?.get(i + 1);
      if (h) {
        rows[i].classList.add('hot');
        rows[i].style.setProperty('--heat', h.toFixed(3));
      } else if (rows[i].classList.contains('hot')) {
        rows[i].classList.remove('hot');
        rows[i].style.removeProperty('--heat');
      }
    }
  }

  function sync() {
    // moved rather than scrolled: the textarea has scrollbars and the pre doesn't, so the pre
    // can't always scroll as far, and the colors would drift from the text near the right edge
    code.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    gutter.style.transform = `translateY(${-ta.scrollTop}px)`;
    debugBar.style.transform = `translateY(${-ta.scrollTop}px)`;
  }

  function insert(text) {
    // execCommand keeps the browser's undo stack intact; fall back if unsupported.
    if (!document.execCommand?.('insertText', false, text)) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }

  function lineStartOf(pos) {
    return ta.value.lastIndexOf('\n', pos - 1) + 1;
  }

  function selectLines() {
    const s = lineStartOf(ta.selectionStart);
    let e = ta.value.indexOf('\n', ta.selectionEnd - (ta.selectionEnd > ta.selectionStart && ta.value[ta.selectionEnd - 1] === '\n' ? 1 : 0));
    if (e < 0) e = ta.value.length;
    ta.setSelectionRange(s, e);
    return ta.value.slice(s, e).split('\n');
  }

  function replaceLines(lines) {
    const s = ta.selectionStart;
    insert(lines.join('\n'));
    ta.setSelectionRange(s, s + lines.join('\n').length);
  }

  // ---- hovering a name shows what it is: a variable's type, a function's signature
  const tip = document.createElement('div');
  tip.className = 'hover-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  root.querySelector('.code').append(tip);
  let hovers = []; // [{ start, end, line, col, text, def? }], sorted by start
  let hoverSource = null; // the source they describe; once the text changes they're stale
  let lineStarts = [];
  let hoverTimer = 0;
  let shownHover = null;
  let metrics = null;

  function measure() {
    const cs = getComputedStyle(ta);
    const probe = document.createElement('span');
    probe.textContent = 'x'.repeat(64);
    code.append(probe);
    const charW = probe.getBoundingClientRect().width / 64;
    probe.remove();
    return { charW, lineH: parseFloat(cs.lineHeight) || 20, padL: parseFloat(cs.paddingLeft) || 0, padT: parseFloat(cs.paddingTop) || 0 };
  }

  /** The offset in the source of the character under the mouse, or -1. */
  function offsetAt(clientX, clientY) {
    if (ta.value !== hoverSource) return -1;
    metrics ??= measure();
    const r = ta.getBoundingClientRect();
    const x = clientX - r.left - metrics.padL + ta.scrollLeft;
    const y = clientY - r.top - metrics.padT + ta.scrollTop;
    const line = Math.floor(y / metrics.lineH);
    if (x < 0 || y < 0 || line >= lineStarts.length) return -1;
    const start = lineStarts[line];
    const end = line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : hoverSource.length;
    const want = Math.floor(x / metrics.charW);
    let colAt = 0;
    for (let i = start; i < end; i++) {
      const w = hoverSource[i] === '\t' ? 2 - (colAt % 2) : 1; // tab-size: 2
      if (want < colAt + w) return i;
      colAt += w;
    }
    return -1;
  }

  function hoverAt(offset) {
    if (offset < 0) return null;
    let lo = 0;
    let hi = hovers.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hovers[mid].end <= offset) lo = mid + 1;
      else if (hovers[mid].start > offset) hi = mid - 1;
      else return hovers[mid];
    }
    return null;
  }

  /** While stopped, a variable's tip also says its value there. */
  function valueTip(h) {
    const v = h.def && debugValues?.get(h.def.start);
    if (v === undefined) return undefined;
    return `${escapeHtml(h.text)}<span class="dv">= ${escapeHtml(v)}</span>`;
  }

  function hideTip() {
    clearTimeout(hoverTimer);
    if (renaming) return; // the tip is the rename box's caption
    tip.classList.remove('note', 'error');
    tip.hidden = true;
    shownHover = null;
  }

  /** The tip under `h`: its text, or `html` when given. */
  function showTip(h, html) {
    shownHover = h;
    if (html) tip.innerHTML = html;
    else tip.textContent = h.text;
    tip.hidden = false;
    metrics ??= measure();
    const box = tip.parentElement.getBoundingClientRect();
    const line = hoverSource.slice(0, h.start).split('\n').length - 1;
    const col = h.start - lineStarts[line];
    let left = metrics.padL + col * metrics.charW - ta.scrollLeft;
    let top = metrics.padT + (line + 1) * metrics.lineH - ta.scrollTop + 4;
    const w = tip.offsetWidth;
    const tall = tip.offsetHeight;
    // below the name, or above it if there's no room, and inside the editor
    if (top + tall > box.height - 4) top = Math.max(4, top - metrics.lineH - tall - 8);
    left = Math.max(4, Math.min(left, box.width - w - 4));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  ta.addEventListener('mousemove', (e) => {
    if (!hovers.length || e.buttons || renaming) return;
    const at = offsetAt(e.clientX, e.clientY);
    if (shownHover && at >= shownHover.start && at < shownHover.end) return;
    hideTip();
    hoverTimer = setTimeout(() => {
      const p = offsetAt(e.clientX, e.clientY);
      const bad = errorAt(p);
      if (bad) return showError(bad);
      const h = hoverAt(p);
      if (h) showTip(h, valueTip(h));
    }, 300);
  });
  for (const ev of ['mouseleave', 'mousedown', 'keydown', 'blur']) ta.addEventListener(ev, hideTip);
  addEventListener('resize', () => (metrics = null));

  // ---- errors: their message over the squiggle, and the fix the compiler suggests on Ctrl+.
  let errs = []; // [{ start, end, line, message?, hint?, fix? }]
  let errSource = null; // the source the fixes are for
  const FIX_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘.' : 'Ctrl+.';

  function errorAt(p) {
    if (p < 0 || ta.value !== errSource) return null;
    return errs.find((x) => x.message && x.start <= p && p < Math.max(x.end, x.start + 1)) ?? null;
  }

  function showError(x) {
    tip.classList.add('error');
    const html = `<b>${escapeHtml(x.message)}</b>${x.hint ? `<span>help: ${escapeHtml(x.hint)}</span>` : ''}${x.fix ? `<span class="fx">${FIX_KEY} ${escapeHtml(x.fix.title)}</span>` : ''}`;
    showTip({ start: x.start, end: Math.max(x.end, x.start + 1), text: x.message }, html);
  }

  /** The fix for the error at the caret, or for one on its line. */
  function fixAtCaret() {
    if (ta.value !== errSource) return null;
    const p = ta.selectionStart;
    const withFix = errs.filter((x) => x.fix);
    const at = withFix.find((x) => x.start <= p && p <= Math.max(x.end, x.start + 1));
    if (at) return at.fix;
    const line = ta.value.slice(0, p).split('\n').length;
    return withFix.find((x) => x.line === line)?.fix ?? null;
  }

  /** Make a fix's edits as one undo step. False if the code has changed since it was suggested. */
  function applyFix(fix) {
    if (!fix || ta.value !== errSource || !fix.edits.length) return false;
    const from = fix.edits[0].start;
    const to = fix.edits.at(-1).end;
    let text = '';
    let at = from;
    for (const ed of fix.edits) {
      text += ta.value.slice(at, ed.start) + ed.text;
      at = ed.end;
    }
    ta.focus();
    ta.setSelectionRange(from, to);
    insert(text);
    return true;
  }

  /**
   * Lay the code out the standard way, as one edit that undo takes back, with
   * the caret kept by the token it was at. Only the part that changed is
   * replaced, so the view doesn't jump. Says why if it can't.
   */
  function formatCode() {
    const src = ta.value;
    const r = format(src);
    const p = ta.selectionStart;
    if (!r.ok) {
      const e = r.errors[0];
      note({ start: e.span.start, end: e.span.end }, `can't format until this parses: ${e.message}`, 2500);
      return false;
    }
    if (!r.changed) {
      note({ start: p, end: p }, 'already formatted', 1200);
      return false;
    }
    const caret = mapOffset(r, src, p);
    let a = 0;
    while (a < src.length && src[a] === r.text[a]) a++;
    let b = 0;
    while (b < src.length - a && b < r.text.length - a && src[src.length - 1 - b] === r.text[r.text.length - 1 - b]) b++;
    const top = ta.scrollTop;
    ta.focus();
    ta.setSelectionRange(a, src.length - b);
    insert(r.text.slice(a, r.text.length - b));
    ta.setSelectionRange(caret, caret);
    ta.scrollTop = top;
    sync();
    return true;
  }

  // ---- the name at the caret: mark where it's declared and everywhere it's used
  let useKey = '';

  /** The name at the caret (or just before it, as after typing it), or the name selected, or null. */
  function nameAtCaret() {
    if (ta.value !== hoverSource) return null;
    const p = ta.selectionStart;
    if (p !== ta.selectionEnd) {
      const h = hoverAt(p);
      return h && h.start === p && h.end === ta.selectionEnd ? h : null;
    }
    return hoverAt(p) ?? hoverAt(p - 1);
  }

  function updateUses() {
    const h = document.activeElement === ta ? nameAtCaret() : null;
    const next = h?.def ? hovers.filter((x) => x.def?.start === h.def.start).map((x) => [x.start, x.end, x.start === h.def.start ? 'use def' : 'use']) : [];
    const key = next.map((m) => m[0]).join(',');
    if (key === useKey) return;
    useKey = key;
    useMarks = next;
    render();
  }
  document.addEventListener('selectionchange', () => document.activeElement === ta && updateUses());
  for (const ev of ['keyup', 'mouseup', 'focus']) ta.addEventListener(ev, updateUses);

  /** Put the caret on the declaration of `h`, scrolling it into view. */
  function goToDef(h) {
    if (!h?.def) return false;
    hideTip();
    ta.focus();
    ta.setSelectionRange(h.def.start, h.def.end);
    metrics ??= measure();
    const top = (h.def.line - 1) * metrics.lineH;
    if (top < ta.scrollTop || top + metrics.lineH > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
    }
    sync();
    updateUses();
    return true;
  }

  function setLink(h) {
    const next = h?.def ? [h.start, h.end, 'link'] : null;
    ta.classList.toggle('linking', !!next);
    if (next?.[0] === linkMark?.[0] && next?.[1] === linkMark?.[1]) return;
    linkMark = next;
    render();
  }
  ta.addEventListener('mousemove', (e) => setLink(e.ctrlKey || e.metaKey ? hoverAt(offsetAt(e.clientX, e.clientY)) : null));
  ta.addEventListener('mouseleave', () => setLink(null));
  ta.addEventListener('keyup', (e) => (e.key === 'Control' || e.key === 'Meta') && setLink(null));
  ta.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    const h = hoverAt(offsetAt(e.clientX, e.clientY));
    if (!h?.def) return;
    e.preventDefault();
    setLink(null);
    goToDef(h);
  });

  // ---- F2: rename the name at the caret everywhere, in a box over it
  const box = document.createElement('input');
  box.className = 'rename-box';
  box.spellcheck = false;
  box.setAttribute('aria-label', 'New name');
  box.hidden = true;
  root.querySelector('.code').append(box);
  let renaming = null; // the tip being renamed
  let noteTimer = 0;

  /** A short message in the tip, under the name at `h`. */
  function note(h, text, ms = 0) {
    showTip({ ...h, text });
    tip.classList.add('note');
    clearTimeout(noteTimer);
    if (ms) noteTimer = setTimeout(hideTip, ms);
  }

  function startRename() {
    const h = nameAtCaret();
    if (!h || !onRename) return false;
    if (!h.def) {
      note(h, h.text.endsWith('(built in)') ? 'built in: it keeps its name' : h.text.endsWith('(prelude)') ? 'from the prelude: it keeps its name' : "this can't be renamed", 2000);
      return true;
    }
    renaming = h;
    metrics ??= measure();
    const line = h.line - 1;
    const col = h.start - lineStarts[line];
    box.value = hoverSource.slice(h.start, h.end);
    box.style.left = `${metrics.padL + col * metrics.charW - ta.scrollLeft - 3}px`;
    box.style.top = `${metrics.padT + line * metrics.lineH - ta.scrollTop - 1}px`;
    box.style.minWidth = `${(h.end - h.start + 6) * metrics.charW}px`;
    box.hidden = false;
    box.focus();
    box.select();
    const n = hovers.filter((x) => x.def?.start === h.def.start).length;
    note(h, `rename ${n === 1 ? 'it' : `all ${n}`} · Enter to apply, Esc to cancel`);
    return true;
  }

  function endRename(refocus = true) {
    if (!renaming) return;
    renaming = null;
    box.hidden = true;
    tip.classList.remove('note');
    hideTip();
    if (refocus) ta.focus();
  }

  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      endRename();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const h = renaming;
      const r = onRename(h.start, box.value);
      if (r.error) {
        note(h, r.error);
        return;
      }
      endRename();
      if (!r.count) return;
      // one edit, so one undo puts it all back
      const keep = ta.scrollTop;
      ta.select();
      insert(r.source);
      const mine = r.spans.find((x) => x.start >= h.start - 1) ?? r.spans[0];
      ta.setSelectionRange(mine.start, mine.end);
      ta.scrollTop = keep;
      sync();
    }
  });
  box.addEventListener('blur', () => endRename(false));

  // ---- completing names: a list under the word being typed
  const menu = document.createElement('ul');
  menu.className = 'complete';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Completions');
  menu.hidden = true;
  root.querySelector('.code').append(menu);
  let complInfo = null; // { source, names, hovers } from the last compile that checked the program
  let compl = null; // { from, to, items, index } while the list is open
  let accepting = false;
  const SHOWN = 60;

  function closeCompletions() {
    compl = null;
    menu.hidden = true;
  }

  function openCompletions(manual = false) {
    const c = ta.selectionStart === ta.selectionEnd ? completions(ta.value, ta.selectionStart, complInfo, { manual }) : null;
    if (!c) return closeCompletions();
    const keep = compl?.items[compl.index]?.label;
    compl = { ...c, index: Math.max(0, c.items.findIndex((x) => x.label === keep)) };
    hideTip();
    renderCompletions();
  }

  function renderCompletions() {
    menu.innerHTML = compl.items
      .slice(0, SHOWN)
      .map((it, i) => `<li role="option" data-i="${i}" class="${it.kind}${i === compl.index ? ' on" aria-selected="true' : ''}"><span class="cl">${escapeHtml(it.label)}</span><span class="cd">${escapeHtml(it.detail.replace(/\s+\((built in|prelude)\)$/, ''))}</span></li>`)
      .join('');
    metrics ??= measure();
    const lineStart = ta.value.lastIndexOf('\n', compl.from - 1) + 1;
    const line = ta.value.slice(0, compl.from).split('\n').length - 1;
    let left = metrics.padL + (compl.from - lineStart) * metrics.charW - ta.scrollLeft - 11;
    let top = metrics.padT + (line + 1) * metrics.lineH - ta.scrollTop + 2;
    menu.hidden = false;
    const box = menu.parentElement.getBoundingClientRect();
    // below the word, or above it if there's no room, and inside the editor
    if (top + menu.offsetHeight > box.height - 4) top = Math.max(4, top - metrics.lineH - menu.offsetHeight - 4);
    left = Math.max(4, Math.min(left, box.width - menu.offsetWidth - 4));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }

  function acceptCompletion() {
    const it = compl.items[compl.index];
    ta.setSelectionRange(compl.from, ta.selectionStart);
    closeCompletions();
    accepting = true;
    insert(it.label);
    accepting = false;
  }

  menu.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li');
    e.preventDefault(); // keep the focus in the code
    if (!li || !compl) return;
    compl.index = +li.dataset.i;
    acceptCompletion();
  });
  ta.addEventListener('blur', closeCompletions);
  ta.addEventListener('mousedown', closeCompletions);

  // ---- in a call, the signature of what's called, with the argument being typed in bold
  const sigTip = document.createElement('div');
  sigTip.className = 'sig-tip';
  sigTip.setAttribute('role', 'status');
  sigTip.hidden = true;
  root.querySelector('.code').append(sigTip);
  let sigOpen = false; // opened by typing ( or , and kept while the caret stays in the call
  let sigKey = '';

  function closeSignature() {
    sigOpen = false;
    sigKey = '';
    sigTip.hidden = true;
  }

  function updateSignature() {
    if (!sigOpen) return;
    const p = ta.selectionStart;
    const s = p === ta.selectionEnd && !renaming ? signatureAt(ta.value, p, complInfo) : null;
    if (!s) return closeSignature();
    const key = `${s.label}|${s.active}|${s.at}`;
    if (key === sigKey && !sigTip.hidden) return place(s);
    sigKey = key;
    const [a, b] = s.params[s.active] ?? [s.label.length, s.label.length];
    sigTip.innerHTML = `${escapeHtml(s.label.slice(0, a))}<b>${escapeHtml(s.label.slice(a, b))}</b>${escapeHtml(s.label.slice(b))}`;
    sigTip.hidden = false;
    place(s);
  }

  /** Above the caret's line, under the callee's name when it's on that line. */
  function place(s) {
    metrics ??= measure();
    const p = ta.selectionStart;
    const lineStart = ta.value.lastIndexOf('\n', p - 1) + 1;
    const line = ta.value.slice(0, p).split('\n').length - 1;
    const col = (s.at >= lineStart ? s.at : p) - lineStart;
    let left = metrics.padL + col * metrics.charW - ta.scrollLeft - 6;
    let top = metrics.padT + line * metrics.lineH - ta.scrollTop - sigTip.offsetHeight - 3;
    const box = sigTip.parentElement.getBoundingClientRect();
    // no room above: below the line, unless the list of names is there
    if (top < 2) {
      if (compl) return (sigTip.hidden = true);
      top = metrics.padT + (line + 1) * metrics.lineH - ta.scrollTop + 3;
    }
    left = Math.max(4, Math.min(left, box.width - sigTip.offsetWidth - 4));
    sigTip.style.left = `${left}px`;
    sigTip.style.top = `${top}px`;
  }

  ta.addEventListener('blur', closeSignature);
  document.addEventListener('selectionchange', () => document.activeElement === ta && sigOpen && updateSignature());

  ta.addEventListener('input', (e) => {
    shiftBreakpoints(lastValue, ta.value);
    lastValue = ta.value;
    hideTip();
    useMarks = [];
    useKey = '';
    linkMark = null;
    render();
    onChange?.(ta.value);
    // a letter, digit, _ or . opens or narrows the list; deleting narrows it; anything else closes it
    if (!accepting && e.inputType === 'insertText' && /^[A-Za-z0-9_.]$/.test(e.data ?? '')) openCompletions();
    else if (compl && e.inputType?.startsWith('delete')) openCompletions();
    else closeCompletions();
    if (e.inputType === 'insertText' && (e.data === '(' || e.data === ',')) sigOpen = true;
    updateSignature();
  });
  ta.addEventListener('scroll', () => {
    endRename(false);
    closeCompletions();
    closeSignature();
    hideTip();
    sync();
    if (panels.some((p) => p.open)) updateLiteralEditor();
  });
  document.addEventListener('selectionchange', () => document.activeElement === ta && updateLiteralEditor());

  ta.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (compl) {
      const n = Math.min(compl.items.length, SHOWN);
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !mod && !e.altKey) {
        e.preventDefault();
        compl.index = (compl.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        renderCompletions();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !mod && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        acceptCompletion();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeCompletions();
        return;
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) closeCompletions();
    }
    if (e.key === 'Escape' && sigOpen && !sigTip.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeSignature();
      return;
    }
    if (e.key === 'Escape' && panels.some((p) => p.open)) {
      e.preventDefault();
      e.stopPropagation();
      closePanels();
      litDismissed = litShown;
      litShown = null;
      return;
    }
    if (e.key === ' ' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      sigOpen = true;
      updateSignature();
      return;
    }
    if (e.key === ' ' && e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      openCompletions(true);
      return;
    }
    if (mod && e.key === '.' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (!applyFix(fixAtCaret())) {
        const p = ta.selectionStart;
        note({ start: p, end: p }, ta.value === errSource && errs.length ? 'no quick fix here' : 'nothing to fix here', 1500);
      }
      return;
    }
    if (e.code === 'KeyF' && e.shiftKey && e.altKey && !mod) {
      e.preventDefault();
      formatCode();
      return;
    }
    if (e.key === 'F9' && !mod && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      toggleBreakpoint(ta.value.slice(0, ta.selectionStart).split('\n').length);
      return;
    }
    if (e.key === 'F12' && !mod && !e.shiftKey && !e.altKey) {
      if (goToDef(nameAtCaret())) e.preventDefault();
      return;
    }
    if (e.key === 'F2' && !mod && !e.shiftKey && !e.altKey) {
      if (startRename()) e.preventDefault();
      return;
    }
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      onRun?.();
      return;
    }
    if (mod && e.key === '/') {
      e.preventDefault();
      const lines = selectLines();
      const allCommented = lines.every((l) => !l.trim() || /^\s*\/\//.test(l));
      replaceLines(lines.map((l) => (!l.trim() ? l : allCommented ? l.replace(/^(\s*)\/\/ ?/, '$1') : l.replace(/^(\s*)/, '$1// '))));
      return;
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      const multi = ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n');
      if (e.shiftKey || multi) {
        const lines = selectLines();
        replaceLines(lines.map((l) => (e.shiftKey ? l.replace(/^ {1,2}/, '') : '  ' + l)));
      } else {
        insert('  ');
      }
      return;
    }
    if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      const before = ta.value.slice(lineStartOf(ta.selectionStart), ta.selectionStart);
      let indent = /^\s*/.exec(before)[0];
      if (/[{(\[]\s*$/.test(before)) indent += '  ';
      insert('\n' + indent);
      return;
    }
    if (e.key === '}' && !mod) {
      const s = lineStartOf(ta.selectionStart);
      const before = ta.value.slice(s, ta.selectionStart);
      if (before.length >= 2 && /^\s+$/.test(before) && ta.selectionStart === ta.selectionEnd) {
        e.preventDefault();
        ta.setSelectionRange(ta.selectionStart - 2, ta.selectionStart);
        insert('}');
      }
    }
  });

  return {
    get value() {
      return ta.value;
    },
    setValue(v) {
      ta.value = v;
      lastValue = v;
      closePanels();
      litShown = litDismissed = compiledSprites = compiledTunes = compiledMaps = null;
      breakpoints = new Set();
      debugLine = null;
      ta.scrollTop = 0;
      marks = [];
      errorLines = new Set();
      useMarks = [];
      useKey = '';
      linkMark = null;
      complInfo = null;
      closeCompletions();
      closeSignature();
      render();
    },
    /** What the last compile found about the sprite literals: [{ start, palette }] in `source`. */
    setSprites(list, source) {
      if (!list) return;
      compiledSprites = { list, source };
      if (sprites.some((s) => s.palette === null)) render();
    },
    /** And about the tune literals: [{ start, bpm }] in `source`. */
    setTunes(list, source) {
      if (!list) return;
      compiledTunes = { list, source };
      if (tunes.some((t) => t.bpm === null)) render();
    },
    /** And about the map literals: [{ start, tiles }] in `source`. */
    setMaps(list, source) {
      if (!list) return;
      const was = compiledMaps;
      compiledMaps = { list, source };
      // their cells take their tiles' colors, so draw again when those could have changed
      if (maps.length && (maps.some((m) => !m.tiles) || was?.list !== list)) render();
    },
    /** heat: Map of line -> 0..1, or null to clear it. */
    setHeat(h) {
      heat = h;
      paintHeat();
    },
    /** What can be named where, from the same compile: names, and its tips. Kept through compiles that don't get that far. */
    setNames(names, tips, source) {
      if (names) complInfo = { names, hovers: tips ?? [], source };
    },
    setHovers(list, source) {
      hideTip();
      hovers = list ?? [];
      hoverSource = source;
      lineStarts = [0];
      for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
      updateUses();
    },
    /** errors: [{ start, end, line }] */
    /** errors: [{ start, end, line, message?, hint?, fix? }], from compiling `source`. */
    setErrors(errors, source = ta.value) {
      marks = errors.map((e) => [e.start, Math.max(e.end, e.start + 1)]);
      errorLines = new Set(errors.map((e) => e.line));
      errs = errors;
      errSource = source;
      render();
    },
    /** Make the edits of an error's fix, if the code is still what was compiled. */
    applyFix(fix) {
      return applyFix(fix);
    },
    /** The lines with breakpoints. */
    get breakpoints() {
      return new Set(breakpoints);
    },
    /** The line the caret is on. */
    get caretLine() {
      return ta.value.slice(0, ta.selectionStart).split('\n').length;
    },
    /** While stopped: Map from where each variable is declared to its value, for the hover tips (null: none). */
    setDebugValues(values) {
      debugValues = values;
    },
    /** Show the program stopped before `line` (scrolled into view), or nothing with null; `error` when that line failed. */
    setDebugLine(line, error = false) {
      debugLine = line;
      debugBar.classList.toggle('error', error);
      paintStops();
      if (line === null) return;
      metrics ??= measure();
      const top = (line - 1) * metrics.lineH;
      const view = ta.clientHeight - 2 * metrics.padT;
      if (top < ta.scrollTop || top + metrics.lineH > ta.scrollTop + view) {
        ta.scrollTop = Math.max(0, top - view / 3);
        sync();
      }
    },
    /** Lay the code out the standard way (Shift+Alt+F). */
    format() {
      return formatCode();
    },
    goTo(line, col = 1) {
      const lines = ta.value.split('\n');
      let pos = 0;
      for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
      pos += col - 1;
      ta.focus();
      ta.setSelectionRange(pos, pos);
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
      ta.scrollTop = Math.max(0, (line - 4) * lh);
      sync();
    },
    focus() {
      ta.focus();
    },
  };
}
