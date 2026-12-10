// Pause and rewind: the worker host keeps a history of saves and frame inputs,
// and rebuilds any frame in it by loading a save and running frames again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { createHost, KEY_EVERY, HISTORY } from '../web/host.js';
import { seededRandom, saveState, loadState, instantiate } from '../src/runtime.js';

const programOf = (src) => {
  const r = compile(src, { exportState: true });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  return { binary: r.binary, traps: r.traps, positions: r.positions, state: r.state, width: r.width, height: r.height };
};
const example = (name) => readFileSync(new URL(`../examples/${name}.kiln`, import.meta.url), 'utf8');

/** A host driven by hand: each call sends one message and returns the reply. */
function driver() {
  let last = null;
  const host = createHost((msg) => (last = msg));
  const send = async (msg) => {
    last = null;
    await host.handle(msg);
    if (last?.type === 'error') throw new Error(last.message);
    return last;
  };
  send.host = host;
  return send;
}

/** Input for frame i: the mouse wanders and presses, keys come and go. */
const inputAt = (i) => ({
  mouseX: (i * 7) % 320,
  mouseY: 60 + ((i * 3) % 120),
  mouseDown: i % 40 < 15,
  keys: [i % 50 < 20 ? 37 : 39, ...(i % 30 < 5 ? [32] : [])],
});

const hash = (px) => {
  if (!px) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i += 4) h = Math.imul(h ^ px[i] ^ (px[i + 1] << 8) ^ (px[i + 2] << 16), 16777619);
  return h >>> 0;
};

/** Run `frames` frames, recording each frame's pixels (and printed lines and sounds). */
async function run(send, program, frames, { seed = 99, from = 0 } = {}) {
  const shots = [];
  const ready = await send({ type: 'start', t: 0, program, input: inputAt(0), sampleRate: 48000, seed });
  shots.push(hash(ready.pixels));
  for (let i = 1; i <= frames; i++) {
    const r = await send({ type: 'frame', t: (from + i) / 60, input: inputAt(from + i) });
    shots.push(hash(r.pixels));
  }
  return shots;
}

test('seeking to any frame in the history gives the same pixels as running to it', async () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.kiln'))) {
    const program = programOf(readFileSync(new URL(file, dir), 'utf8'));
    const send = driver();
    const frames = 75;
    const shots = await run(send, program, frames);
    const paused = await send({ type: 'pause' });
    assert.deepEqual(paused.at, { first: 0, cur: frames, last: frames, t: frames / 60, tLast: frames / 60 }, file);
    // backwards across saves, forwards one by one, and a jump back to the start
    for (const n of [74, 61, 60, 59, 31, 30, 29, 1, 2, 3, 45, 0, 75, 40]) {
      const r = await send({ type: 'seek', frame: n });
      assert.equal(r.at.cur, n, file);
      assert.equal(hash(r.pixels), shots[n], `${file}: frame ${n}`);
    }
  }
});

test('stepping back one frame at a time re-runs each stretch between saves once', async () => {
  const program = programOf(example('sand'));
  const straight = await run(driver(), program, 200);
  const send = driver();
  await run(send, program, 200);
  await send({ type: 'pause' });
  const before = send.host.historyStats();
  const steps = 100;
  for (let n = 199; n >= 200 - steps; n--) {
    const r = await send({ type: 'seek', frame: n });
    assert.equal(r.at.cur, n);
    assert.equal(hash(r.pixels), straight[n], `frame ${n}`);
  }
  const after = send.host.historyStats();
  // without the saves kept between, this would re-run about steps * KEY_EVERY / 2 frames
  const stretches = Math.ceil(steps / KEY_EVERY) + 1;
  assert.ok(after.replayed - before.replayed < stretches * KEY_EVERY, `${after.replayed - before.replayed} frames re-run`);
  assert.ok(after.saves - before.saves < KEY_EVERY, 'only one stretch is kept');
  // and forward again, one frame at a time, from those saves
  for (let n = 200 - steps + 1; n <= 200; n++) assert.equal(hash((await send({ type: 'seek', frame: n })).pixels), straight[n], `frame ${n}`);
});

test('frames run again while rewinding print nothing and play nothing', async () => {
  const program = programOf(`var n = 0;
fn frame(t: float) {
  n += 1;
  print(n);
  if n % 2 == 0 { sound(WAVE_SQUARE, 440.0, 440.0, 0.1, 0.5); }
}`);
  const send = driver();
  await send({ type: 'start', t: 0, program, input: inputAt(0), seed: 1 });
  for (let i = 1; i <= 40; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  await send({ type: 'pause' });
  const r = await send({ type: 'seek', frame: 37 });
  assert.deepEqual(r.lines, []);
  assert.deepEqual(r.sounds, []);
  assert.equal(r.state.find((g) => g.name === 'n').value, '37');
});

test('resuming goes on from the frame shown, and forgets what came after it', async () => {
  const src = example('sand');
  const program = programOf(src);
  // reference: 50 frames, then 20 more with other input
  const ref = driver();
  const a = await run(ref, program, 50, { seed: 5 });
  const send = driver();
  const b = await run(send, program, 90, { seed: 5 }); // went on to 90 ...
  assert.deepEqual(b.slice(0, 51), a);
  await send({ type: 'pause' });
  await send({ type: 'seek', frame: 50 }); // ... rewound to 50
  const resumed = await send({ type: 'resume' });
  assert.deepEqual([resumed.at.cur, resumed.at.last], [50, 50]);
  // both now run the same 20 frames, with input unlike before
  const other = (i) => ({ mouseX: 300 - i, mouseY: 30, mouseDown: true, keys: [] });
  for (let i = 51; i <= 70; i++) {
    const x = await ref.call(null, { type: 'frame', t: i / 60, input: other(i) });
    const y = await send({ type: 'frame', t: i / 60, input: other(i) });
    assert.equal(hash(y.pixels), hash(x.pixels), `frame ${i}`);
  }
  const p = await send({ type: 'pause' });
  assert.equal(p.at.last, 70);
  const back = await send({ type: 'seek', frame: 60 });
  assert.equal(back.at.cur, 60);
});

test('the history keeps the last HISTORY frames', async () => {
  const program = programOf('var n = 0;\nfn frame(t: float) { n += 1; }');
  const send = driver();
  await send({ type: 'start', t: 0, program, input: inputAt(0), seed: 1 });
  const total = HISTORY + 3 * KEY_EVERY + 7;
  for (let i = 1; i <= total; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  const p = await send({ type: 'pause' });
  assert.equal(p.at.last, total);
  assert.ok(total - p.at.first >= HISTORY, `${total - p.at.first} frames kept`);
  assert.ok(total - p.at.first < HISTORY + KEY_EVERY);
  assert.equal(p.at.first % KEY_EVERY, 0);
  const r = await send({ type: 'seek', frame: 0 }); // too old: the oldest kept
  assert.equal(r.at.cur, p.at.first);
  assert.equal(r.state.find((g) => g.name === 'n').value, String(p.at.first));
  assert.equal(r.at.t, p.at.first / 60);
});

test('an edit while paused draws the frame on screen again with the new code', async () => {
  const v1 = `var x = 0;
fn frame(t: float) {
  x += 2;
  clear(0);
  rect(x, 10, 4, 4, 0xff0000);
}`;
  const v2 = v1.replace('0xff0000', '0x00ff00');
  const send = driver();
  await send({ type: 'start', t: 0, program: programOf(v1), input: inputAt(0), seed: 1 });
  for (let i = 1; i <= 40; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  await send({ type: 'pause' });
  await send({ type: 'seek', frame: 25 });
  const r = await send({ type: 'swap', t: 1, program: programOf(v2), paused: true });
  assert.deepEqual(r.at, { first: 24, cur: 25, last: 25, t: 25 / 60, tLast: 25 / 60 });
  assert.equal(r.state.find((g) => g.name === 'x').value, '50', 'frame 25 ran once, not twice');
  const at = (10 * 320 + 50) * 4;
  assert.deepEqual([...r.pixels.subarray(at, at + 3)], [0, 255, 0], 'drawn in the new color, where frame 25 drew');
  // one step back shows frame 24, as the old version left it
  const back = await send({ type: 'seek', frame: 24 });
  assert.equal(back.state.find((g) => g.name === 'x').value, '48');
});

test('a save puts back memory, globals and vector globals; pages that did not change are shared', async () => {
  const r = compile(`var v = f32x4(1.0, 2.0, 3.0, 4.0);
var n = 7;
var big: [int; 50000];
fn main() { big[3] = 9; }`, { exportState: true });
  const inst = await instantiate(r, { print: () => {} });
  inst.main();
  const a = saveState(inst);
  const b = saveState(inst, a);
  assert.ok(b.pages.every((p, i) => p === a.pages[i]), 'nothing changed: every page shared');
  inst.exports.n.value = 100;
  new Int32Array(inst.exports.memory.buffer)[100] = 12345;
  loadState(inst, a);
  assert.equal(inst.exports.n.value, 7);
  assert.equal(new Int32Array(inst.exports.memory.buffer)[100], 0);
  const c = saveState(inst, a);
  assert.ok(c.pages.every((p, i) => p === a.pages[i]));
});

test('seeded random: the same seed gives the same numbers, and a saved state picks up where it was', () => {
  const r = seededRandom(42);
  const first = [r(), r(), r()];
  const s = r.state();
  const more = [r(), r()];
  r.setState(s);
  assert.deepEqual([r(), r()], more);
  const again = seededRandom(42);
  assert.deepEqual([again(), again(), again()], first);
  assert.ok(first.every((x) => x >= 0 && x < 1));
});
