// Slices: a view of part of an array, [T], that functions take and return.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { out, run, errors, errorsIn } from './helpers.js';
import { compile } from '../src/compiler.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

/** The body of one function in a module's WAT listing. */
function funcWat(wat, name) {
  const start = wat.indexOf(`(func $${name} `);
  assert.ok(start >= 0, `no function ${name}`);
  return wat.slice(start, wat.indexOf('\n  )', start));
}

const SUM = 'fn sum(xs: [int]) -> int {\n  var t = 0;\n  for x in xs { t += x; }\n  return t;\n}';

test('a var array passes as a slice of all of it; ranges take part of it', async () => {
  assert.equal(
    await out('print(sum(grid), sum(grid[1..3]), sum(grid[..2]), sum(grid[5..]), sum(grid[2..=3]), len(grid[2..5]), len(grid));', `var grid = [5, 1, 4, 2, 3, 9, 7];\n${SUM}`),
    '31 5 6 16 6 3 7',
  );
});

test('writes through a slice change the array it points into', async () => {
  const src = `
var store: [int; 6];
fn fill(xs: [int], v: int) {
  for i in 0..len(xs) { xs[i] = v; }
}
fn main() {
  fill(store[2..5], 8);
  let s = store[1..];
  s[0] = 1;
  s[4] += 10;
  s[4] *= 2;
  print(store[0], store[1], store[2], store[4], store[5]);
}`;
  // s[4] is store[5]
  assert.deepEqual(await run(src), ['0 1 8 8 20']);
});

test('slices of slices, empty slices, and a slice returned from a function', async () => {
  const src = `
var a = [1, 2, 3, 4, 5, 6, 7, 8];
fn tail(xs: [int]) -> [int] { return xs[1..]; }
fn main() {
  let s = a[1..7][1..5][1..3];
  print(len(s), s[0], s[1]);
  print(len(a[3..3]), len(a[8..]), len(a[..0]));
  print(tail(tail(a))[0], len(tail(a[7..])));
}`;
  assert.deepEqual(await run(src), ['2 4 5', '0 0 0', '3 0']);
});

test('the bounds of a slice are evaluated once, left to right', async () => {
  const src = `
var a = [1, 2, 3, 4, 5];
var n = 0;
fn next() -> int { n += 1; return n; }
fn main() {
  let s = a[next()..next() + 2];
  print(len(s), s[0], n);
}`;
  assert.deepEqual(await run(src), ['3 2 2']);
});

test('for x in ... walks an array, a let array, or a slice', async () => {
  const src = `
struct P { x: float, y: float }
var pts = [P(0.0, 1.0), P(2.0, 3.0)];
var a = [1, 2, 3, 4, 5];
let FIXED = [10, 20, 30];
fn main() {
  var t = 0;
  for f in FIXED { t += f; }
  print(t);
  for p in pts { print(p.x + p.y); }
  for x in a[1..4] { print(x); }
  for x in a {
    if x == 2 { continue; }
    if x == 4 { break; }
    print(x * 100);
  }
}`;
  assert.deepEqual(await run(src), ['60', '1.0', '5.0', '2', '3', '4', '100', '300']);
});

test('for x in ... evaluates the slice once, and assigning the variable it came from changes nothing', async () => {
  const src = `
var a = [1, 2, 3];
var b = [7, 8];
fn every() -> [int] { print("once"); return a; }
fn main() {
  for x in every() { print(x); }
  var s = a[0..];
  for x in s { s = b; print(x); }
  print(len(s));
}`;
  assert.deepEqual(await run(src), ['once', '1', '2', '3', '1', '2', '3', '2']);
});

test('for x in ... sees writes to elements it has not reached yet', async () => {
  const src = `
var a = [1, 2, 3, 4];
fn main() {
  for x in a {
    if x < 4 { a[x] += 10; }
    print(x);
  }
}`;
  // a[1] becomes 12 before it is read, and so on down the line
  assert.deepEqual(await run(src), ['1', '12', '3', '14']);
});

test('the loop variable of for x in ... is read-only, as in a range loop', () => {
  has(errorsIn('for x in a { x = 1; }', 'var a = [1, 2];'), /can't assign to loop variable 'x'/);
  has(errorsIn('for x in 5 { }'), /can't loop over an int/);
});

test('structs and enums can hold slices; a struct can hold a slice of itself', async () => {
  const src = `
struct T { v: int, kids: [T] }
struct Bag { items: [int] }
impl Bag {
  fn sum(self) -> int { var t = 0; for x in self.items { t += x; } return t; }
}
enum E { Many(xs: [int]), None }
var nodes: [T; 7];
var a = [1, 2, 3];
fn total(t: T) -> int {
  var s = t.v;
  for k in t.kids { s += total(k); }
  return s;
}
fn main() {
  for i in 0..7 { nodes[i] = T(i + 1, nodes[0..0]); }
  nodes[0].kids = nodes[1..3];
  nodes[1].kids = nodes[3..5];
  nodes[2].kids = nodes[5..7];
  print(total(nodes[0]), len(nodes[1].kids));
  print(Bag(a[1..]).sum());
  match E.Many(a) {
    Many(xs) => print(len(xs), xs[2]),
    None => print("none"),
  }
}`;
  assert.deepEqual(await run(src), ['28 2', '5', '3 3']);
});

test('elements of a slice of structs can be read, written field by field and changed by var self methods', async () => {
  const src = `
struct C { n: int, f: float }
impl C {
  fn bump(var self) { self.n += 1; }
}
var cs: [C; 3];
fn shift(xs: [C], d: float) {
  for i in 0..len(xs) { xs[i].f += d; }
}
fn main() {
  shift(cs[1..], 2.5);
  let s = cs[1..];
  s[0].bump();
  s[0].bump();
  s[1] = C(7, s[1].f * 2.0);
  print(cs[0], cs[1], cs[2]);
}`;
  assert.deepEqual(await run(src), ['C(0, 0.0) C(2, 2.5) C(7, 5.0)']);
});

test('a global slice starts empty; arrays of slices', async () => {
  const src = `
var view: [int];
var rows: [[int]; 2];
var a = [1, 2, 3, 4];
fn main() {
  print(len(view), len(rows[0]));
  view = a[1..];
  rows[0] = a[..2];
  rows[1] = a[2..];
  for r in rows { var t = 0; for x in r { t += x; } print(t); }
  rows[1][0] = 9;
  print(a[2]);
}
fn frame(t: float) { view[0] += 1; print(view[0], len(view)); }`;
  assert.deepEqual(await run(src, { frames: 2 }), ['0 0', '3', '7', '9', '3 3', '4 3']);
});

test('slices of bools, enums and vectors', async () => {
  const src = `
enum Cell { Air, Sand }
var bs = [true, false];
var g: [Cell; 3];
var vs: [f32x4; 2];
fn flip(b: [bool]) { for i in 0..len(b) { b[i] = !b[i]; } }
fn main() {
  flip(bs);
  g[1] = Cell.Sand;
  var n = 0;
  for c in g[1..] { if c == Cell.Sand { n += 1; } }
  let s = vs[0..];
  s[1] = f32x4(1.0, 2.0, 3.0, 4.0);
  print(bs[0], bs[1], n, vs[1]);
}`;
  assert.deepEqual(await run(src), ['false true 1 f32x4(1.0, 2.0, 3.0, 4.0)']);
});

test('an index out of a slice traps with the index, the length and the line', async () => {
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let s = a[1..];\n  let i = 2;\n  print(s[i]);\n}'), /index 2 is out of bounds for 's', which has 2 elements \(line 5\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let s = a[1..];\n  let i = -1;\n  s[i] = 0;\n}'), /index -1 is out of bounds for 's', which has 2 elements \(line 5\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn get(xs: [int], i: int) -> int { return xs[i]; }\nfn main() {\n  print(get(a, 3));\n}'), /index 3 is out of bounds for 'xs', which has 3 elements \(line 2\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nvar v: [int];\nfn main() {\n  print(v[0]);\n}'), /index 0 is out of bounds for 'v', which has 0 elements \(line 4\)/);
});

test('a range outside a slice or array traps with the range as written', async () => {
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let s = a[1..];\n  let i = 3;\n  print(len(s[1..i]));\n}'), /can't slice 1\.\.3 out of 's', which has 2 elements \(line 5\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let i = 2;\n  print(len(a[i..1]));\n}'), /can't slice 2\.\.1 out of 'a', which has 3 elements \(line 4\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let i = 3;\n  print(len(a[1..=i]));\n}'), /can't slice 1\.\.=3 out of 'a', which has 3 elements \(line 4\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let i = -1;\n  print(len(a[i..]));\n}'), /can't slice -1\.\.3 out of 'a', which has 3 elements \(line 4\)/);
  await assert.rejects(run('var a = [1, 2, 3];\nfn main() {\n  let i = 2147483647;\n  print(len(a[0..=i]));\n}'), /can't slice 0\.\.=2147483647 out of 'a'/);
});

test('constant bounds outside an array are compile errors', () => {
  has(errorsIn('print(len(a[1..5]));', 'var a = [1, 2, 3];'), /'a' has 3 elements, so a slice of it can't end at 5/);
  has(errorsIn('print(len(a[2..1]));', 'var a = [1, 2, 3];'), /this slice ends \(at 1\) before it starts \(at 2\)/);
  assert.deepEqual(errorsIn('print(len(a[3..]), len(a[..0]), len(a[0..=2]));', 'var a = [1, 2, 3];'), []);
});

test("let arrays can be looped over and measured, but not passed around or sliced", () => {
  has(errorsIn('f(A);', 'let A = [1, 2];\nfn f(xs: [int]) {}'), /'A' was declared with 'let', so it can't be passed around or sliced/);
  has(errorsIn('let s = A[0..1];', 'let A = [1, 2];'), /'A' was declared with 'let'/);
  assert.deepEqual(errorsIn('for x in A { print(x); } print(len(A), A[1]);', 'let A = [1, 2];'), []);
});

test('global slices start empty: an array is not a constant', () => {
  has(errors('var a = [1, 2];\nvar s: [int] = a;\nfn main() {}'), /'a' is an array, and can't be used in a constant expression/);
  // only the one error, not a second one about the initial value
  assert.equal(errors('var a = [1, 2];\nvar s: [int] = a;\nfn main() {}').length, 1);
});

test('slices have no ==, no printing, no fields, no methods and no arithmetic', () => {
  const A = 'var a = [1, 2];\nstruct B { xs: [int] }';
  has(errorsIn('print(a[0..]);', A), /can't print a whole slice/);
  has(errorsIn('print(B(a));', A), /can't print/);
  has(errorsIn('print(a[0..] == a[0..]);', A), /slices have no ==; compare their lengths and elements/);
  has(errorsIn('print(B(a) == B(a));', A), /B holds a slice, and slices have no ==/);
  has(errorsIn('let s = a[0..]; print(s.len);', A), /\[int\] values don't have fields \[hint: its length is len\(\.\.\.\)\]/);
  has(errorsIn('let s = a[0..]; print(s.len());', A), /\[int\] values don't have methods \[hint: its length is len\(\.\.\.\)\]/);
  has(errorsIn('let s = -a;', A), /can't apply '-' to \[int\]/);
  has(errorsIn('let s = select(true, a, a);', A), /'select' works on single values, not slices/);
  has(errorsIn('a[0..] = a;', A), /can't assign to this expression/);
});

test('slice types must match, and hold something an array can hold', () => {
  has(errorsIn('f(a);', 'var a = [1.0, 2.0];\nfn f(xs: [int]) {}'), /argument 1 of 'f': expected \[int\], found \[float\]/);
  has(errors('fn f(xs: [str]) {}\nfn main() {}'), /slices of strings are not supported/);
  has(errors('fn f(xs: [Foo]) {}\nfn main() {}'), /unknown type 'Foo'/);
  has(errors('fn f(xs: [[int; 3]]) {}\nfn main() {}'), /array types are only allowed for top-level variables/);
  has(errorsIn('let s = "hello"; print(s[1..3]);'), /strings can't be sliced/);
});

test('a slice is two wasm values, a pointer and a length; small functions that take one inline', async () => {
  const src = `var a = [1, 2, 3, 4];\n${SUM}\nfn first(xs: [int]) -> int { return xs[0]; }\nfn main() { print(sum(a), first(a[2..]), first(a)); }`;
  const r = compile(src);
  assert.ok(r.ok);
  const body = funcWat(r.wat, 'sum');
  assert.match(body, /\(param \$xs\.ptr i32\) \(param \$xs\.len i32\)/);
  // a slice parameter is walked in place, without copying it to other locals
  assert.doesNotMatch(body, /\$x\.items/);
  assert.match(body, /i32\.ge_u/);
  assert.doesNotMatch(r.wat, /call \$first/);
  assert.deepEqual(await run(src), ['10 3 1']);
  const plain = compile(src, { inline: false });
  assert.match(plain.wat, /call \$first/);
});

test('a slice of a whole array with constant bounds is two constants, with no check', () => {
  const r = compile('var a = [1, 2, 3, 4];\nfn n(xs: [int]) -> int { return len(xs); }\nfn main() { print(n(a[1..3])); }', { inline: false });
  assert.ok(r.ok);
  const main = funcWat(r.wat, 'main');
  assert.doesNotMatch(main, /__trap_bounds/);
  assert.match(main, /i32\.const 2\n\s+call \$n/);
});
