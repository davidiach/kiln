// Watchpoints: the playground can watch some globals while the program runs.
// The host compares them before and after each frame and says which one a
// frame changed; stepping through that frame with the same names stops right
// after the statement that changed one, naming it with its old and new value.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { instantiate, saveState, loadState, globalWatcher, inspectState } from '../src/runtime.js';
import { debugFrame } from '../src/debug.js';
import { createHost } from '../web/host.js';

const SRC = `struct P { x: int, y: int }
var score = 0;
var pos = P(0, 0);
var name = "a";
var spin = f32x4(0.0, 0.0, 0.0, 0.0);
fn bump(k: int) -> int {
  score += k;
  return score;
}
fn frame(t: float) {
  let a = 1;
  pos.x += 1;
  let b = bump(2) + bump(3);
  name = "b";
  score -= 5;
  score += 1;
}`;

const build = (src, options = {}) => {
  const r = compile(src, { exportState: true, ...options });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  return r;
};

/** Run the frame of `src` up to a goal, each time from the same start. */
async function stepper(src) {
  const inst = await instantiate(build(src, { debug: true }), { print: () => {} });
  inst.main();
  const start = saveState(inst);
  return (goal) => {
    loadState(inst, start);
    return debugFrame(inst, 0.5, goal);
  };
}

/**
 * Every stop of a frame when continuing with these globals watched: where it
 * stopped (`at`, the stack) and what changed, on which line of which function.
 */
async function changes(src, watch) {
  const run = await stepper(src);
  const stops = [];
  let at = null;
  for (;;) {
    const s = run({ after: at?.step ?? 0, depth: -1, watch });
    if (s.done) return { stops, last: s.changed ?? null };
    stops.push({ step: s.step, at: s.line, stack: s.stack.map((f) => f.fn).join('>'), ...s.changed });
    at = s;
  }
}

test('a watcher reads globals cheaply and shows them as they were', async () => {
  const inst = await instantiate(build(SRC), { print: () => {} });
  inst.main();
  const w = globalWatcher(inst, ['name', 'pos', 'score', 'nothing']);
  assert.deepEqual(w.names, ['score', 'pos', 'name'], 'in the order of the program, only its own');
  const before = w.sample();
  assert.equal(w.changed(before, w.sample()), -1);
  inst.frame(0.5);
  const after = w.sample();
  assert.equal(w.changed(before, after), 0);
  assert.deepEqual(
    [0, 1, 2].map((i) => [w.text(i, before), w.text(i, after)]),
    [
      ['0', '1'],
      ['P(0, 0)', 'P(1, 0)'],
      ['"a"', '"b"'],
    ],
  );
  // a vector's lanes aren't read, so the State tab offers no watch for it
  const watchable = Object.fromEntries(inspectState(inst).map((e) => [e.name, e.watchable]));
  assert.deepEqual(watchable, { score: true, pos: true, name: true, spin: false });
});

test('continuing stops right after each statement that changes a watched global', async () => {
  const { stops, last } = await changes(SRC, ['score']);
  assert.deepEqual(stops, [
    // inside bump(), before its next statement: score changed on line 7
    { step: 5, at: 8, stack: 'frame>bump', name: 'score', from: '0', to: '2', line: 7, fn: 'bump' },
    { step: 7, at: 8, stack: 'frame>bump', name: 'score', from: '2', to: '5', line: 7, fn: 'bump' },
    { step: 10, at: 16, stack: 'frame', name: 'score', from: '5', to: '0', line: 15, fn: 'frame' },
  ]);
  // the frame's last statement changed it too: the frame ends with that change
  assert.deepEqual(last, { name: 'score', from: '0', to: '1', line: 16, fn: 'frame' });
});

test('a struct field or a string changing counts, and several globals can be watched', async () => {
  const one = await changes(SRC, ['pos']);
  assert.deepEqual(one.stops, [{ step: 3, at: 13, stack: 'frame', name: 'pos', from: 'P(0, 0)', to: 'P(1, 0)', line: 12, fn: 'frame' }]);
  assert.equal(one.last, null);
  const all = await changes(SRC, ['score', 'pos', 'name']);
  assert.deepEqual(
    all.stops.map((s) => `${s.name} line ${s.line}`),
    ['pos line 12', 'score line 7', 'score line 7', 'name line 14', 'score line 15'],
  );
  assert.equal(all.last.line, 16);
});

test('stepping back with a watch goes to the change before', async () => {
  const run = await stepper(SRC);
  const back = run({ before: 9, depth: -1, watch: ['score'] });
  assert.deepEqual(back, { back: 7 });
  // what the host does next: run up to that step again
  const s = run({ after: back.back - 1, depth: Infinity, watch: ['score'] });
  assert.equal(s.step, 7);
  assert.deepEqual(s.changed, { name: 'score', from: '2', to: '5', line: 7, fn: 'bump' });
  // with nothing watched, the same goal stops at no change
  assert.equal(run({ after: 6, depth: Infinity }).changed, undefined);
});

// ------------------------------------------------------------- through the host

const programOf = (r) => ({ binary: r.binary, traps: r.traps, positions: r.positions, state: r.state, width: r.width, height: r.height, debug: r.debug });
const inputAt = (i) => ({ mouseX: (i * 7) % 320, mouseY: 60 + ((i * 3) % 120), mouseDown: i % 40 < 15, keys: [i % 50 < 20 ? 37 : 39] });

function driver() {
  let last = null;
  const host = createHost((msg) => (last = msg), { debugFrame });
  return async (msg) => {
    last = null;
    await host.handle(msg);
    if (last?.type === 'error') throw new Error(last.message);
    return last;
  };
}

test("a frame that changes a watched global says so; one that puts it back doesn't", async () => {
  const src = `var n = 0;
var level = 1;
fn frame(t: float) {
  n += 1;
  level += 1;
  level -= 1;
  if n % 4 == 0 {
    level += 1;
  }
}`;
  const send = driver();
  await send({ type: 'start', t: 0, program: programOf(build(src)), input: inputAt(0), seed: 1 });
  const hits = [];
  for (let i = 1; i <= 9; i++) hits.push((await send({ type: 'frame', t: i / 60, input: inputAt(i), watch: ['level'] })).hit?.watch ?? null);
  assert.deepEqual(hits, [null, null, null, 'level', null, null, null, 'level', null]);
  // only while watched: frame 12 changes it too
  for (let i = 10; i <= 12; i++) assert.equal((await send({ type: 'frame', t: i / 60, input: inputAt(i), watch: [] })).hit, null);

  // stepping through the frame that changed it stops at the line that did, not at the one undone
  await send({ type: 'pause' });
  await send({ type: 'seek', frame: 8 });
  const r = await send({ type: 'debug', goal: { after: 0, depth: -1, watch: ['level'] }, program: programOf(build(src, { debug: true })) });
  assert.equal(r.stop.changed.line, 5, 'the first change in the frame, even one undone later');
  const next = await send({ type: 'debug', goal: { after: r.stop.step, depth: -1, watch: ['level'] } });
  assert.equal(next.stop.changed.line, 6);
  const last = await send({ type: 'debug', goal: { after: next.stop.step, depth: -1, watch: ['level'] } });
  assert.deepEqual(last.stop.changed, { name: 'level', from: '2', to: '3', line: 8, fn: 'frame' });
});

test('watching costs a running program nothing it would notice', async () => {
  const src = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const plain = driver();
  const watching = driver();
  const program = programOf(build(src));
  await plain({ type: 'start', t: 0, program, input: inputAt(0), seed: 5 });
  await watching({ type: 'start', t: 0, program, input: inputAt(0), seed: 5 });
  const names = inspectState(await instantiate(build(src), { print: () => {} })).filter((e) => e.watchable).map((e) => e.name);
  assert.ok(names.includes('score'));
  for (let i = 1; i <= 60; i++) {
    const a = await plain({ type: 'frame', t: i / 60, input: inputAt(i) });
    const b = await watching({ type: 'frame', t: i / 60, input: inputAt(i), watch: names });
    assert.deepEqual(b.pixels, a.pixels, `frame ${i}`);
  }
});
