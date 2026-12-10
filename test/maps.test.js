// Tilemaps: tilemap(`...`, tiles) turns a level drawn in the code into a
// Tilemap while compiling, and the prelude's Tilemap methods draw it, read
// it and change it. The playground colors the cells in the code and edits
// them in a map editor.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState } from '../src/runtime.js';
import { format } from '../src/format.js';
import { PALETTE } from '../src/sprites.js';
import { parseMap, mapText } from '../src/maps.js';
import { findMaps, highlightKiln } from '../web/highlight.js';

function build(src, options = {}) {
  const r = compile(src, options);
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  return r;
}

const errorOf = (src) => {
  const r = compile(src);
  assert.equal(r.ok, false, 'should not compile');
  const e = r.errors[0];
  return { message: e.message, at: `${e.span.line}:${e.span.col}`, text: src.slice(e.span.start, e.span.end), hint: e.hint };
};

async function run(src, frames = 0) {
  const lines = [];
  const inst = await instantiate(build(src), { print: (l) => lines.push(l) });
  inst.main?.();
  for (let i = 0; i < frames; i++) inst.frame(i / 60);
  return { lines, inst };
}

/** The screen in a box as rows of one character a pixel: '.' black, else the PALETTE digit. */
function box(inst, x0, y0, w, h) {
  const px = inst.pixels();
  const rows = [];
  for (let y = y0; y < y0 + h; y++) {
    let row = '';
    for (let x = x0; x < x0 + w; x++) {
      const k = (y * 320 + x) * 4;
      const c = (px[k] << 16) | (px[k + 1] << 8) | px[k + 2];
      row += c === 0 ? '.' : PALETTE.indexOf(c).toString(16);
    }
    rows.push(row);
  }
  return rows;
}

// two 2×2 tiles: a white square, and a red corner on see-through
const TILES = 'let WHITE = sprite(`\n  33\n  33\n`);\nlet CORNER = sprite(`\n  5.\n  ..\n`);\nlet TILES = [WHITE, CORNER];\n';

test('the cells of a literal, and the text for new ones in the same layout', () => {
  assert.deepEqual(parseMap('\n    0.1\n    10.\n  ', 2), { rows: [[0, -1, 1], [1, 0, -1]], w: 3, h: 2 });
  assert.deepEqual(parseMap('az', 36).rows, [[10, 35]]);
  assert.deepEqual(parseMap('AZ', 36).rows, [[10, 35]], 'capitals too');
  assert.equal(mapText([[0, -1], [1, 1]], '\n    0.1\n    10.\n  '), '\n    0.\n    11\n  ');
  assert.equal(mapText([[0], [10]], '01'), '0\na');
  const bad = (text, tiles = 2) => {
    const p = parseMap(text, tiles);
    return [p.error, p.offset, p.length];
  };
  assert.deepEqual(bad('  '), ['a map needs at least one row of cells', 0, 2]);
  assert.deepEqual(bad('01\n\n10'), ['an empty line inside a map', 3, 0]);
  assert.deepEqual(bad('0120'), ["'2' is past the end of this map's tiles, which has 2", 2, 1]);
  assert.deepEqual(bad('0 1'), ['a space inside a row of a map', 1, 1]);
  assert.deepEqual(bad('0#1'), ["'#' isn't a cell", 1, 1]);
  assert.deepEqual(bad('01\n  0'), ['row 2 of this map is 1 cell wide, but row 1 is 2', 5, 1]);
  assert.match(bad('.'.repeat(129))[0], /at most 128 cells on a side, and this one is 129×1/);
});

test('tilemap() makes a Tilemap while compiling: its size, and its cells to read and change', async () => {
  const src = `${TILES}let M = tilemap(\`
  0.1
  110
\`, TILES);
fn level() -> Tilemap { return tilemap(\`01\`, TILES); }
fn main() {
  print(M.w, M.h, M.tw, M.th, M.tile_count);
  print(M.tile(0, 0), M.tile(1, 0), M.tile(2, 0), M.tile(-1, 0), M.tile(3, 0), M.tile(0, 2));
  print(M.tile_at(5, 0), M.tile_at(0, 3), M.tile_at(-1, 0), M.tile_at(6, 0));
  print(M.count(1), M.count(0), M.count(-1));
  M.set(1, 0, 0);
  M.set(9, 9, 0);
  print(M.tile(1, 0), M.count(-1));
  M.reset();
  print(M.tile(1, 0), M.count(-1));
  print(level().at == level().at, level().at != M.at);
}`;
  const { lines } = await run(src);
  assert.deepEqual(lines, [
    '3 2 2 2 2',
    '0 -1 1 -1 -1 -1',
    '1 1 -1 -1',
    '3 2 1',
    '0 0',
    '-1 1',
    'true true',
  ]);
});

test('draw: each cell its tile, empty cells and see-through pixels left alone, and only what is on the screen', async () => {
  const src = `${TILES}let M = tilemap(\`
  0.1
  110
\`, TILES);
fn main() {
  clear(0);
  M.draw(1, 1);
  M.draw(-3, 10);
  M.draw(316, 20);
}`;
  const { inst } = await run(src);
  assert.deepEqual(box(inst, 0, 0, 8, 6), [
    '........',
    '.33..5..',
    '.33.....',
    '.5.5.33.',
    '.....33.',
    '........',
  ]);
  // two columns off the left edge, and the rest of the map past the right one
  assert.deepEqual(box(inst, 0, 10, 4, 4), ['.5..', '....', '.33.', '.33.']);
  assert.deepEqual(box(inst, 314, 20, 6, 4), ['..33..', '..33..', '..5.5.', '......']);
});

test('the tiles: a list of sprites or a let array of them, all one size', () => {
  const ok = (tiles) => compile(`${TILES}let M = tilemap(\`01\`, ${tiles});\nfn main() {}`).ok;
  assert.ok(ok('TILES'));
  assert.ok(ok('[CORNER, WHITE]'));
  assert.ok(ok('[sprite(`1`), sprite(`2`)]'));
  const tiles37 = `let MANY = [${Array(37).fill('WHITE').join(', ')}];\n`;
  const cases = [
    [`${TILES}let M = tilemap(\`01\`, [1, 2]);`, "a map's tiles are sprites, not an int", '1'],
    [`${TILES}var VT = [WHITE, CORNER];\nfn main() { let M = tilemap(\`01\`, VT); }`, "'VT' can't be a map's tiles: they could change while the program runs, so it must be declared with 'let'", 'VT'],
    [`${TILES}let ODD = [WHITE, sprite(\`1\`)];\nlet M = tilemap(\`01\`, ODD);`, "a map's tiles are all one size, but tile 1 is 1×1 and tile 0 is 2×2", 'ODD'],
    [`${TILES}${tiles37}let M = tilemap(\`01\`, MANY);`, "a map has 1 to 36 tiles (0-9, then a-z), and this one has 37", 'MANY'],
    [`${TILES}let M = tilemap(\`01\`, WHITE);`, "a map's tiles can't be a Sprite", 'WHITE'],
    [`${TILES}let M = tilemap(\`01\`);`, "'tilemap' takes 2 arguments but 1 was given", 'tilemap(`01`)'],
    [`${TILES}let M = tilemap(3, TILES);`, "a map's cells are written as a string, not an int", '3'],
  ];
  for (const [src, message, text] of cases) {
    const e = errorOf(`${src}\nfn main() {}`);
    assert.equal(e.message, message);
    assert.equal(e.text, text, message);
  }
});

test('mistakes in a map point at the cell', () => {
  const e = errorOf(`${TILES}let M = tilemap(\`
  0.1
  1#0
\`, TILES);\nfn main() {}`);
  assert.deepEqual([e.message, e.at, e.text], ["'#' isn't a cell", '12:4', '#']);
  assert.equal(e.hint, 'use 0-1 for a tile (0 is the first), or . for an empty cell');
  const wide = errorOf(`${TILES}let M = tilemap(\`
  01
  010
\`, TILES);\nfn main() {}`);
  assert.deepEqual([wide.message, wide.at, wide.text], ['row 2 of this map is 3 cells wide, but row 1 is 2', '12:3', '010']);
  const past = errorOf(`${TILES}let M = tilemap(\`01x\`, TILES);\nfn main() {}`);
  assert.deepEqual([past.message, past.text, past.hint], ["'x' is past the end of this map's tiles, which has 2", 'x', 'use 0-1 for a tile, or . for an empty cell']);
});

test('a running program keeps its changes to a map through edits elsewhere, and starts over when the map is edited', async () => {
  const T = 'let A = sprite(`1`);\nlet B = sprite(`2`);\nlet TILES = [A, B];\n';
  const v1 = `${T}let M = tilemap(\`\n  0110\n\`, TILES);\nvar cur: Tilemap;\nvar levels: [Tilemap; 1];\nvar score = 0;\nfn main() { cur = M; levels[0] = M; M.set(1, 0, -1); }\nfn frame(t: float) { print(M.count(1), cur.count(1), levels[0].count(1), cur.at, score); }`;
  const lines = [];
  let prev = await instantiate(build(v1, { exportState: true }), { print: (l) => lines.push(l) });
  prev.main();
  prev.frame(0);
  const edit = async (src) => {
    const next = await instantiate(build(src, { exportState: true }), { print: (l) => lines.push(l) });
    transferState(prev, next);
    next.frame(0);
    prev = next;
  };
  await edit(v1.replace('var score = 0;', 'var score = 5;'));
  const above = v1.replace('let M = tilemap', 'let N = tilemap(`00`, TILES);\nlet M = tilemap');
  await edit(above);
  await edit(above.replace('0110', '0111'));
  assert.deepEqual(lines, [
    '1 1 1 0 0',
    '1 1 1 0 0', // the cell taken away stays gone
    '1 1 1 2 0', // a map added above moves this one's cells along, and the globals follow
    '3 3 3 2 0', // the map itself edited: as the code has it now
  ]);
});

test('the playground learns each map\'s tiles, even while its cells are being typed', () => {
  const src = `${TILES}let M = tilemap(\`\n  01\n\`, TILES);\nfn main() { tilemap(\`0\`, [CORNER]).draw(0, 0); }`;
  const r = build(src);
  const white = { w: 2, h: 2, colors: Array(4).fill(PALETTE[3]) };
  const corner = { w: 2, h: 2, colors: [PALETTE[5], -1, -1, -1] };
  assert.deepEqual(r.maps.map((m) => [src.slice(m.start, m.end), m.tiles]), [['`\n  01\n`', [white, corner]], ['`0`', [corner]]]);
  const typing = compile(src.replace('  01\n', '  0z\n'));
  assert.equal(typing.ok, false);
  assert.deepEqual(typing.maps.map((m) => m.tiles.length), [2, 1], 'the map editor can still draw while the text is wrong');
  assert.ok(!build('fn main() { clear(1); }').wat.includes('__map'), 'a program without maps is as before');
});

test('the editor finds the literals and shows each cell in its tile\'s color, and the formatter leaves them alone', () => {
  const src = 'let M = tilemap(`\n  0.1\n`, TILES);\n// tilemap(`1`, T)\nlet N = tilemap( `0`, [A]);\nlet O = tilemap(`1';
  const found = findMaps(src);
  assert.deepEqual(found.map((m) => [src.slice(m.start, m.end), m.closed]), [['\n  0.1\n', true], ['0', true], ['1', false]]);
  const tiles = [{ w: 2, h: 1, colors: [0xff0000, 0x0000ff] }, { w: 1, h: 2, colors: [0x00ff00, -1] }];
  const html = highlightKiln(src, [], [], [], [{ ...found[0], tiles }]);
  assert.match(html, /<span class="px (light|dark)" style="--px:#800080">0<\/span><span class="px-none">\.<\/span><span class="px (light|dark)" style="--px:#00ff00">1<\/span>/);
  assert.match(html, /<span class="s">`0`<\/span>/, 'a map whose tiles are not known yet is a plain string');
  const messy = 'fn main() {\n      let M = tilemap(`\n   0.0\n      ...\n  `,[A]);\n  M.draw(0,0);\n}\n';
  const out = format(messy);
  assert.ok(out.ok);
  assert.ok(out.text.includes('let M = tilemap(`\n   0.0\n      ...\n  `, [A]);'), out.text);
  const maze = readFileSync(new URL('../examples/maze.kiln', import.meta.url), 'utf8');
  const r = build(maze);
  assert.deepEqual(r.maps.map((m) => m.tiles.length), [5]);
  assert.equal(format(maze).text, maze);
});
