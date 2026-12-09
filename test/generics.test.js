import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { out, run, errors, errorsIn } from './helpers.js';
import { compile } from '../src/compiler.js';
import { instantiate, inspectState, seededRandom } from '../src/runtime.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

const LIB = `
struct Box<T> { value: T }
struct Pair<A, B> { a: A, b: B }
enum Option<T> { None, Some(T) }
impl<T> Box<T> {
  fn get(self) -> T { return self.value; }
  fn set(var self, v: T) { self.value = v; }
}
impl<T> Option<T> {
  fn unwrap_or(self, fallback: T) -> T { return match self { Some(x) => x, None => fallback }; }
}
impl<A, B> Pair<A, B> {
  fn swap(self) -> Pair<B, A> { return Pair(self.b, self.a); }
}
fn first<T>(xs: [T]) -> T { return xs[0]; }
fn max_of<T>(a: T, b: T) -> T { return a > b ? a : b; }
fn sum<T>(xs: [T]) -> T {
  var s: T;
  for x in xs { s += x; }
  return s;
}
fn zero<T>() -> T { var z: T; return z; }
`;

test('generic structs and enums take their types from the values in them', async () => {
  assert.equal(await out('print(Box(5), Box(2.5), Box(true), Pair(1, Box(2.0)));', LIB),
    'Box<int>(5) Box<float>(2.5) Box<bool>(true) Pair<int, Box<float>>(1, Box<float>(2.0))');
  assert.equal(await out('print(Option.Some(3), Option.Some(Box(1)));', LIB), 'Option<int>.Some(3) Option<Box<int>>.Some(Box<int>(1))');
  // a variable that starts at zero holds the first variant
  assert.equal(await out('var o: Option<int>; print(o, o.unwrap_or(7));', LIB), 'Option<int>.None 7');
});

test('the type a value should have settles what its arguments leave open', async () => {
  // Option.None says nothing about T: the variable's type, the return type,
  // the parameter's type or the other side of == does
  const src = `${LIB}
fn find(xs: [int], x: int) -> Option<int> {
  for i in 0..len(xs) { if xs[i] == x { return Option.Some(i); } }
  return Option.None;
}
fn show(o: Option<float>) { print(o); }
var nums: [int; 3] = [4, 5, 6];
fn main() {
  let a: Option<bool> = Option.None;
  var b = Option.Some(2);
  b = Option.None;
  show(Option.None);
  print(a, b, find(nums, 6), find(nums, 9), find(nums, 4) == Option.None, b == Option.None);
  // ... and turns an int literal into a float where a float is wanted
  let c: Option<float> = Option.Some(1);
  let d: Box<float> = Box(2);
  let e: float = max_of(1, 2);
  let z: float = zero();
  print(c, d, e, z);
}`;
  assert.deepEqual(await run(src), ['Option<float>.None', 'Option<bool>.None Option<int>.None Option<int>.Some(2) Option<int>.None false true',
    'Option<float>.Some(1.0) Box<float>(2.0) 2.0 0.0']);
});

test('types can be given by hand', async () => {
  assert.equal(await out('print(Option<float>.None, Pair<float, int>(1, 2), zero<int>(), zero<bool>(), first<int>(nums));', `${LIB}\nvar nums: [int; 2] = [8, 9];`),
    'Option<float>.None Pair<float, int>(1.0, 2) 0 false 8');
  assert.equal(await out('let b: Box<Box<int>>= Box(Box(1)); print(b.get().get());', LIB), '1');
});

test('generic functions get a copy for each set of types, and float beats int', async () => {
  const src = `${LIB}
var fs: [float; 3] = [1.0, 2.0, 3.5];
var is: [int; 3] = [1, 2, 3];
fn main() {
  print(sum(fs), sum(is), sum(fs[1..]), first(fs), max_of(1, 2.5), max_of(3, 2));
}`;
  assert.deepEqual(await run(src), ['6.5 6 5.5 1.0 2.5 3']);
  const r = compile(src, { inline: false });
  assert.ok(r.ok);
  const funcs = r.wat.split('\n').filter((l) => l.startsWith('  (func $')).map((l) => /\$(\S+)/.exec(l)[1]);
  // sum<float> serves both float calls
  assert.deepEqual(funcs.filter((f) => f.startsWith('sum')).sort(), ['sum<float>', 'sum<int>']);
  assert.ok(funcs.includes('max_of<int>') && funcs.includes('max_of<float>'));
});

test('impl<T> gives every instance its methods and operators', async () => {
  const src = `${LIB}
struct V2<T> { x: T, y: T }
impl<T> V2<T> {
  fn +(self, o: V2<T>) -> V2<T> { return V2(self.x + o.x, self.y + o.y); }
  fn *(self, k: T) -> V2<T> { return V2(self.x * k, self.y * k); }
  fn of(x: T) -> V2<T> { return V2(x, x); }
}
var vs: [V2<float>; 2];
fn main() {
  var b = Box(1);
  b.set(5);
  print(b.get(), Pair(1, true).swap(), Option.Some(3).unwrap_or(0), Option<int>.None.unwrap_or(9));
  print(V2(1, 2) + V2(3, 4), V2(1.5, 2.0) * 2.0, V2<int>.of(3));
  let w: V2<float> = V2.of(1);
  vs[1] = w + w;
  print(vs[0], vs[1]);
}`;
  assert.deepEqual(await run(src), ['5 Pair<bool, int>(true, 1) 3 9', 'V2<int>(4, 6) V2<float>(3.0, 4.0) V2<int>(3, 3)', 'V2<float>(0.0, 0.0) V2<float>(2.0, 2.0)']);
  // names that WAT identifiers can't hold are spelled with '_'
  const r = compile(src, { inline: false });
  assert.match(r.wat, /\(func \$Pair<bool_int>\.swap|\(func \$Pair<int_bool>\.swap/);
});

test('function values and generics work together', async () => {
  const src = `
fn map<T>(xs: [T], f: fn(T) -> T) { for i in 0..len(xs) { xs[i] = f(xs[i]); } }
fn apply<T, U>(x: T, f: fn(T) -> U) -> U { return f(x); }
fn twice(x: int) -> int { return x * 2; }
fn half(x: int) -> float { return x as float / 2.0; }
var xs: [int; 3] = [1, 2, 3];
fn main() {
  map(xs, twice);
  print(xs[0], xs[1], xs[2], apply(5, half), apply(5, twice));
}`;
  assert.deepEqual(await run(src), ['2 4 6 2.5 10']);
});

test('patterns match instances by the generic name', async () => {
  const src = `${LIB}
fn main() {
  let o: Option<Box<int>> = Option.Some(Box(7));
  match o {
    Option.Some(Box(v)) if v > 5 => print("big", v),
    Some(_) => print("small"),
    None => print("none"),
  }
  let p = Pair(1, 2.0);
  match p { Pair(a, b) => print(a, b) }
}`;
  assert.deepEqual(await run(src), ['big 7', '1 2.0']);
  has(errorsIn('let o = Option.Some(1); match o { Some(1) => print(1) }', LIB), /doesn't handle Option\.None and Option\.Some\(\(\.\.=0 \| 2\.\.\)\)/);
});

test("'<' is still less-than wherever type arguments can't be meant", async () => {
  assert.equal(await out('let a = 1; let b = 2; let c = 3; let T = 4; print(a < b, b > c, a < T, a as float < 2.0, 256 >> 2, 256 >>> 1); var s = 8; s >>= 1; print(s);'),
    'true false true true 64 128\n4');
});

test('generic mistakes get clear errors', () => {
  const e = (body) => errorsIn(body, LIB);
  has(e('let x = Option.None;'), /can't tell which Option this is \[hint: name its types, like Option<int>\.None, or give the variable a type/);
  has(e('let b: Box = Box(1);'), /'Box' needs type arguments: Box<T>/);
  has(e('let b: Box<int, int> = Box(1);'), /'Box' takes 1 type argument \(Box<T>\), but 2 were given/);
  has(e('let b: Box<int> = Box(true);'), /argument 1 of 'Box': expected int, found bool/);
  has(e('let p = Pair(1);'), /'Pair' takes 2 arguments but 1 was given \[hint: signature: Pair\(a: A, b: B\) -> Pair<A, B>\]/);
  has(e('let f = first;'), /'first' is a generic function, so it can't be used as a value/);
  has(e('let y: int = first(5);'), /argument 1 of 'first': expected \[int\], found int/);
  has(e('let o = Option.Nope;'), /enum 'Option' has no variant 'Nope' \[hint: did you mean 'None'\?\]/);
  has(e('let x: int = zero();'.replace('int', 'Vec<int>')), /unknown type 'Vec'/);
  has(e('print(zero());'), /can't tell what T is in this call of 'zero'/);
  has(e('print(Box<int, int>(1));'), /'Box' takes 1 type argument/);
  has(errors('struct Box<T> { value: Tt } fn main() {}'), /unknown type 'Tt' \[hint: did you mean 'T'\?\]/);
  has(errors('struct Box<T> { value: T } impl<T> Box<T> { fn get(self) -> Q { return 1; } } fn main() {}'), /unknown type 'Q'/);
  has(errors('struct Box<T> { value: T } impl Box { fn get(self) -> int { return 1; } } fn main() {}'), /must work for every Box: write impl<T> Box<T>/);
  has(errors('struct Box<T> { value: T } impl Box<int> { fn get(self) -> int { return 1; } } fn main() {}'), /methods for just one kind of Box, like Box<int>, aren't supported/);
  has(errors('struct Vec2 { x: int } impl<T> Vec2<T> { } fn main() {}'), /'Vec2' has no type parameters/);
  has(errors('struct Box<T> { value: T } impl<T> Box<T> { fn map<U>(self) {} } fn main() {}'), /methods can't have type parameters of their own/);
  has(errors('fn main<T>() {}'), /'main' can't have type parameters/);
  has(errors('struct Box<int> { value: int } fn main() {}'), /'int' is a built-in type, so it can't name a type parameter/);
  has(errors('enum List<T> { Cons(T, List<T>), Nil } fn main() { let l: List<int> = List.Nil; }'), /enum 'List<int>' contains itself/);
  has(errors('struct Box<T> { value: T } fn deep<T>(x: T) -> int { return deep(Box(x)); } fn main() { print(deep(1)); }'), /'deep' is used with too many different types/);
});

test('a mistake inside a generic is reported once, saying which instance found it', () => {
  const list = errors('fn bad<T>(x: T) -> T { return x + true; } fn main() { print(bad(1), bad(2.0)); }');
  assert.equal(list.length, 1);
  assert.match(list[0], /can't apply '\+' to int and bool \[hint: in bad<int>\]/);
});

test('the snake example plays: Ring<Cell>, Ring<Dir> and Option<Cell> at work', async () => {
  const src = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const r = compile(src, { exportState: true });
  assert.ok(r.ok, r.errors?.map((x) => x.message).join('\n'));
  const input = { mouseX: 0, mouseY: 0, mouseDown: false, keys: new Set() };
  const inst = await instantiate(r, { input, random: seededRandom(7), sound: () => {} });
  inst.main();
  const state = () => Object.fromEntries(inspectState(inst, { items: 704 }).map((v) => [v.name, v]));
  const s0 = state();
  assert.equal(s0.body.type, 'Ring<Cell>');
  assert.equal(s0.turns.value, 'Ring<Dir>(turn_list[0..3], 0, 0)');
  assert.match(s0.food.value, /^Option<Cell>\.Some\(Cell\(\d+, \d+\)\)$/);
  assert.equal(s0.best.value, 'Option<int>.None');
  // steer greedily toward the food, never into a wall or the body
  const DIRS = { Up: [0, -1, 38], Down: [0, 1, 40], Left: [-1, 0, 37], Right: [1, 0, 39] };
  let pressed = 0;
  let top = 0;
  for (let f = 0; f < 60 * 20; f++) {
    const s = state();
    input.keys.clear();
    const [, start, n] = /, (\d+), (\d+)\)$/.exec(s.body.value).map(Number);
    const cells = [...s.body_cells.value.matchAll(/Cell\((-?\d+), (-?\d+)\)/g)].map((m) => [+m[1], +m[2]]);
    const body = Array.from({ length: n }, (_, i) => cells[(start + i) % 704]);
    const taken = new Set(body.slice(0, -1).map(([x, y]) => `${x},${y}`));
    const [hx, hy] = body[0];
    const food = /Cell\((\d+), (\d+)\)/.exec(s.food.value);
    const heading = s.heading.value.replace('Dir.', '');
    let best = null;
    for (const [dx, dy, key] of Object.values(DIRS)) {
      if (DIRS[heading][0] + dx === 0 && DIRS[heading][1] + dy === 0) continue;
      const x = hx + dx;
      const y = hy + dy;
      if (x < 0 || y < 0 || x >= 32 || y >= 22 || taken.has(`${x},${y}`)) continue;
      const d = food ? Math.abs(+food[1] - x) + Math.abs(+food[2] - y) : 0;
      if (!best || d < best.d) best = { d, key };
    }
    if (best && best.key !== DIRS[heading][2] && !pressed) input.keys.add((pressed = best.key));
    else pressed = 0;
    top = Math.max(top, +s.score.value);
    inst.frame(f / 60);
  }
  assert.ok(top >= 5, `score ${top}`);
  const s = state();
  assert.equal(s.alive.value, 'true');
  // the body grows by one cell for each piece of food
  assert.equal(+/, (\d+)\)$/.exec(s.body.value)[1], +s.score.value + 4);
});
