import { test } from 'node:test';
import assert from 'node:assert/strict';
import { out, run, errors, errorsIn } from './helpers.js';
import { compile } from '../src/compiler.js';
import { instantiate, inspectState } from '../src/runtime.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

test('tuples are made with (a, b), print the same way, and compare', async () => {
  assert.equal(await out('let t = ((1, 2), true); print(t, t.0, t.1, t.0.1, (1.5, -2));'), '((1, 2), true) (1, 2) true 2 (1.5, -2)');
  assert.equal(await out('print((1, 2) == (1, 2), (1, 2) == (2, 1), (1, true) != (1, false));'), 'true false true');
  // one value in parentheses is still just that value, and a trailing comma is fine
  assert.equal(await out('let a = 2; print((a + 1) * 3, (a), (1, 2,));'), '9 2 (1, 2)');
});

test('functions return tuples, and let takes them apart', async () => {
  const src = `
fn divmod(a: int, b: int) -> (int, int) { return (a / b, a % b); }
fn minmax(xs: [float]) -> (float, float) {
  var lo = xs[0];
  var hi = xs[0];
  for x in xs { lo = min(lo, x); hi = max(hi, x); }
  return (lo, hi);
}
var fs: [float; 4] = [3.0, -1.5, 8.25, 2.0];
fn main() {
  let (q, r) = divmod(17, 5);
  var (lo, hi) = minmax(fs);
  hi += 1.0;
  let ((a, _), flag) = ((1, 2), true);
  let (x, y): (float, float) = (1, 2);    // the annotation makes the ints floats
  print(q, r, lo, hi, a, flag, x, y, minmax(fs[2..]).0);
}`;
  assert.deepEqual(await run(src), ['3 2 -1.5 9.25 1 true 1.0 2.0 2.0']);
});

test('globals can be declared by taking a tuple apart', async () => {
  const src = `
const SIZE = (320, 240);
let (W, H) = SIZE;                 // constants
var (score, (lives, speed)) = (0, (3, 1.5));   // globals
let ARR_LEN = W / 32;
var cells: [int; ARR_LEN];
fn main() {
  lives -= 1;
  (score, speed) = (score + 10, speed * 2.0);
  print(W, H, score, lives, speed, len(cells));
}`;
  assert.deepEqual(await run(src), ['320 240 10 2 3.0 10']);
});

test('the hidden tuple is out of reach, so your own names never clash with it', async () => {
  assert.equal(await out('let __tuple1 = 3; var (a, b) = (1, 2); (a, b) = (b, a); print(__tuple1, a, b);'), '3 2 1');
});

test('(a, b) = (b, a) works out the right side before assigning anything', async () => {
  const src = `
var arr: [int; 3] = [1, 2, 3];
struct P { x: int, y: int }
fn main() {
  var a = 1;
  var b = 2;
  var c = 3;
  (a, b) = (b, a);
  print(a, b);
  (a, b, c) = (b, c, a);
  print(a, b, c);
  var p = P(5, 6);
  (p.x, p.y) = (p.y, p.x);
  (arr[0], arr[2]) = (arr[2], arr[0]);
  (a, _) = (100, 200);
  ((b, c), a) = ((7, 8), 9);
  print(p.x, p.y, arr[0], arr[2], a, b, c);
}`;
  assert.deepEqual(await run(src), ['2 1', '1 3 2', '6 5 3 1 9 7 8']);
});

test('tuples go wherever values go', async () => {
  const src = `
struct Vec2 { x: float, y: float }
struct Seg { ends: (Vec2, Vec2), id: int }
enum Msg { Move((int, int)), Quit }
enum Option<T> { None, Some(T) }
fn first<T>(xs: [T]) -> Option<T> { return len(xs) > 0 ? Option.Some(xs[0]) : Option.None; }
fn swap<A, B>(p: (A, B)) -> (B, A) { return (p.1, p.0); }
fn mk() -> (int, int) { return (4, 5); }
var maker: fn() -> (int, int) = mk;
var cells: [(int, int); 2] = [(1, 2), (3, 4)];
const ORIGIN = (0, 0);
fn main() {
  let s = Seg((Vec2(0.0, 0.0), Vec2(1.0, 2.0)), 7);
  cells[1].0 = 30;
  print(s, s.ends.1.y, Msg.Move((1, 2)));
  print(first(cells), first(cells[2..]), swap((1, true)), maker(), maker().1, ORIGIN, cells[1]);
}`;
  assert.deepEqual(await run(src), [
    'Seg((Vec2(0.0, 0.0), Vec2(1.0, 2.0)), 7) 2.0 Msg.Move((1, 2))',
    'Option<(int, int)>.Some((1, 2)) Option<(int, int)>.None (true, 1) (4, 5) 5 (0, 0) (30, 4)',
  ]);
});

test('match takes tuples apart, and checks they are all handled', async () => {
  const src = `
enum Dir { Up, Down }
fn classify(p: (int, int)) -> str {
  return match p {
    (0, 0) => "origin",
    (0, _) | (_, 0) => "axis",
    (x, y) if x == y => "diagonal",
    _ => "plane",
  };
}
fn main() {
  print(classify((0, 0)), classify((0, 5)), classify((3, 3)), classify((1, 2)));
  let g = (Dir.Down, 3);
  match g {
    (Up, 0) => print("up0"),
    (Up, n) => print("up", n),
    (Down, ..) => print("down"),
  }
  // matching on two values at once
  match (g.1 > 2, g.0) {
    (true, Down) => print("big, down"),
    (true, Up) | (false, _) => print("else"),
  }
}`;
  assert.deepEqual(await run(src), ['origin axis diagonal plane', 'down', 'big, down']);
  has(errorsIn('let g = (Dir.Up, 1); match g { (Up, 0) => print(1), (Down, _) => print(2) }', 'enum Dir { Up, Down }'),
    /this match doesn't handle \(Up, \(\.\.=-1 \| 1\.\.\)\)/);
  has(errorsIn('let t = (1, 2); match t { (a, b, c) => print(1) }'), /this tuple has 2 elements \(int, int\), but the pattern has 3/);
  has(errorsIn('match 5 { (a, b) => print(a) }'), /this match is on an int, not a tuple/);
  // ...and only that: the names in the pattern still exist
  assert.equal(errorsIn('match 5 { (a, b) => print(a) }').length, 1);
});

test('tuples cost nothing: a swap is moves between locals', () => {
  const r = compile(`export fn f(x0: int, y0: int) -> int {
  var x = x0;
  var y = y0;
  (x, y) = (y, x);
  return x * 10 + y;
}`);
  assert.ok(r.ok);
  const body = r.wat.slice(r.wat.indexOf('(func $f'));
  assert.doesNotMatch(body, /i32\.(load|store)|call /);
});

test('taking a tuple apart copies nothing: the names take over its locals', () => {
  // the same instructions, apart from comments and local names
  const code = (src) => {
    const r = compile(src);
    assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
    const w = r.wat.slice(r.wat.indexOf('(func $f'));
    return w.split('\n').map((l) => l.replace(/;;.*/, '').trim()).filter((l) => l && !l.startsWith('(local '))
      .map((l) => l.replace(/^(local\.\w+) \S+/, '$1 L'));
  };
  const lib = `fn parts(n: int) -> ((int, int), float) { return ((n / 10, n % 10), n as float * 0.5); }\n`;
  const apart = code(`${lib}export fn f(n: int) -> float { let ((a, b), h) = parts(n); var c = a; c += b; return c as float + h; }`);
  const whole = code(`${lib}export fn f(n: int) -> float { let t = parts(n); var c = t.0.0; c += t.0.1; return c as float + t.1; }`);
  assert.deepEqual(apart, whole);
  // and the locals are named for the variables, not the hidden tuple
  const r = compile(`${lib}export fn f(n: int) -> int { let ((a, b), _) = parts(n); return a - b; }`);
  assert.match(r.wat, /\(local \$a i32\)/);
  assert.doesNotMatch(r.wat.slice(r.wat.indexOf('(func $f')), /\$tuple#\d+\.0\.0/);
});

test('exported functions return tuples to JavaScript as arrays, and the State tab shows them', async () => {
  const src = `
enum Dir { Up, Down }
var g: (Dir, int);
var cells: [(int, int); 2] = [(1, 2), (3, 4)];
export fn halves(a: int) -> (int, float) { return (a / 2, a as float / 2.0); }
fn main() { g = (Dir.Down, 3); }`;
  const r = compile(src, { exportState: true });
  assert.ok(r.ok);
  const inst = await instantiate(r, { print() {} });
  inst.main();
  assert.deepEqual(inst.exports.halves(5), [2, 2.5]);
  const st = Object.fromEntries(inspectState(inst).map((v) => [v.name, `${v.type} = ${v.value}`]));
  assert.equal(st.g, '(Dir, int) = (Dir.Down, 3)');
  assert.equal(st.cells, '[(int, int); 2] = [(1, 2), (3, 4)]');
});

test('tuple mistakes get clear errors', () => {
  has(errorsIn('let (a, b) = 5;'), /only a tuple can be taken apart into \(a, b\), not an int/);
  has(errorsIn('let (a, b) = (1, 2, 3);'), /this tuple has 3 elements, but 2 names take it apart \[hint: write a name or _ for each element: \(a, b, c\)\]/);
  has(errorsIn('let t = (1, 2); print(t.2);'), /this tuple has no element 2 \[hint: it has 2: \.0, \.1\]/);
  has(errorsIn('let t = (1, 2); print(t + t);'), /tuples have no '\+' built in; work on their elements, like \(a\.0 \+ b\.0, a\.1 \+ b\.1\)/);
  has(errorsIn('var a = 1; (a, 5) = (1, 2);'), /can't assign to this expression/);
  has(errorsIn('var a = 1; var b = 2; (a, b) += (1, 2);'), /'\+=' can't assign to a tuple of places/);
  has(errorsIn('let x: (int) = 1;'), /a tuple type needs at least two types \[hint: for a single int, leave out the parentheses\]/);
  has(errorsIn('let (a) = 1;'), /taking a tuple apart needs at least two names/);
  has(errorsIn('let (a, b);'), /'let \(\.\.\.\)' needs a value to take apart/);
  has(errorsIn('let t: (int, float) = (1, true);'), /'t': expected \(int, float\), found \(int, bool\)/);
  has(errorsIn('let (a, (b, _)): (int, (float, int)) = (1, (true, 2));'), /'\(a, \(b, _\)\)': expected \(int, \(float, int\)\), found \(int, \(bool, int\)\)/);
  has(errorsIn('let (a, (b, a)) = (1, (2, 3));'), /'a' is bound twice in this pattern/);
  // at the top level too, with one error each
  for (const [src, re] of [
    ['let (a, b) = 5; fn main() {}', /only a tuple can be taken apart into \(a, b\), not an int/],
    ['let (a, b) = (1, 2, 3); fn main() {}', /this tuple has 3 elements, but 2 names take it apart/],
    ['let (a, b): (int, float) = (1, true); fn main() {}', /'\(a, b\)': expected \(int, float\), found \(int, bool\)/],
    ['fn f() -> (int, int) { return (1, 2); } var (a, b) = f(); fn main() {}', /functions can't be called in constant expressions/],
  ]) {
    const list = errors(src);
    has(list, re);
    assert.equal(list.length, 1, list.join('\n'));
  }
  has(errors('fn f() -> () { } fn main() {}'), /'\(\)' isn't a type/);
});
