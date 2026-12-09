// The profiler: compile({ profile: true }) counts how many times each
// statement runs; takeProfile and profileLines read the counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, takeProfile, profileLines, transferState } from '../src/runtime.js';

function build(src, options = {}) {
  const r = compile(src, { profile: true, ...options });
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  assert.ok(WebAssembly.validate(r.binary));
  return r;
}

/** Run main() and `frames` frames, and return the user's lines as { line: runs } per frame. */
async function runsPerLine(src, { frames = 1 } = {}) {
  const r = build(src);
  const inst = await instantiate(r, { print: () => {} });
  inst.main();
  takeProfile(inst); // main's counts aren't per frame
  for (let f = 0; f < frames; f++) inst.frame(f / 60);
  const p = profileLines(r.profile, takeProfile(inst), frames);
  return Object.fromEntries(p.lines.filter((l) => l.origin === 'user').map((l) => [l.line, l.runs]));
}

test('without the option there are no counters', () => {
  const r = compile('fn frame(t: float) { print(1); }');
  assert.equal(r.profile, null);
  assert.doesNotMatch(r.wat, /__prof/);
  const p = build('fn frame(t: float) { print(1); }');
  assert.match(p.wat, /\(global \$__prof i32 \(i32\.const \d+\)\)/);
  assert.match(p.wat, /;; profile: count a run of line 1/);
});

test('each statement counts its runs; a loop counts the tests of its condition', async () => {
  const src = `
var total = 0;
fn add(n: int) {
  total += n;
}
fn frame(t: float) {
  for i in 0..10 {
    if i % 2 == 0 {
      add(i);
    }
  }
  var k = 3;
  while k > 0 {
    k -= 1;
  }
}
fn main() {}`;
  const runs = await runsPerLine(src, { frames: 2 });
  // lines: 4 total += n; 7 for; 8 if; 9 add(i); 12 var k; 13 while; 14 k -= 1
  assert.deepEqual(runs, { 4: 5, 7: 11, 8: 10, 9: 5, 12: 1, 13: 4, 14: 3 });
});

test("an inlined call counts at the inlined function's line, and each arm of a match that gives a value counts", async () => {
  const src = `
enum Cell { Air, Sand, Water }
fn sq(x: int) -> int { return x * x; }
var cells: [Cell; 6];
fn color(c: Cell) -> int {
  return match c {
    Air => 0,
    Sand => 0xffcc00,
    Water => 0x0044ff,
  };
}
fn frame(t: float) {
  var s = 0;
  for i in 0..4 { s += sq(i); }
  for c in cells { s += color(c); }
}
fn main() {
  cells[1] = Cell.Sand;
  cells[2] = Cell.Sand;
  cells[3] = Cell.Water;
}`;
  const r = build(src);
  assert.doesNotMatch(r.wat, /call \$sq/);
  const runs = await runsPerLine(src);
  assert.equal(runs[3], 4); // sq's return, inlined into the loop
  assert.equal(runs[6], 6); // the match
  assert.deepEqual([runs[7], runs[8], runs[9]], [3, 2, 1]); // Air, Sand, Water
  assert.equal(runs[14], 5);
});

test('takeProfile resets the counters; profileLines divides by frames and ranks by estimated cost', async () => {
  const src = `
fn frame(t: float) {
  var s = 0.0;
  for i in 0..100 { s += sin(i as float) * cos(i as float) + sqrt(i as float); }
  print(s > 0.0);
}
fn main() {}`;
  const r = build(src);
  const inst = await instantiate(r, { print: () => {} });
  inst.frame(0);
  inst.frame(0);
  const counts = takeProfile(inst);
  assert.ok(counts.some((n) => n > 0));
  assert.ok(takeProfile(inst).every((n) => n === 0));
  const p = profileLines(r.profile, counts, 2);
  // the loop body is the hottest line, then the loop's own test and step
  assert.equal(p.lines[0].line, 4);
  assert.equal(p.lines[0].runs, 101);
  assert.equal(p.lines.find((l) => l.line === 5).runs, 1);
  assert.ok(Math.abs(p.lines.reduce((t, l) => t + l.cost, 0) - p.total) < 1e-6);
  assert.deepEqual(p.fns.map((f) => f.fn), ['frame']);
});

test("a loop's setup runs once per entry, not once per round", async () => {
  const r = build('var a: [int; 8];\nfn frame(t: float) {\n  for x in a[1..7] { print(x); }\n}\nfn main() {}');
  // the loop's setup, its test and step, and print(x)
  const sites = r.profile.sites.filter((s) => s.line === 3).slice(0, 2);
  assert.deepEqual(sites.map((s) => s.loop), [false, true]);
  const inst = await instantiate(r, { print: () => {} });
  inst.frame(0);
  const counts = takeProfile(inst);
  const at = (s) => counts[r.profile.sites.indexOf(s)];
  assert.deepEqual(sites.map(at), [1, 7]);
  // slicing a[1..7] with constant bounds is setup, the bounds test is per round
  assert.ok(sites[0].size > 0 && sites[1].size > 0);
});

test('profiling changes no results: every example draws the same pixels', async () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.kiln'))) {
    const src = readFileSync(new URL(file, dir), 'utf8');
    const pixels = async (options) => {
      let seed = 1;
      const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      const inst = await instantiate(compile(src, options), { print: () => {}, random, sound: () => {} });
      inst.main();
      for (let f = 0; f < 10; f++) inst.frame(f / 60);
      return Buffer.from(inst.pixels()).toString('base64');
    };
    assert.equal(await pixels({ profile: true }), await pixels({}), file);
  }
});

test('live edits leave the counters alone: copied strings and vectors go after them', async () => {
  const v1 = 'var v = f32x4(1.0, 2.0, 3.0, 4.0);\nvar s = "first";\nvar n = 0;\nfn frame(t: float) { n += 1; v = v + 1.0; }\nfn main() {}';
  const v2 = 'var v = f32x4(0.0);\nvar s = "";\nvar n = 0;\nfn frame(t: float) {\n  n += 1;\n  print(n, s, v);\n}\nfn main() {}';
  const a = await instantiate(build(v1, { exportState: true }), { print: () => {} });
  a.frame(0);
  a.frame(0);
  const lines = [];
  const b = await instantiate(build(v2, { exportState: true }), { print: (l) => lines.push(l) });
  takeProfile(b);
  transferState(a, b);
  b.frame(0);
  assert.deepEqual(lines, ['3 first f32x4(3.0, 4.0, 5.0, 6.0)']);
  const p = profileLines(b.compiled.profile, takeProfile(b));
  assert.deepEqual(p.lines.filter((l) => l.origin === 'user').map((l) => [l.line, l.runs]).sort(), [[5, 1], [6, 1]]);
});

test('kiln profile prints the hottest lines', async () => {
  const { execFileSync } = await import('node:child_process');
  const cli = new URL('../bin/kiln.js', import.meta.url).pathname;
  const sand = execFileSync(process.execPath, [cli, 'profile', new URL('../examples/sand.kiln', import.meta.url).pathname, '--frames', '5', '--top', '5'], { encoding: 'utf8' });
  assert.match(sand, /about [\d.]+M wasm instructions a frame, over 5 frames/);
  assert.match(sand, /by function: .*get/);
  assert.equal(sand.trim().split('\n').filter((l) => /^\s+[\d.]+%/.test(l)).length, 5);
  const hello = execFileSync(process.execPath, [cli, 'profile', new URL('../examples/hello.kiln', import.meta.url).pathname, '--top', '1'], { encoding: 'utf8' });
  assert.match(hello, /main\(\) ran about/);
  assert.match(hello, /\d+%\s+11\s+1,346,268\s+return n < 2 \? n : fib\(n - 1\) \+ fib\(n - 2\);/);
});
