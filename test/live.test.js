// Live reload: a new version of a running program takes over its state
// (globals and arrays) instead of starting again from main().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState, inspectState, pokeState } from '../src/runtime.js';

function build(src, options = {}) {
  const r = compile(src, { exportState: true, ...options });
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  assert.ok(WebAssembly.validate(r.binary));
  return r;
}

/** Run `v1` for `frames` frames, swap in `v2`, run one frame of it and return what it printed and the transfer report. */
async function swap(v1, v2, { frames = 3 } = {}) {
  const a = await instantiate(build(v1), { print: () => {} });
  a.main();
  for (let i = 0; i < frames; i++) a.frame(i / 60);
  const lines = [];
  const b = await instantiate(build(v2), { print: (l) => lines.push(l) });
  const report = transferState(a, b);
  b.frame(frames / 60);
  return { lines, report };
}

test('without exportState, globals are not exported and there is no state manifest', () => {
  const src = 'var n = 0;\nfn frame(t: float) { n += 1; }';
  const plain = compile(src);
  assert.equal(plain.state, null);
  assert.doesNotMatch(plain.wat, /export "n"/);
  const live = build(src);
  assert.match(live.wat, /\(global \$n \(export "n"\) \(mut i32\)/);
  assert.deepEqual(live.state.globals.map((g) => g.name), ['n']);
});

test('the same program carries on exactly where it was', async () => {
  const src = `
struct P { x: float, y: float }
var n = 0;
var p = P(1.0, 2.0);
var ok = false;
var name = "start";
var hits: [int; 4];
fn main() { n = 100; }
fn frame(t: float) {
  n += 1;
  p.x += 0.5;
  ok = !ok;
  name = "running";
  hits[n % 4] += n;
  print(n, p, ok, name, hits[0], hits[1], hits[2], hits[3]);
}`;
  const { lines, report } = await swap(src, src, { frames: 5 });
  // main() doesn't run again: n carries on from 105
  // hits got 101..105 at 101 % 4 .. 105 % 4, then 106 at 2
  assert.deepEqual(lines, ['106 P(4.0, 2.0) false running 104 206 208 103']);
  assert.deepEqual(report, { kept: ['n', 'p', 'ok', 'name', 'hits'], partly: [], reset: [], added: [] });
});

test('struct fields carry over by name, whatever their order; new ones start as declared', async () => {
  const v1 = 'struct P { x: float, y: float, gone: int }\nvar p = P(0.0, 0.0, 0);\nfn frame(t: float) { p = P(3.0, 4.0, 9); }';
  const v2 = 'struct P { z: int, y: float, x: float }\nvar p = P(7, 1.0, 1.0);\nfn frame(t: float) { print(p); }';
  const { lines, report } = await swap(v1, v2);
  assert.deepEqual(lines, ['P(7, 4.0, 3.0)']);
  assert.deepEqual(report.partly, ['p']);
});

test('enum values carry over by variant name, with their fields', async () => {
  const v1 = `
enum Mode { Idle, Run(speed: float, steps: int), Jump(h: float) }
var a = Mode.Idle;
var b = Mode.Idle;
var c = Mode.Idle;
fn frame(t: float) { a = Mode.Run(2.5, 7); b = Mode.Jump(1.5); c = Mode.Run(1.0, 1); }`;
  const v2 = `
enum Mode { Fly, Run(steps: int, boost: bool, speed: float), Idle }
var a = Mode.Fly;
var b = Mode.Run(1, true, 1.0);
var c = Mode.Run(5, true, 9.0);
fn frame(t: float) { print(a, b, c); }`;
  const { lines, report } = await swap(v1, v2);
  // a: Run keeps speed and steps, and the new field is zero (the initial value is another variant)
  // b: Jump is gone, so b keeps its initial value
  // c: the initial value is also a Run, so the new field comes from it
  assert.deepEqual(lines, ['Mode.Run(7, false, 2.5) Mode.Run(1, true, 1.0) Mode.Run(1, true, 1.0)']);
  assert.deepEqual(report.reset, ['b']);
  assert.deepEqual(report.partly, ['a', 'c']);
});

test('a value whose type changed starts as declared; a new global is reported', async () => {
  const v1 = 'var n = 0;\nvar keep = 0;\nfn frame(t: float) { n += 1; keep += 1; }';
  const v2 = 'var n = 0.5;\nvar keep = 0;\nvar fresh = 3;\nfn frame(t: float) { print(n, keep, fresh); }';
  const { lines, report } = await swap(v1, v2);
  assert.deepEqual(lines, ['0.5 3 3']);
  assert.deepEqual(report, { kept: ['keep'], partly: [], reset: ['n'], added: ['fresh'] });
});

test('a string keeps its text even when its literal was edited out of the program', async () => {
  const v1 = `
enum Say { Nothing, Line(text: str) }
struct Tag { name: str, n: int }
var label = "one";
var said = Say.Nothing;
var tag = Tag("", 0);
fn frame(t: float) { label = "two"; said = Say.Line("three"); tag = Tag("kept", 4); }`;
  const v2 = `
enum Say { Nothing, Line(text: str) }
struct Tag { name: str, n: int }
var label = "x";
var said = Say.Nothing;
var tag = Tag("", 0);
fn frame(t: float) { print(label, said, tag, "kept"); }`;
  const { lines, report } = await swap(v1, v2);
  assert.deepEqual(lines, ['two Say.Line(three) Tag(kept, 4) kept']);
  assert.deepEqual(report.kept, ['label', 'said', 'tag']);
});

test('arrays copy as many elements as both versions have', async () => {
  const v1 = 'var xs: [int; 4];\nvar ys: [int; 4];\nfn frame(t: float) { for i in 0..4 { xs[i] = i + 1; ys[i] = 10 * (i + 1); } }';
  const v2 = `
var xs: [int; 6];
var ys = [7, 7];
fn frame(t: float) { print(xs[0], xs[1], xs[2], xs[3], xs[4], xs[5], ys[0], ys[1]); }`;
  const { lines, report } = await swap(v1, v2);
  assert.deepEqual(lines, ['1 2 3 4 0 0 10 20']);
  assert.deepEqual(report.partly, ['xs', 'ys']);
});

test('arrays of structs and enums are converted element by element when the element type changes', async () => {
  const v1 = `
struct Ball { x: float, y: float, alive: bool }
enum Cell { Air, Sand, Fire(life: int) }
var balls: [Ball; 3];
var cells: [Cell; 4];
fn frame(t: float) {
  balls[1] = Ball(1.5, 2.5, true);
  cells[1] = Cell.Sand;
  cells[2] = Cell.Fire(40);
  cells[3] = Cell.Fire(7);
}`;
  const v2 = `
struct Ball { alive: bool, y: float, x: float, spin: f32x4 }
enum Cell { Air, Water, Fire(heat: float, life: int), Sand }
var balls: [Ball; 3];
var cells: [Cell; 4];
fn frame(t: float) { print(balls[1].x, balls[1].y, balls[1].alive, cells[0], cells[1], cells[2], cells[3]); }`;
  const { lines } = await swap(v1, v2);
  assert.deepEqual(lines, ['1.5 2.5 true Cell.Air Cell.Sand Cell.Fire(0.0, 40) Cell.Fire(0.0, 7)']);
});

test('the screen carries over too, so a program that never clears keeps its drawing', async () => {
  const v1 = 'var drawn = false;\nfn frame(t: float) { if !drawn { rect(10, 10, 20, 20, 0xff0000); drawn = true; } }';
  const v2 = 'var drawn = false;\nfn frame(t: float) { if !drawn { rect(100, 100, 5, 5, 0x00ff00); drawn = true; } }';
  const a = await instantiate(build(v1));
  a.frame(0);
  const b = await instantiate(build(v2));
  transferState(a, b);
  b.frame(1 / 60);
  const px = b.pixels();
  const at = (x, y) => [...px.subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 3)];
  assert.deepEqual(at(15, 15), [255, 0, 0]);
  assert.deepEqual(at(102, 102), [0, 0, 0], 'drawn is still true, so v2 draws nothing');
});

test('vector globals carry over through memory: JS cannot read a v128 global', async () => {
  const v1 = `
struct Voice { phase: f32x4, gain: float }
var v = f32x4(1.0, 2.0, 3.0, 4.0);
var mask = boolx2(false, false);
var voice = Voice(f32x4(0.0), 0.5);
var n = 0;
fn frame(t: float) { v = v * 2.0; mask = boolx2(true, false); voice.phase += f32x4(0.25); n += 1; }`;
  const v2 = `
struct Voice { gain: float, phase: f32x4, fresh: f64x2 }
var v = f32x4(0.0);
var mask = boolx2(false, true);
var voice = Voice(0.0, f32x4(0.0), f64x2(7.0, 8.0));
var n = 0;
var w = i32x4(5);
fn frame(t: float) { print(v, mask, voice.phase, voice.gain, voice.fresh, n, w); }`;
  const { lines, report } = await swap(v1, v2);
  assert.deepEqual(lines, ['f32x4(8.0, 16.0, 24.0, 32.0) boolx2(true, false) f32x4(0.75, 0.75, 0.75, 0.75) 0.5 f64x2(7.0, 8.0) 3 i32x4(5, 5, 5, 5)']);
  assert.deepEqual(report, { kept: ['v', 'mask', 'n'], partly: ['voice'], reset: [], added: ['w'] });
  const wat = build(v1).wat;
  assert.doesNotMatch(wat, /export "v"/);
  assert.match(wat, /\(func \$__save_v128 \(export "__save_v128"\) \(param \$addr i32\)\n\s+local.get \$addr\n\s+global.get \$v\n\s+v128.store\n/);
  assert.match(wat, /v128.load offset=32\n\s+global.set \$voice.phase/);
  assert.doesNotMatch(build('var n = 0;\nfn frame(t: float) { n += 1; }').wat, /__save_v128/);
});

test('a global whose name an export already has gets another export name', () => {
  const r = build('var memory = 1;\nvar frame_count = 0;\nfn frame(t: float) { memory += 1; frame_count += 1; }');
  assert.match(r.wat, /\(global \$memory \(export "memory#2"\)/);
  assert.equal(r.state.globals[0].exports[0], 'memory#2');
});

test('swapping any example into a fresh copy of itself mid-run gives the same pixels as never swapping', async () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.kiln'))) {
    const src = readFileSync(new URL(file, dir), 'utf8');
    const r = build(src);
    if (!r.entry.frame) continue;
    // A shared random source, so both runs see the same numbers.
    const seeded = () => {
      let s = 12345;
      return () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
    };
    const input = { mouseX: 100, mouseY: 80, mouseDown: true, keys: new Set() };
    const opts = (random) => ({ print: () => {}, random, input, sound: () => {} });
    const straight = await instantiate(r, opts(seeded()));
    straight.main();
    for (let f = 0; f < 40; f++) straight.frame(f / 60);
    const rand = seeded();
    const first = await instantiate(r, opts(rand));
    first.main();
    for (let f = 0; f < 20; f++) first.frame(f / 60);
    const second = await instantiate(r, opts(rand));
    const report = transferState(first, second);
    assert.deepEqual(report.reset, [], file);
    for (let f = 20; f < 40; f++) second.frame(f / 60);
    assert.ok(Buffer.from(second.pixels()).equals(Buffer.from(straight.pixels())), `${file}: pixels differ after the swap`);
  }
});

test('strings copied over in one swap survive the next swap, also with vector globals', async () => {
  // Long enough to reach past the 16-byte boundary where vectors are staged.
  const v1 = 'var label = "the first label, quite a long one";\nvar v = f32x4(1.0);\nfn frame(t: float) { v = v + f32x4(1.0); }';
  const v2 = 'var label = "other";\nvar v = f32x4(0.0);\nfn frame(t: float) { v = v + f32x4(1.0); print(label); }';
  const v3 = 'var label = "third";\nvar v = f32x4(0.0);\nfn frame(t: float) { print(label, v); }';
  const a = await instantiate(build(v1), { print: () => {} });
  a.frame(0);
  const b = await instantiate(build(v2), { print: () => {} });
  transferState(a, b); // the first label is copied into b's free memory
  b.frame(1 / 60);
  const lines = [];
  const c = await instantiate(build(v3), { print: (l) => lines.push(l) });
  transferState(b, c);
  c.frame(2 / 60);
  assert.deepEqual(lines, ['the first label, quite a long one f32x4(3.0, 3.0, 3.0, 3.0)']);
});

test('a global or array the program stops using for a while keeps its value', async () => {
  const v1 = 'var score = 0;\nvar grid: [int; 3];\nfn frame(t: float) { score += 5; grid[1] = 7; }';
  const v2 = 'var score = 0;\nvar grid: [int; 3];\nfn frame(t: float) { }';
  const v3 = 'var score = 0;\nvar grid: [int; 3];\nfn frame(t: float) { print(score, grid[1]); }';
  const a = await instantiate(build(v1));
  a.frame(0);
  const b = await instantiate(build(v2));
  assert.deepEqual(transferState(a, b).kept, ['score', 'grid']);
  const lines = [];
  const c = await instantiate(build(v3), { print: (l) => lines.push(l) });
  transferState(b, c);
  c.frame(1 / 60);
  assert.deepEqual(lines, ['5 7']);
  // Without exportState, unused globals are still left out.
  assert.doesNotMatch(compile(v2).wat, /score/);
});

test('inspectState shows globals and arrays as text, the way print does', async () => {
  const src = `
struct P { x: float, y: float }
enum Cell { Air, Sand, Fire(life: int) }
var n = 7;
var ratio = 0.1 + 0.2;
var on = true;
var name = "kiln";
var p = P(1.5, -2.0);
var c = Cell.Fire(3);
var v = f32x4(1.0, 2.0, 3.0, 4.0);
var grid: [int; 20];
var cells: [Cell; 6];
var pts: [P; 2];
let FIXED = [1, 2, 3];
fn frame(t: float) {
  grid[1] = 5;
  cells[0] = Cell.Sand;
  cells[1] = Cell.Sand;
  cells[2] = Cell.Fire(9);
  pts[1] = P(3.0, 4.0);
  print(FIXED[0]);
}`;
  const inst = await instantiate(build(src), { print: () => {} });
  inst.frame(0);
  const rows = inspectState(inst).map(({ name, type, value, editable }) => `${name}: ${type} = ${value}${editable ? ' *' : ''}`);
  assert.deepEqual(rows, [
    'n: int = 7 *',
    'ratio: float = 0.3 *', // shown to 7 significant digits
    'on: bool = true *',
    'name: str = "kiln"',
    'p: P = P(1.5, -2.0)',
    'c: Cell = Cell.Fire(3)',
    'v: f32x4 = f32x4(1.0, 2.0, 3.0, 4.0)',
    'grid: [int; 20] = [0, 5, 0, 0, 0, 0, 0, 0, …]',
    'cells: [Cell; 6] = Air ×3, Sand ×2, Fire ×1',
    'pts: [P; 2] = [P(0.0, 0.0), P(3.0, 4.0)]',
  ]);
  // The text to edit is exact.
  assert.equal(inspectState(inst).find((e) => e.name === 'ratio').exact, '0.30000000000000004');
});

test('pokeState sets int, float and bool globals, and rejects anything else', async () => {
  const src = 'var n = 1;\nvar f = 1.0;\nvar b = false;\nvar p = f32x4(0.0);\nfn frame(t: float) { print(n, f, b); }';
  const lines = [];
  const inst = await instantiate(build(src), { print: (l) => lines.push(l) });
  assert.equal(pokeState(inst, 'n', ' 0x10 '), null);
  assert.equal(pokeState(inst, 'f', '2.5e1'), null);
  assert.equal(pokeState(inst, 'b', 'true'), null);
  inst.frame(0);
  assert.deepEqual(lines, ['16 25.0 true']);
  assert.equal(pokeState(inst, 'n', '1.5'), 'expected a 32-bit int');
  assert.equal(pokeState(inst, 'n', ''), 'expected an int');
  assert.equal(pokeState(inst, 'f', 'abc'), 'expected a number');
  assert.equal(pokeState(inst, 'b', '1'), 'expected true or false');
  assert.equal(pokeState(inst, 'p', '1'), "p can't be edited here");
  assert.equal(pokeState(inst, 'nope', '1'), "nope can't be edited here");
});

test('slices keep pointing at the same elements of the array of that name, wherever it moved', async () => {
  const v1 = `
struct Node { val: int, kids: [Node] }
var pool: [Node; 8];
var nums: [int; 10];
var view: [int];
var empty: [int];
var root: Node;
var rows: [[int]; 3];
fn main() {
  for i in 0..10 { nums[i] = i * i; }
  view = nums[2..6];
  pool[0] = Node(1, pool[1..3]);
  pool[1] = Node(2, pool[3..3]);
  root = pool[0];
  rows[0] = nums[0..2];
  rows[1] = nums[5..];
  rows[2] = nums;
}
fn frame(t: float) { view[0] += 1; }`;
  // The arrays move: a new one comes first, and nums grows.
  const v2 = `
struct Node { val: int, kids: [Node] }
var extra: [float; 3];
var nums: [int; 12];
var pool: [Node; 8];
var view: [int];
var empty: [int];
var root: Node;
var rows: [[int]; 3];
fn frame(t: float) {
  var s = 0;
  for x in view { s += x; }
  print(len(view), s, view[0], len(root.kids), root.kids[0].val, len(rows[0]), len(rows[1]), len(rows[2]), len(empty));
}`;
  const { lines, report } = await swap(v1, v2, { frames: 2 });
  // view is nums[2..6] = 4 + 2, 9, 16, 25
  assert.deepEqual(lines, ['4 56 6 2 2 2 5 10 0']);
  assert.deepEqual(report, { kept: ['view', 'empty', 'root', 'pool', 'rows'], partly: ['nums'], reset: [], added: ['extra'] });

  // A slice the new array is too short for starts as declared (empty).
  const a = await instantiate(build(v1), { print: () => {} });
  a.main();
  const b = await instantiate(build(v2.replace('[int; 12]', '[int; 5]')), { print: () => {} });
  const r = transferState(a, b);
  assert.deepEqual(r.reset, ['view']);
  assert.deepEqual(r.partly, ['nums', 'rows']);
  const state = Object.fromEntries(inspectState(b).map((e) => [e.name, e.value]));
  assert.equal(state.view, '[]');
  assert.equal(state.rows, '[nums[0..2], [], []]');
  assert.equal(state.root, 'Node(1, pool[1..3])');
});

test("a slice keeps its place in an array whose element type changed, though the elements start as declared", async () => {
  const v1 = 'var a = [1, 2, 3];\nvar s: [int];\nfn main() { s = a[1..]; }';
  const v2 = 'var a = [1.0, 2.0, 3.0];\nvar s: [float];\nfn frame(t: float) { print(len(s)); }';
  const x = await instantiate(build(v1), { print: () => {} });
  x.main();
  const lines = [];
  const y = await instantiate(build(v2), { print: (l) => lines.push(l) });
  const report = transferState(x, y);
  assert.deepEqual([report.kept, report.reset], [['s'], ['a']]);
  y.frame(0);
  assert.deepEqual(lines, ['2']);
});

test('inspectState shows a slice as the part of the array it points at', async () => {
  const src = `
struct Bag { items: [int], n: int }
var nums: [int; 10];
var whole: [int];
var part: [int];
var none: [int];
var bag: Bag;
var rows: [[int]; 2];
fn main() {
  whole = nums;
  part = nums[3..7];
  bag = Bag(nums[..2], 2);
  rows[1] = part[1..];
}`;
  const inst = await instantiate(build(src), { print: () => {} });
  inst.main();
  const rows = inspectState(inst).map(({ name, type, value }) => `${name}: ${type} = ${value}`);
  assert.deepEqual(rows.slice(0, 4), ['whole: [int] = nums[0..10]', 'part: [int] = nums[3..7]', 'none: [int] = []', 'bag: Bag = Bag(nums[0..2], 2)']);
  assert.ok(rows.includes('rows: [[int]; 2] = [[], nums[4..7]]'), rows.join('\n'));
});
