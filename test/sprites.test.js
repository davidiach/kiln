// Sprites: sprite(`...`) turns pixel art written in the code into a Sprite
// while compiling, and the prelude's Sprite methods draw it. The playground
// colors the pixels in the code and edits them in a pixel editor.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState } from '../src/runtime.js';
import { format } from '../src/format.js';
import { PALETTE, parseSprite, spriteText } from '../src/sprites.js';
import { findSprites, highlightKiln } from '../web/highlight.js';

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

/** Run main() and give the screen as rows of 'rrggbb' (or '.' for black) in a box. */
async function screen(src, x0, y0, w, h) {
  const inst = await instantiate(build(src), { print: () => {} });
  inst.main();
  const px = inst.pixels();
  const rows = [];
  for (let y = y0; y < y0 + h; y++) {
    const row = [];
    for (let x = x0; x < x0 + w; x++) {
      const k = (y * 320 + x) * 4;
      const c = (px[k] << 16) | (px[k + 1] << 8) | px[k + 2];
      row.push(c === 0 ? '.' : c.toString(16).padStart(6, '0'));
    }
    rows.push(row.join(' '));
  }
  return rows;
}

const O = PALETTE[6].toString(16); // orange
const W = PALETTE[3].toString(16); // white

test('a string in backticks is raw and can span lines', async () => {
  const lines = [];
  const inst = await instantiate(build('fn main() {\n  print(`a\\n\n  "b"`);\n  print(len(`xy`));\n}'), { print: (l) => lines.push(l) });
  inst.main();
  assert.deepEqual(lines, ['a\\n\n  "b"', '2']);
  // what comes after it is on the right line
  assert.equal(errorOf('fn main() {\n  let s = `\n\n`;\n  nope();\n}').at, '5:3');
  assert.match(errorOf('fn main() { let s = `abc; }').message, /unterminated string literal/);
});

test('sprite() makes a Sprite while compiling: its size, and where its pixels are', async () => {
  const src = `let A = sprite(\`
    .6.
    636
\`);
let B = sprite(\`3\`);
let C = sprite(\`
  .6.
  636
\`);
fn main() {
  print(A.w, A.h, A.at, B.w, B.h, B.at, C.at);
  print(A.pixel(0, 0), A.pixel(1, 1) == ${PALETTE[3]}, A.pixel(3, 0), A.pixel(-1, 0));
}`;
  const lines = [];
  const inst = await instantiate(build(src), { print: (l) => lines.push(l) });
  inst.main();
  // the same picture twice is kept once
  assert.deepEqual(lines, ['3 2 0 1 1 6 0', '-1 true -1 -1']);
});

test('draw, flipped, scaled and in one color, leaving the see-through pixels alone', async () => {
  const sprite = 'let S = sprite(`\n  66.\n  .33\n`);';
  const draw = (call) => screen(`${sprite}\nfn main() { clear(0); ${call} }`, 0, 0, 4, 2);
  assert.deepEqual(await draw('S.draw(1, 0);'), [`. ${O} ${O} .`, `. . ${W} ${W}`]);
  assert.deepEqual(await draw('S.draw_flipped(1, 0);'), [`. . ${O} ${O}`, `. ${W} ${W} .`]);
  assert.deepEqual(await draw('S.draw_color(0, 0, 0x123456);'), ['123456 123456 . .', '. 123456 123456 .']);
  assert.deepEqual(await screen(`${sprite}\nfn main() { clear(0); S.draw_scaled(0, 0, 2); }`, 0, 0, 6, 2), [
    `${O} ${O} ${O} ${O} . .`,
    `${O} ${O} ${O} ${O} . .`,
  ]);
  assert.deepEqual(await screen(`${sprite}\nfn main() { clear(0); S.draw_scaled_flipped(0, 0, 2); }`, 0, 2, 6, 1), [`${W} ${W} ${W} ${W} . .`]);
  // half off any edge is fine
  const edges = 'fn main() { for p in [-1, 318, 400, -9] { S.draw(p, 0); S.draw(0, p); S.draw_flipped(p, p); S.draw_color(p, 239, 1); S.draw_scaled(p, p, 3); } }';
  await screen(`${sprite}\n${edges.replace('for p in [-1, 318, 400, -9]', 'for p in -9..400')}`, 0, 0, 1, 1);
  assert.deepEqual(await screen(`${sprite}\nfn main() { clear(0); S.draw(-1, -1); }`, 0, 0, 2, 1), [`${W} ${W}`]);
  assert.deepEqual(await screen(`${sprite}\nfn main() { clear(0); S.draw(318, 239); }`, 318, 239, 2, 1), [`${O} ${O}`]);
});

test('a palette of its own: a list of colors, or a let array of them', async () => {
  const listed = await screen('let S = sprite(`010`, [0x102030, 0xffeedd]);\nfn main() { clear(0); S.draw(0, 0); }', 0, 0, 3, 1);
  assert.deepEqual(listed, ['102030 ffeedd 102030']);
  const named = await screen('let P = [0x0000ff, 0x00ff00];\nlet S = sprite(`.1`, P);\nfn main() { clear(0); S.draw(0, 0); }', 0, 0, 2, 1);
  assert.deepEqual(named, ['. 00ff00']);
});

test('mistakes in a sprite point at the pixel', () => {
  assert.deepEqual(errorOf('let A = sprite(`\n  ..x.\n`);'), { message: "'x' isn't a pixel", at: '2:5', text: 'x', hint: 'use 0-9 or a-f for a color of the palette, or . for none' });
  const ragged = errorOf('let A = sprite(`\n  ....\n  ...\n`);');
  assert.equal(ragged.message, 'row 2 of this sprite is 3 pixels wide, but row 1 is 4');
  assert.deepEqual([ragged.at, ragged.text], ['3:3', '...']);
  assert.match(ragged.hint, /pad it with dots/);
  assert.equal(errorOf('let A = sprite(`\n  ..\n\n  ..\n`);').message, 'an empty line inside a sprite');
  assert.equal(errorOf('let A = sprite(`  `);').message, 'a sprite needs at least one row of pixels');
  assert.equal(errorOf('let A = sprite(`.. 1`);').message, 'a space inside a row of a sprite');
  const past = errorOf('let A = sprite(`\n  .2\n`, [1, 2]);');
  assert.deepEqual([past.message, past.at, past.hint], ["'2' is past the end of this sprite's palette, which has 2 colors", '2:4', 'use 0-1, or . for none']);
  assert.match(errorOf('let A = sprite(3);').message, /pixels are written as a string, not an int/);
  assert.match(errorOf('var P = [1, 2];\nlet A = sprite(`1`, P);').message, /'P' can't be a palette: .*'let'/);
  assert.match(errorOf(`let A = sprite(\`1\`, [${Array(17).fill(1).join(', ')}]);`).message, /1 to 16 colors \(0-9 and a-f\), and this one has 17/);
  assert.match(errorOf('let A = sprite(`1`, [1.5]);').message, /colors are ints/);
  assert.match(errorOf('let A = sprite();').message, /takes 1 or 2 arguments but 0 were given/);
  assert.match(errorOf('fn main() { let s = "1"; let A = sprite(s); }').message, /must be known while compiling/);
});

test('the playground learns where the sprites are, and a program without any is as before', () => {
  const src = 'let A = sprite(`\n  77\n`);\nfn main() { A.draw(0, 0); sprite(`1`, [1, 2]).draw(0, 0); }';
  const r = build(src);
  assert.deepEqual(
    r.sprites.map((s) => [src.slice(s.start, s.end), s.w, s.h, s.palette.length]),
    [['`\n  77\n`', 2, 1, 16], ['`1`', 1, 1, 2]],
  );
  assert.deepEqual(r.state, null);
  const live = build(src, { exportState: true });
  assert.deepEqual(live.state.sprites, [[2, 1, 0], [1, 1, 2]]);
  // also when something else is wrong
  assert.equal(compile(`${src}\nfn oops() { nope(); }`).sprites.length, 2);
  const plain = build('fn main() { clear(1); }');
  assert.ok(!plain.wat.includes('__sprite_pixels'));
});

test('a global holding a sprite keeps holding it when an edit moves the sprites', async () => {
  const v1 = 'let A = sprite(`11`);\nlet B = sprite(`22`);\nvar cur: Sprite;\nvar mine = Sprite(1, 1, 0);\nfn main() { cur = B; }\nfn frame(t: float) { print(cur.w, cur.at, cur.pixel(0, 0) == ' + PALETTE[2] + ', mine.at); }';
  // A grows, so B's pixels move along
  const v2 = v1.replace('sprite(`11`)', 'sprite(`1111`)');
  const a = await instantiate(build(v1, { exportState: true }), { print: () => {} });
  a.main();
  const lines = [];
  const b = await instantiate(build(v2, { exportState: true }), { print: (l) => lines.push(l) });
  transferState(a, b);
  b.frame(0);
  assert.deepEqual(lines, ['2 4 true 0']);
});

test('the rows of a literal, and the text for new ones in the same layout', () => {
  const p = parseSprite('\n    .6\n    3.\n  ');
  assert.deepEqual(p, { rows: [[-1, 6], [3, -1]], w: 2, h: 2 });
  assert.equal(spriteText([[1, -1, 15]], '\n    .6\n    3.\n  '), '\n    1.f\n  ');
  assert.equal(spriteText([[1], [2]], '12'), '1\n2');
  assert.equal(parseSprite('..g').error, "'g' isn't a pixel");
  assert.deepEqual(parseSprite('AB'), { rows: [[10, 11]], w: 2, h: 1 });
});

test('the editor finds the literals and shows their pixels in color', () => {
  const src = 'let A = sprite(`\n  .6\n`);\n// sprite(`1`)\nlet B = sprite( `0`, [0x112233]);\nlet C = sprite(`0`, PAL);\nlet D = sprite(`7';
  const found = findSprites(src);
  assert.deepEqual(
    found.map((s) => [src.slice(s.start, s.end), s.closed, s.palette]),
    [['\n  .6\n', true, undefined], ['0', true, [0x112233]], ['0', true, null], ['7', false, undefined]],
  );
  const html = highlightKiln(src, [], [{ ...found[0], palette: PALETTE }, found[1]]);
  assert.match(html, /<span class="px-none">\.<\/span><span class="px dark" style="--px:#f08c2c">6<\/span>/);
  assert.match(html, /<span class="px light" style="--px:#112233">0<\/span>/);
  assert.match(html, /<span class="s">`0`<\/span>/, 'a palette by name is colored once compiled');
});

test('the formatter leaves the pixels as they are, and so does every example', () => {
  const src = 'fn main() {\n      let A = sprite(`\n    ..7\n      7..\n  `);\n  A.draw(1,2);\n}\n';
  const out = format(src);
  assert.ok(out.ok);
  assert.ok(out.text.includes('let A = sprite(`\n    ..7\n      7..\n  `);'), out.text);
  assert.ok(out.text.includes('A.draw(1, 2);'));
  const meadow = readFileSync(new URL('../examples/meadow.kiln', import.meta.url), 'utf8');
  assert.equal(build(meadow).sprites.length, 6);
});
