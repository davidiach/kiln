// The debugger: a build with { debug: true } can stop before any statement of
// your own code, and debugFrame runs a frame up to the stop a goal picks. In
// the playground the host does this for the paused frame, from a save of the
// frame before it, so stepping never changes the program itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { createHost } from '../web/host.js';
import { instantiate, saveState, loadState } from '../src/runtime.js';
import { debugFrame } from '../src/debug.js';

const SRC = `struct P { x: int, y: float }
var hits = 0;
var name = "kiln";
fn sq(v: int) -> int {
  let w = v * v;
  return w;
}
fn frame(t: float) {
  let p = P(3, 1.5);
  var total = 0;
  for i in 0..3 {
    total += sq(i);
  }
  hits += 1;
  let msg = name;
  print(total, p.x, msg);
}`;

const build = (src, options = {}) => {
  const r = compile(src, { exportState: true, debug: true, ...options });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  return r;
};

/** Run the frame of `src` up to a goal, each time from the same start. */
async function stepper(src) {
  const inst = await instantiate(build(src), { print: () => {} });
  inst.main();
  const start = saveState(inst);
  return (goal) => {
    loadState(inst, start);
    return debugFrame(inst, 0.5, goal);
  };
}

const where = (s) => (s.done ? 'done' : s.stack.map((f) => `${f.fn}:${f.line}`).join(' > '));
const vars = (s) => Object.fromEntries(s.locals.map((l) => [l.name, l.value]));

/** Step `kind` (into, over, out or continue) from stop `at` (null: the start). */
function goal(kind, at, lines) {
  const depth = !at ? (kind === 'continue' ? -1 : Infinity) : { into: Infinity, over: at.depth, out: at.depth - 1, continue: -1 }[kind];
  return { after: at?.step ?? 0, depth, lines };
}

test('a debug build stops before the statements of your own functions, never in the prelude', () => {
  const r = build(SRC);
  assert.deepEqual([...r.debug.fns].sort(), ['frame', 'sq']);
  const lines = [...new Set(r.debug.steps.map((s) => s.line))].sort((a, b) => a - b);
  assert.deepEqual(lines, [5, 6, 9, 10, 11, 12, 14, 15, 16]);
  assert.ok(r.debug.steps.find((s) => s.line === 11).loop, 'the for loop stops at each test');
  assert.ok(r.wat.includes('call $__step'));
  // without the option nothing of this is built
  const plain = compile(SRC, { exportState: true });
  assert.equal(plain.debug, null);
  assert.ok(!plain.wat.includes('__step'));
});

test('stepping into goes line by line, into calls', async () => {
  const run = await stepper(SRC);
  const seen = [];
  let at = null;
  for (;;) {
    const s = run(goal('into', at));
    if (s.done) {
      assert.equal(s.steps, 18);
      break;
    }
    assert.equal(s.step, (at?.step ?? 0) + 1);
    seen.push(s.line);
    at = s;
    if (s.step === 6) {
      assert.equal(where(s), 'frame:12 > sq:6');
      assert.deepEqual(vars(s), { v: '0', w: '0' });
    }
  }
  assert.deepEqual(seen, [9, 10, 11, 12, 5, 6, 11, 12, 5, 6, 11, 12, 5, 6, 11, 14, 15, 16]);
  assert.deepEqual(vars(at), { t: '0.5', p: 'P(3, 1.5)', total: '5', msg: '"kiln"' });
  assert.deepEqual(
    at.locals.map((l) => l.type),
    ['float', 'P', 'int', 'str'],
  );
});

test('stepping over a call stays in the function; stepping out goes back to the caller', async () => {
  const run = await stepper(SRC);
  let s = run(goal('into', null));
  for (let k = 0; k < 3; k++) s = run(goal('over', s));
  assert.equal(where(s), 'frame:12');
  s = run(goal('over', s)); // sq runs whole
  assert.equal(where(s), 'frame:11');
  assert.deepEqual(vars(s), { t: '0.5', p: 'P(3, 1.5)', total: '0', i: '1' });
  s = run(goal('into', s));
  s = run(goal('into', s));
  assert.equal(where(s), 'frame:12 > sq:5');
  assert.equal(s.depth, 2);
  s = run(goal('out', s));
  assert.equal(where(s), 'frame:11');
  assert.equal(vars(s).total, '1');
  // stepping out of frame() runs it to its end
  assert.deepEqual(run(goal('out', s)), { done: true, steps: 18 });
});

test('continue stops at the next breakpoint, or runs to the end', async () => {
  const run = await stepper(SRC);
  let s = run(goal('continue', null, new Set([14])));
  assert.equal(where(s), 'frame:14');
  assert.equal(vars(s).total, '5');
  // a breakpoint inside a function stops each time it's called
  const hits = [];
  s = null;
  for (;;) {
    s = run(goal('continue', s, new Set([5])));
    if (s.done) break;
    hits.push(vars(s).v);
  }
  assert.deepEqual(hits, ['0', '1', '2']);
  assert.deepEqual(run(goal('continue', null, new Set())), { done: true, steps: 18 });
});

test('variables stay readable to the end of their scope; the compiler\'s own are left out', async () => {
  const run = await stepper(`fn frame(t: float) {
  let a = 5;
  let b = a * 2;
  let c = b + 1;
  for i in 0..c {
    print(i);
  }
}`);
  const s = run(goal('continue', null, new Set([6])));
  assert.deepEqual(vars(s), { t: '0.5', a: '5', b: '10', c: '11', i: '0' });
});

test('methods, functions written as values and small functions can all be stepped into', async () => {
  const run = await stepper(`struct V { x: int }
impl V {
  fn twice(self) -> int { return self.x * 2; }
}
fn apply(f: fn(int) -> int, v: int) -> int { return f(v); }
fn frame(t: float) {
  let n = apply(fn(k: int) -> int { return V(k).twice(); }, 3);
  print(n);
}`);
  const s = run(goal('continue', null, new Set([3])));
  assert.equal(where(s), 'frame:7 > apply:5 > frame#fn1:7 > V.twice:3');
  assert.deepEqual(vars(s), { self: 'V(3)' });
  const after = run(goal('out', { ...s, depth: 2 }));
  assert.deepEqual(vars(after), { t: '0.5', n: '6' });
});

test('a runtime error stops the frame where it happened', async () => {
  const run = await stepper(`var zero = 0;
fn frame(t: float) {
  let a = 10;
  let b = a / zero;
  print(b);
}`);
  const s = run(goal('continue', null));
  assert.equal(s.line, 4);
  assert.match(s.error, /zero/);
  assert.equal(where({ stack: s.stack }), 'frame:4');
});

test('looking back finds the last stop before a step, the way stepping back does', async () => {
  const run = await stepper(SRC);
  /** Like the host: find the step, then run up to it (the first step if there's none). */
  const back = (at, depth, lines) => {
    const found = run({ before: at.step, depth, lines });
    assert.deepEqual(Object.keys(found), ['back']);
    return run({ after: Math.max(found.back - 1, 0), depth: Infinity });
  };
  const at = (n) => run({ after: n - 1, depth: Infinity });
  // back over: within sq, the line before; from the loop, the call before it, skipping sq
  assert.equal(where(back(at(6), 2)), 'frame:12 > sq:5');
  const s = back(at(7), 1);
  assert.deepEqual([s.step, where(s)], [4, 'frame:12']);
  assert.deepEqual(vars(s), { t: '0.5', p: 'P(3, 1.5)', total: '0', i: '0' });
  // from sq's first line, back to the line that called it
  assert.equal(where(back(at(5), 2)), 'frame:12');
  // back to the previous breakpoint, and to the start when there's none
  assert.deepEqual([back(at(13), -1, new Set([5])).step, vars(back(at(13), -1, new Set([5]))).v], [9, '1']);
  assert.deepEqual(run({ before: 5, depth: -1, lines: new Set([5]) }), { back: 0 });
  assert.equal(back(at(1), 1).step, 1);
});

test('variables say where they are declared, so the editor can show their values', async () => {
  // the same places the editor's hovers lead to: the names
  const r = build(SRC);
  assert.equal(r.state.globals.find((g) => g.name === 'hits').at, SRC.indexOf('hits'));
  assert.equal(r.state.globals.find((g) => g.name === 'name').at, SRC.indexOf('name = "kiln"'));
  const run = await stepper(SRC);
  const s = run({ after: 0, depth: -1, lines: new Set([16]) });
  const at = Object.fromEntries(s.locals.map((l) => [l.name, l.at]));
  assert.deepEqual(at, {
    t: SRC.indexOf('t: float'),
    p: SRC.indexOf('p = P'),
    total: SRC.indexOf('total = 0'),
    msg: SRC.indexOf('msg ='),
  });
  const hovers = compile(SRC, { hovers: true }).hovers;
  for (const l of s.locals) assert.ok(hovers.some((h) => h.def?.start === l.at), l.name);
});

// ------------------------------------------------------------- through the host

const programOf = (r) => ({ binary: r.binary, traps: r.traps, positions: r.positions, state: r.state, width: r.width, height: r.height, debug: r.debug });
const hash = (px) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i += 4) h = Math.imul(h ^ px[i] ^ (px[i + 1] << 8) ^ (px[i + 2] << 16), 16777619);
  return h >>> 0;
};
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

test('the host steps through the paused frame and leaves the program as it was', async () => {
  const src = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const plain = programOf(compile(src, { exportState: true }));
  const debug = programOf(build(src));
  const reference = driver();
  await reference({ type: 'start', t: 0, program: plain, input: inputAt(0), seed: 7 });
  const shots = [];
  for (let i = 1; i <= 41; i++) shots.push(hash((await reference({ type: 'frame', t: i / 60, input: inputAt(i) })).pixels));

  const send = driver();
  assert.match((await send({ type: 'debug', goal: goal('into', null), program: debug })).stop.error, /only a program that is paused/);
  await send({ type: 'start', t: 0, program: plain, input: inputAt(0), seed: 7 });
  for (let i = 1; i <= 40; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  await send({ type: 'pause' });

  // the first line of frame()
  let r = await send({ type: 'debug', goal: goal('into', null), program: debug });
  assert.equal(r.type, 'debugged');
  assert.equal(r.frame, 40);
  assert.deepEqual(r.stop.stack, [{ fn: 'frame', line: r.stop.line }]);
  assert.equal(src.split('\n')[r.stop.line - 1].trim(), 'let dt = clamp(t - last_t, 0.0, 0.05);');
  // on to the end: the same pixels and globals as the frame itself
  r = await send({ type: 'debug', goal: goal('continue', r.stop) });
  assert.equal(r.stop.done, true);
  assert.equal(hash(r.pixels), shots[39]);
  const ended = await send({ type: 'debug-end' });
  assert.equal(hash(ended.pixels), shots[39]);
  assert.deepEqual(r.state, ended.state);

  // the program goes on as if nothing happened
  await send({ type: 'resume' });
  const next = await send({ type: 'frame', t: 41 / 60, input: inputAt(41) });
  assert.equal(hash(next.pixels), shots[40]);
});

test('the host says why it can\'t step through a frame', async () => {
  const src = `var x = 0;
fn frame(t: float) {
  x += 1;
  print(x);
}`;
  const send = driver();
  await send({ type: 'start', t: 0, program: programOf(compile(src, { exportState: true })), input: inputAt(0), seed: 1 });
  for (let i = 1; i <= 5; i++) await send({ type: 'frame', t: i / 60, input: inputAt(i) });
  await send({ type: 'pause' });
  const debug = programOf(build(src));
  assert.match((await send({ type: 'debug', goal: goal('into', null) })).stop.error, /not stepping through a frame/);
  // a version whose state is laid out differently can't take over the save
  const other = programOf(build(`var y = 0;\n${src}`));
  assert.match((await send({ type: 'debug', goal: goal('into', null), program: other })).stop.error, /run the program again/);
  // the oldest frame kept has no save from before it
  await send({ type: 'seek', frame: 0 });
  assert.match((await send({ type: 'debug', goal: goal('into', null), program: debug })).stop.error, /go a frame forward first/);
  await send({ type: 'seek', frame: 1 });
  const r = await send({ type: 'debug', goal: goal('into', null), program: debug });
  assert.deepEqual([r.frame, r.stop.line], [1, 3]);
  assert.equal(r.state.find((g) => g.name === 'x').value, '0', 'globals as they are before the line');
  // stepping back: the host finds the step and runs up to it
  const second = await send({ type: 'debug', goal: goal('into', r.stop) });
  assert.equal(second.stop.line, 4);
  const again = await send({ type: 'debug', goal: { before: second.stop.step, depth: 1 } });
  assert.deepEqual([again.stop.step, again.stop.line], [1, 3]);
  const end = await send({ type: 'debug', goal: goal('continue', r.stop) });
  assert.equal(end.stop.done, true);
  assert.deepEqual(end.lines ?? [], [], 'running the frame again prints nothing');
});
