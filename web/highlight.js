// Syntax highlighting for Kiln source and WAT listings, producing HTML.

import { tuneWords } from '../src/tunes.js';
import { CELLS } from '../src/maps.js';

/** The average color of a tile's pixels, to show its cells in the code. */
function averageColor({ colors }) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (const c of colors) {
    if (c < 0) continue;
    r += (c >> 16) & 255;
    g += (c >> 8) & 255;
    b += c & 255;
    n++;
  }
  return n ? (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n) : 0x808080;
}

const KEYWORDS = new Set(['fn', 'let', 'var', 'const', 'if', 'else', 'while', 'for', 'in', 'break', 'continue', 'return', 'true', 'false', 'as', 'export', 'struct', 'enum', 'impl', 'match', 'self']);
const TYPES = new Set(['int', 'float', 'bool', 'str', 'f32x4', 'i32x4', 'boolx4', 'f64x2', 'boolx2']);

const TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?|`[^`]*`?)|(0[xX][0-9a-fA-F_]*|0[bB][01_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(\s+)|([\s\S])/g;

export const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * The sprite(`...`) literals in Kiln source: where each one's text starts
 * and ends (inside the backticks), whether it's closed, and the palette
 * written after it, if it's a list of numbers.
 */
export function findSprites(src) {
  const out = [];
  for (const { sprite, b } of literalsOf(src, 'sprite')) {
    const m = /^\s*,\s*\[([^\]]*)\]\s*\)/.exec(src.slice(b));
    if (m) {
      const colors = m[1].split(',').map((x) => x.trim()).filter(Boolean);
      if (colors.length && colors.every((x) => /^(0x[0-9a-f_]+|\d[\d_]*)$/i.test(x))) sprite.palette = colors.map((x) => Number(x.replaceAll('_', '')) | 0);
    } else if (/^\s*,/.test(src.slice(b))) sprite.palette = null; // named: only the compiler knows
    out.push(sprite);
  }
  return out;
}

/** The backtick literals passed first to calls of `name`: { start, end, closed, call } and where the token ends. */
function literalsOf(src, name) {
  const out = [];
  const toks = kilnTokens(src).filter(([, , cls]) => cls !== '' && cls !== 'c');
  for (let k = 2; k < toks.length; k++) {
    const [a, b, cls] = toks[k];
    if (cls !== 's' || src[a] !== '`' || src.slice(toks[k - 1][0], toks[k - 1][1]) !== '(' || src.slice(toks[k - 2][0], toks[k - 2][1]) !== name) continue;
    const closed = b - a >= 2 && src[b - 1] === '`';
    out.push({ sprite: { start: a + 1, end: closed ? b - 1 : b, closed, call: toks[k - 2][0] }, b });
  }
  return out;
}

/**
 * The tilemap(`...`, tiles) literals in Kiln source, like findSprites:
 * where each one's text is and whether it's closed. Their tiles come from
 * the compiler.
 */
export function findMaps(src) {
  return literalsOf(src, 'tilemap').map(({ sprite }) => sprite);
}

/**
 * The tune(`...`) literals in Kiln source, like findSprites: where each one's
 * text is, whether it's closed, and its tempo if a number is written after
 * it (null if something else is, undefined if nothing is).
 */
export function findTunes(src) {
  const out = [];
  for (const { sprite: tune, b } of literalsOf(src, 'tune')) {
    const m = /^\s*,\s*(\d[\d_]*(?:\.\d[\d_]*)?)\s*\)/.exec(src.slice(b));
    if (m) tune.bpm = Number(m[1].replaceAll('_', ''));
    else if (/^\s*,/.test(src.slice(b))) tune.bpm = null;
    out.push(tune);
  }
  return out;
}

const hex6 = (c) => `#${(c & 0xffffff).toString(16).padStart(6, '0')}`;
/** Dark text on a light pixel, light text on a dark one. */
const inkOn = (c) => (0.299 * ((c >> 16) & 255) + 0.587 * ((c >> 8) & 255) + 0.114 * (c & 255) > 140 ? 'dark' : 'light');

/** Split Kiln source into [start, end, className] runs. */
function kilnTokens(src) {
  const out = [];
  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(src))) {
    const [text, comment, string, number, ident, space] = m;
    let cls = '';
    if (comment) cls = 'c';
    else if (string) cls = 's';
    else if (number) cls = 'n';
    else if (ident) {
      if (KEYWORDS.has(ident)) cls = 'k';
      else if (TYPES.has(ident)) cls = 't';
      else if (/^[A-Z][A-Z0-9_]+$/.test(ident)) cls = 'u';
      else if (/^[A-Z]/.test(ident)) cls = 't'; // struct names, by convention
      else if (src[TOKEN.lastIndex] === '(') cls = 'f';
    } else if (space) cls = '';
    else cls = 'p';
    out.push([m.index, m.index + text.length, cls]);
  }
  return out;
}

/**
 * Highlight Kiln source. `marks` are [start, end) ranges that get extra
 * classes: "err" (a compile error's wavy underline) unless a third element
 * names others, like [start, end, 'use def'].
 */
export function highlightKiln(src, marks = [], sprites = [], tunes = [], maps = []) {
  const bounds = new Set();
  for (const [a, b] of marks) {
    bounds.add(a);
    bounds.add(b);
  }
  const marksAt = (pos) => marks.filter(([a, b]) => pos >= a && pos < b).map((m) => m[2] ?? 'err');
  let html = '';
  // a sprite's pixels in their colors: [start, end, 'px dark', '--px:#f08c2c']
  const runs = [];
  const pixels = new Map(sprites.filter((s) => s.palette).map((s) => [s.start - 1, s]));
  // a map's cells in the colors of their tiles, as if they were pixels
  for (const m of maps) if (m.tiles) pixels.set(m.start - 1, { ...m, palette: m.tiles.map(averageColor), digits: CELLS });
  // and a tune's notes in a hue for each of the 12 (a held note in its note's)
  const music = new Map(tunes.map((t) => [t.start - 1, t]));
  for (const run of kilnTokens(src)) {
    const tn = music.get(run[0]);
    if (tn) {
      runs.push([run[0], tn.start, 's']);
      let at = tn.start;
      let hue = null;
      for (const w of tuneWords(src.slice(tn.start, tn.end))) {
        const a = tn.start + w.start;
        if (a > at) runs.push([at, a, 's']);
        if (w.kind === 'note') hue = (w.midi % 12) * 30;
        else if (w.kind === 'rest' || w.kind === 'wave') hue = null;
        const style = (w.kind === 'note' || w.kind === 'hold') && hue !== null ? `--h:${hue}` : undefined;
        const cls = { note: 'tn', hold: hue === null ? 's' : 'tn hold', rest: 'tn-rest', bar: 'p', wave: 'tn-wave' }[w.kind] ?? 's';
        runs.push([a, tn.start + w.end, cls, style]);
        at = tn.start + w.end;
      }
      if (at < run[1]) runs.push([at, run[1], 's']);
      continue;
    }
    const sp = pixels.get(run[0]);
    if (!sp) {
      runs.push(run);
      continue;
    }
    runs.push([run[0], sp.start, 's']);
    for (let i = sp.start; i < sp.end; i++) {
      const d = (sp.digits ?? '0123456789abcdef').indexOf(src[i].toLowerCase());
      const c = sp.palette[d];
      runs.push(d >= 0 && c !== undefined ? [i, i + 1, `px ${inkOn(c)}`, `--px:${hex6(c)}`] : [i, i + 1, src[i] === '.' ? 'px-none' : 's']);
    }
    if (sp.end < run[1]) runs.push([sp.end, run[1], 's']);
  }
  for (const [start, end, cls, style] of runs) {
    // split the token wherever an error range begins or ends inside it
    let cuts = [start];
    for (const b of bounds) if (b > start && b < end) cuts.push(b);
    cuts.push(end);
    cuts = [...new Set(cuts)].sort((x, y) => x - y);
    for (let i = 0; i < cuts.length - 1; i++) {
      const a = cuts[i];
      const piece = escapeHtml(src.slice(a, cuts[i + 1]));
      const classes = [cls, ...marksAt(a)].filter(Boolean).join(' ');
      html += classes ? `<span class="${classes}"${style ? ` style="${style}"` : ''}>${piece}</span>` : piece;
    }
  }
  // An error at the very end (e.g. a missing '}') still needs something to underline.
  if (marks.some(([a, , c]) => a >= src.length && !c)) html += '<span class="err"> </span>';
  return html;
}

const WAT_TOKEN = /(\$[\w.|/+]+)|("(?:[^"\\]|\\.)*")|\b((?:i32|i64|f64|f32|v128|f32x4|i32x4|f64x2|i64x2)\.[a-z_0-9]+|local\.\w+|global\.\w+|call|block|loop|if|else|end|br_table|br_if|br|return|drop|select|unreachable)\b|\b(module|func|param|result|local|import|export|memory|global|mut|data|type|offset)\b|(-?\b\d[\w.+-]*|\bnan\b|\binf\b)/g;

/** Highlight a WAT listing line by line. */
export function highlightWat(wat) {
  return wat
    .split('\n')
    .map((line) => {
      const i = line.indexOf(';;');
      const code = i >= 0 ? line.slice(0, i) : line;
      let html = '';
      let last = 0;
      WAT_TOKEN.lastIndex = 0;
      let m;
      while ((m = WAT_TOKEN.exec(code))) {
        html += escapeHtml(code.slice(last, m.index));
        const cls = m[1] ? 'f' : m[2] ? 's' : m[3] ? 't' : m[4] ? 'k' : 'n';
        html += `<span class="${cls}">${escapeHtml(m[0])}</span>`;
        last = m.index + m[0].length;
      }
      html += escapeHtml(code.slice(last));
      if (i >= 0) html += `<span class="c">${escapeHtml(line.slice(i))}</span>`;
      return html;
    })
    .join('\n');
}
