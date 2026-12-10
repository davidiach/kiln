// Tilemaps: levels drawn in the code.
//
//   let TILES = [WALL, COIN, BUSH];
//   let CAVE = tilemap(`
//     00000000
//     0..1...0
//     0..00.20
//     00000000
//   `, TILES);
//
// Each character is a cell: 0-9 and then a-z pick a tile from the list (0
// is the first), and . leaves the cell empty. As with sprites, whitespace
// around each row is ignored. The checker turns the literal into a Tilemap:
// its size, the size of its tiles, where its cells start in the prelude's
// __map_cells (one int per cell, -1 for empty, which the program can change)
// and where its tiles start in __map_tiles. The playground's map editor reads
// and writes the same text with parseMap and mapText.

import { layoutRows } from './sprites.js';

export const CELLS = '0123456789abcdefghijklmnopqrstuvwxyz';
export const MAX_MAP = 128; // cells on a side

/**
 * The rows of a map literal's text: { rows, w, h } with rows as arrays of
 * tile indices (-1: empty), or { error, offset, length, hint } where offset
 * is into the text. `tiles` is how many tiles the map has.
 */
export function parseMap(text, tiles = CELLS.length) {
  const lines = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length;
    lines.push({ text: line.trim(), at: at + lead });
    at += line.length + 1;
  }
  const first = lines.findIndex((l) => l.text);
  if (first < 0) return { error: 'a map needs at least one row of cells', offset: 0, length: text.length, hint: 'write a row like 00.1.00 (0 is the first tile, . is empty)' };
  const last = lines.findLastIndex((l) => l.text);
  const rows = [];
  let w = 0;
  const range = tiles > 1 ? `0-${CELLS[tiles - 1]}` : '0';
  for (let k = first; k <= last; k++) {
    const { text: row, at: start } = lines[k];
    if (!row) return { error: 'an empty line inside a map', offset: start, length: 0, hint: 'write a row of dots (.) for a row of empty cells' };
    const cells = [];
    for (let i = 0; i < row.length; i++) {
      const ch = row[i].toLowerCase();
      const v = CELLS.indexOf(ch);
      if (ch === '.') cells.push(-1);
      else if (v >= 0 && v < tiles) cells.push(v);
      else {
        const where = { offset: start + i, length: 1 };
        if (v >= 0) return { error: `'${row[i]}' is past the end of this map's tiles, which has ${tiles}`, ...where, hint: `use ${range} for a tile, or . for an empty cell` };
        if (ch === ' ' || ch === '\t') return { error: 'a space inside a row of a map', ...where, hint: 'write . for an empty cell' };
        return { error: `'${row[i]}' isn't a cell`, ...where, hint: `use ${range} for a tile (0 is the first), or . for an empty cell` };
      }
    }
    if (rows.length && cells.length !== w) {
      return { error: `row ${rows.length + 1} of this map is ${cells.length} cell${cells.length === 1 ? '' : 's'} wide, but row 1 is ${w}`, offset: start, length: row.length, hint: 'every row needs the same number of cells: pad it with dots (.)' };
    }
    w = cells.length;
    rows.push(cells);
  }
  if (w > MAX_MAP || rows.length > MAX_MAP) return { error: `a map can be at most ${MAX_MAP} cells on a side, and this one is ${w}×${rows.length}`, offset: 0, length: text.length };
  return { rows, w, h: rows.length };
}

/** The text of a map literal with these rows (tile indices, -1: empty), laid out like `old`. */
export function mapText(rows, old = '\n') {
  return layoutRows(rows.map((r) => r.map((v) => (v < 0 ? '.' : CELLS[v])).join('')), old);
}
