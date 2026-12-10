import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run, errors, errorsIn } from './helpers.js';
import { compile } from '../src/compiler.js';
import { instantiate, inspectState, seededRandom } from '../src/runtime.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

const lib = `
enum Option<T> { None, Some(T) }
enum Shape { Circle(float), Rect(float, float), Dot }
struct Vec2 { x: float, y: float }
var items: [int; 8];
var n = 0;
fn push(v: int) { items[n] = v; n += 1; }
fn pop() -> Option<int> {
  if n == 0 { return Option.None; }
  n -= 1;
  return Option.Some(items[n]);
}
fn half(k: int) -> Option<int> { return k % 2 == 0 ? Option.Some(k / 2) : Option.None; }
`;

test('if let runs its block when the pattern matches, and else when it does not', async () => {
  const src = `${lib}
fn main() {
  if let Some(h) = half(10) { print("half", h); }
  if let Some(h) = half(7) { print("no", h); } else { print("odd"); }
  let s = Shape.Rect(2.0, 3.0);
  if let Circle(r) = s { print(r); } else if let Rect(w, h) = s { print("rect", w * h); } else { print("dot"); }
  if let Some(1..=5 | 10) = half(20) { print("small or ten"); }
  if let None = half(3) { print("none"); }
}`;
  assert.deepEqual(await run(src), ['half 5', 'odd', 'rect 6.0', 'small or ten', 'none']);
});

test('while let loops while the pattern matches; break and continue work as in any loop', async () => {
  const src = `${lib}
fn main() {
  for i in 0..5 { push(i * i); }
  var total = 0;
  while let Some(v) = pop() {
    if v == 9 { continue; }
    total += v;
    if v == 1 { break; }
  }
  print(total, n);
  while let Some(v) = pop() { print("left", v); }
  print(n);
}`;
  assert.deepEqual(await run(src), ['21 1', 'left 0', '0']);
});

test("let ... else binds the pattern's names for the rest of the block, or leaves", async () => {
  const src = `${lib}
fn quarter(k: int) -> int {
  let Some(h) = half(k) else { return -1; };
  let Some(q) = half(h) else { return -2; }
  return q;
}
fn area(s: Shape) -> float {
  let Rect(w, h) = s else { return 0.0; };
  return w * h;
}
fn main() {
  print(quarter(12), quarter(6), quarter(7));
  print(area(Shape.Rect(2.0, 3.0)), area(Shape.Circle(2.0)), area(Shape.Dot));
  var found = 0;
  for i in 1..20 {
    let Some(h) = half(i) else { continue; };
    if h > 4 { found = h; break; }
  }
  let Some(x): Option<float> = Option.Some(2) else { return; };
  print(found, x);
}`;
  assert.deepEqual(await run(src), ['3 -2 -1', '6.0 0.0 0.0', '5 2.0']);
});

test('let takes a struct or a tuple apart with a pattern that always matches', async () => {
  const src = `${lib}
fn len2(v: Vec2) -> float { let Vec2(x, y) = v; return x * x + y * y; }
fn main() {
  let Vec2(a, _) = Vec2(3.0, 4.0);
  let (Some(p), q) = (half(8), 2) else { return; };
  let (Vec2(x, _), k) = (Vec2(1.5, 0.0), 2);
  print(len2(Vec2(3.0, 4.0)), a, p + q, x, k);
}`;
  assert.deepEqual(await run(src), ['25.0 3.0 6 1.5 2']);
});

test('for (a, b) in items takes each tuple apart', async () => {
  const src = `
var pts: [(int, int); 3] = [(1, 2), (3, 4), (5, 6)];
var nested: [((int, int), bool); 2] = [((1, 2), true), ((3, 4), false)];
fn total(ps: [(int, int)]) -> int { var s = 0; for (x, y) in ps { s += x * y; } return s; }
fn main() {
  var sx = 0;
  var sy = 0;
  for (x, y) in pts { sx += x; sy += y; }
  for ((a, _), on) in nested { if on { print("on", a); } }
  for (x, _) in pts[1..] { print(x); }
  print(sx, sy, total(pts));
}`;
  assert.deepEqual(await run(src), ['on 1', '3', '5', '9 12 44']);
});

test('they compile to what the match or the field reads would', () => {
  const code = (src) => {
    const r = compile(lib + src);
    assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
    const w = r.wat.slice(r.wat.indexOf('(func $f'));
    return w.slice(0, w.indexOf('\n  (func', 5)).split('\n').map((l) => l.replace(/;;.*/, '').trim())
      .filter((l) => l && !l.startsWith('(local ') && l !== 'unreachable').map((l) => l.replace(/^(local\.\w+) \S+/, '$1 L'));
  };
  const same = (a, b) => assert.deepEqual(code(a), code(b));
  same('export fn f(k: int) -> int { var s = 0; if let Some(h) = half(k) { s = h; } else { s = -1; } return s; }',
    'export fn f(k: int) -> int { var s = 0; match half(k) { Some(h) => { s = h; } _ => { s = -1; } } return s; }');
  same('export fn f(k: int) -> int { let Some(h) = half(k) else { return -1; }; return h * 2; }',
    'export fn f(k: int) -> int { match half(k) { Some(h) => { return h * 2; } _ => { return -1; } } }');
  same('export fn f(a: float, b: float) -> float { let v = Vec2(a, b); let Vec2(x, y) = v; return x * y; }',
    'export fn f(a: float, b: float) -> float { let v = Vec2(a, b); return v.x * v.y; }');
  same('var pts: [(int, int); 4]; export fn f() -> int { var s = 0; for (x, y) in pts { s += x * y; } return s; }',
    'var pts: [(int, int); 4]; export fn f() -> int { var s = 0; for p in pts { s += p.0 * p.1; } return s; }');
});

test('snake skips a typed turn back into its neck and takes the next one in the same step', async () => {
  const r = compile(readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8'), { exportState: true });
  const input = { mouseX: 0, mouseY: 0, mouseDown: false, keys: new Set() };
  const inst = await instantiate(r, { input, random: seededRandom(3), print() {} });
  inst.main();
  const get = () => Object.fromEntries(inspectState(inst).map((v) => [v.name, v.value]));
  let t = 0;
  const frame = (keys = []) => {
    input.keys = new Set(keys);
    inst.frame(t);
    t += 1 / 60;
  };
  // left (back into the neck, heading right) then up, before the first step
  for (const keys of [[37], [], [38], []]) frame(keys);
  const before = get().body;
  while (get().body === before) frame();
  assert.equal(get().heading, 'Dir.Up');
});

test('mistakes with patterns outside match get clear errors', () => {
  const cases = [
    ['let t = (1, 2); if let (a, b) = t { print(a); }', /this pattern always matches, so 'if let' isn't needed/],
    ['while let x = half(2) { print(x); }', /this pattern always matches, so this 'while let' never stops/],
    ['let Vec2(x, y) = Vec2(1.0, 2.0) else { return; }; print(x);', /this pattern always matches, so the 'else' never runs/],
    ['let (a, b) = (1, 2) else { return; }; print(a);', /this pattern always matches, so the 'else' never runs/],
    ['let Some(x) = half(2); print(x);', /this pattern doesn't match Option<int>\.None, so 'let' needs an 'else' for when it doesn't/],
    ['let Rect(w, h) = Shape.Dot; print(w);', /this pattern doesn't match Shape\.Circle and Shape\.Dot/],
    ['let Some(x) = half(2) else { print("no"); }; print(x);', /the 'else' of 'let \.\.\. else' must leave: end it with return, break or continue/],
    ['var Some(x) = half(2) else { return; };', /only 'let' can take a value apart with a pattern like this/],
    ['if let Some(x) == half(2) { }', /expected '=' after the pattern in 'if let', found '=='/],
    ['if let Some(x) = 5 { }', /this value is an int, not an enum/],
    ['let Some(x) = half(2) else return;', /expected '\{' after 'else', found 'return'/],
    ['for (a, b) in 0..3 { }', /a range gives ints, which can't be taken apart into names/],
    ['let xs: [int] = items[0..2]; for (a, b) in xs { }', /each element here is an int, which can't be taken apart into \(a, b\)/],
  ];
  for (const [body, re] of cases) {
    const list = errorsIn(body, lib);
    has(list, re);
    assert.equal(list.length, 1, `${body}\n${list.join('\n')}`);
  }
  has(errors('var xs: [(int, int, int); 3]; fn main() { for (a, b) in xs { } }'), /each element is a tuple of 3, but 2 names take it apart/);
  has(errors(`${lib} let Some(x) = Option.Some(1); fn main() {}`), /a pattern like this can only take a value apart inside a function/);
  // a pattern that doesn't check still binds its names: one error, not one more for each use
  assert.equal(errorsIn('let Some(x) = 5 else { return; }; print(x);', lib).length, 1);
  assert.equal(errorsIn('match 5 { Some(x) => print(x), _ => {} }', lib).length, 1);
});

test('let chains: lets and conditions joined by && in if let and while let', async () => {
  const src = `${lib}
fn pick(a: Option<int>, b: Option<int>) -> int {
  // both must match, then the condition must hold; else runs if anything fails
  if let Some(x) = a && let Some(y) = b && x < y { return x + y; } else { return -1; }
}
fn grade(k: int) -> int {
  if let Some(h) = half(k) && h > 10 { return 2; } else if let Some(h) = half(k) && h > 2 { return 1; } else { return 0; }
}
fn main() {
  if let Some(h) = half(10) && h > 3 { print("big half", h); }
  if let Some(h) = half(4) && h > 3 { print("never"); } else { print("small half"); }
  print(pick(Option.Some(1), Option.Some(2)), pick(Option.Some(3), Option.Some(2)), pick(Option.None, Option.Some(2)), pick(Option.Some(1), Option.None));
  print(grade(40), grade(8), grade(2), grade(3));
  // a condition can come first, and a let that always matches can name things for the rest
  let on = true;
  if on && let Some(h) = half(6) { print("on", h); }
  let p = (2, 5);
  if let (a, b) = p && a < b { print("ordered", a, b); }
  // the else doesn't see the names the patterns bind: x here is the outer one
  let x = 100;
  if let Some(x) = half(8) && x > 10 { print(x); } else { print("outer", x); }
  push(9); push(0); push(4); push(2);
  var sum = 0;
  while let Some(v) = pop() && v > 0 { sum += v; }
  print("sum", sum, "left", n);
  var turns = 0;
  while turns < 2 && let Some(v) = pop() { turns += 1; print("popped", v); }
}`;
  assert.deepEqual(await run(src), ['big half 5', 'small half', '3 -1 -1 -1', '2 1 0 0', 'on 3', 'ordered 2 5', 'outer 100', 'sum 6 left 1', 'popped 9']);
});

test('a let chain with a condition is a match with a guard', () => {
  const code = (src) => {
    const r = compile(lib + src);
    assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
    const w = r.wat.slice(r.wat.indexOf('(func $f'));
    return w.slice(0, w.indexOf('\n  (func', 5)).split('\n').map((l) => l.replace(/;;.*/, '').trim())
      .filter((l) => l && !l.startsWith('(local ') && l !== 'unreachable').map((l) => l.replace(/^(local\.\w+) \S+/, '$1 L'));
  };
  assert.deepEqual(code('export fn f(k: int) -> int { var s = 0; if let Some(h) = half(k) && h > 2 { s = h; } else { s = -1; } return s; }'),
    code('export fn f(k: int) -> int { var s = 0; match half(k) { Some(h) if h > 2 => { s = h; } _ => { s = -1; } } return s; }'));
  // a longer chain with an else returns when both branches do
  assert.ok(compile(`${lib} fn f(a: Option<int>) -> int { if let Some(x) = a && let Some(y) = half(x) { return y; } else { return 0; } } fn main() { print(f(Option.Some(4))); }`).ok);
  has(errors(`${lib} fn f(a: Option<int>) -> int { if let Some(x) = a && let Some(y) = half(x) { return y; } } fn main() { }`), /doesn't return a value on every path|must return/);
});

test('let chain mistakes', () => {
  has(errorsIn('if let Some(x) = half(2) || true { print(x); }', lib), /'\|\|' can't join a condition that has 'let' in it/);
  has(errorsIn('if let Some(x) = half(2) && x > 0 { } else { print(x); }', lib), /unknown name 'x'/);
  has(errorsIn('if let Some(x) = half(2) && x { }', lib), /guard must be a bool|condition must be a bool/);
  // the names the chain binds have tips, and the hidden flag has none
  const src = `${lib} fn main() { if let Some(x) = half(4) && let Some(y) = half(x) && y > 0 { print(x + y); } else { print(0); } }`;
  const r = compile(src, { hovers: true });
  assert.ok(r.ok);
  const tips = r.hovers.filter((h) => h.start > src.indexOf('fn main') && src.slice(h.start, h.end) === 'y').map((h) => h.text);
  assert.ok(tips.length >= 3 && tips.every((t) => t === 'let y: int'), tips.join(', '));
  assert.ok(!r.hovers.some((h) => /#/.test(h.text)));
});
