// Breakpoints while a program runs: a build with { breaks: lines } calls the
// host before statements on those lines. The host notes the first one a frame
// reaches, and the playground pauses after that frame to step through it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { instantiate } from '../src/runtime.js';
import { createHost } from '../web/host.js';

const SRC = `struct V { x: int }
impl V {
  fn twice(self) -> int { return self.x * 2; }
}
var n = 0;
fn main() {
  n = V(1).twice();
}
fn frame(t: float) {
  for i in 0..3 {
    n += V(i).twice();
  }
  while n > 100 { n -= 100; }
}`;

const build = (src, breaks, options = {}) => {
  const r = compile(src, { exportState: true, breaks, ...options });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  return r;
};

async function hitsOf(src, breaks) {
  const hits = [];
  const inst = await instantiate(build(src, breaks), { print: () => {}, onBreak: (line) => hits.push(line) });
  inst.main();
  const main = hits.splice(0);
  inst.frame(0.1);
  return { main, frame: hits };
}

test('only the lines with breakpoints say when they run', async () => {
  assert.deepEqual(await hitsOf(SRC, [11]), { main: [], frame: [11, 11, 11] });
  // a loop's line runs at each test of it, the last one included
  assert.deepEqual(await hitsOf(SRC, [10]), { main: [], frame: [10, 10, 10, 10] });
  assert.deepEqual(await hitsOf(SRC, [13, 7]), { main: [7], frame: [13] });
  // lines with nothing to run, or nothing of your own, never do
  assert.deepEqual(await hitsOf(SRC, [1, 5, 9, 14, 99]), { main: [], frame: [] });
});

test('a function with a breakpoint is called, not inlined, so it can say it ran', async () => {
  assert.ok(build(SRC, []).wat.includes('inlined V.twice'));
  const r = build(SRC, [3]);
  assert.ok(!r.wat.includes('inlined V.twice'));
  assert.deepEqual((await hitsOf(SRC, [3])).frame, [3, 3, 3]);
});

test('without breakpoints the build is the same as before, byte for byte', () => {
  for (const name of ['snake', 'sand', 'synth']) {
    const src = readFileSync(new URL(`../examples/${name}.kiln`, import.meta.url), 'utf8');
    const plain = compile(src, { exportState: true });
    assert.deepEqual(build(src, []).binary, plain.binary, name);
    assert.ok(!plain.wat.includes('__break'));
  }
});

// ------------------------------------------------------------- through the host

const programOf = (r) => ({ binary: r.binary, traps: r.traps, positions: r.positions, state: r.state, width: r.width, height: r.height });
const hash = (px) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i += 4) h = Math.imul(h ^ px[i] ^ (px[i + 1] << 8) ^ (px[i + 2] << 16), 16777619);
  return h >>> 0;
};
const inputAt = (i) => ({ mouseX: (i * 7) % 320, mouseY: 60 + ((i * 3) % 120), mouseDown: i % 40 < 15, keys: [i % 50 < 20 ? 37 : 39] });

function driver() {
  let last = null;
  const host = createHost((msg) => (last = msg));
  return async (msg) => {
    last = null;
    await host.handle(msg);
    if (last?.type === 'error') throw new Error(last.message);
    return last;
  };
}

test('a frame that reaches a breakpoint says which line, the first it reached', async () => {
  const src = `var x = 0;
fn frame(t: float) {
  x += 1;
  if x % 5 == 0 {
    x += 0;
  }
  if x == 7 {
    x += 0;
  }
}`;
  const send = driver();
  await send({ type: 'start', t: 0, program: programOf(build(src, [5, 8])), input: inputAt(0), seed: 1 });
  const hits = [];
  for (let i = 1; i <= 12; i++) hits.push((await send({ type: 'frame', t: i / 60, input: inputAt(i) })).hit?.line ?? null);
  assert.deepEqual(hits, [null, null, null, null, 5, null, 8, null, null, 5, null, null]);
  // frames run again while rewinding don't
  await send({ type: 'pause' });
  assert.equal((await send({ type: 'seek', frame: 3 })).hit, undefined);
});

test('new breakpoints go into the running program without losing its history', async () => {
  const src = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const lineOf = (s) => src.slice(0, src.indexOf(s)).split('\n').length;
  const reference = driver();
  await reference({ type: 'start', t: 0, program: programOf(build(src, [])), input: inputAt(0), seed: 3 });
  const shots = [];
  for (let i = 1; i <= 70; i++) shots.push(hash((await reference({ type: 'frame', t: i / 60, input: inputAt(i) })).pixels));

  const send = driver();
  await send({ type: 'start', t: 0, program: programOf(build(src, [])), input: inputAt(0), seed: 3 });
  for (let i = 1; i <= 40; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  const line = lineOf('rect(c.x * SIZE + 1');
  const swapped = await send({ type: 'swap', t: 40 / 60, program: programOf(build(src, [line])), input: inputAt(40), keep: true });
  assert.equal(swapped.at.first, 0, 'the history is still there');
  const next = await send({ type: 'frame', t: 41 / 60, input: inputAt(41) });
  assert.deepEqual(next.hit, { line });
  assert.equal(hash(next.pixels), shots[40], 'and the program carries on the same');
  // rewinding still reaches back before the swap
  await send({ type: 'pause' });
  assert.equal(hash((await send({ type: 'seek', frame: 10 })).pixels), shots[9]);
  // a version laid out differently can't keep it: it starts again from the frame shown
  const other = await send({ type: 'swap', t: 10 / 60, program: programOf(build(`var extra = 0;\n${src}`, [])), input: inputAt(10), keep: true, paused: true });
  assert.equal(other.at.first, 9);
});
