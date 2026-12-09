import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { compile } from '../src/compiler.js';

/**
 * The hover text at a spot in src, or null. The spot is given by some text
 * around it, with '|' just before the name: at(r, src, 'print(|q + r').
 */
function hoverAt(r, src, where) {
  const bar = where.indexOf('|');
  const needle = where.replace('|', '');
  const i = src.indexOf(needle);
  assert.ok(i >= 0 && src.indexOf(needle, i + 1) < 0, `'${needle}' must occur once`);
  const at = i + Math.max(bar, 0);
  return r.hovers.find((h) => h.start <= at && at < h.end)?.text ?? null;
}

const src = `enum Option<T> { None, Some(T) }
enum Dir { Up, Down }
struct Vec2 { x: float, y: float }
impl Vec2 {
  fn len(self) -> float { return sqrt(self.x * self.x + self.y * self.y); }
}
const SPEED = 2.5;
const ROWS = 22;
var score = 0;
var grid: [int; 16];
var cells: [(int, int); 4];
var fl: [float; 3];
fn divmod(a: int, b: int) -> (int, int) { return (a / b, a % b); }
fn first<T>(xs: [T]) -> Option<T> { return len(xs) > 0 ? Option.Some(xs[0]) : Option.None; }
fn main() {
  let (q, r) = divmod(17, 5);
  var v = Vec2(3.0, 4.0);
  v.x += SPEED;
  let o = first(cells);
  let p = first(fl);
  if let Some(c) = o { print(c.0, v.len(), grid[0]); }
  match Dir.Up { Up => {} Down => {} }
  for (a, b) in cells { score += a * b; }
  for i in 0..ROWS { }
  let w = f32x4(1.0);
  print(q + r, w.y, rand(), min(1, 2), p);
}`;

test('hovering a name says what it is', () => {
  const r = compile(src, { hovers: true });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  const at = (where) => hoverAt(r, src, where);
  // variables, wherever they're declared or used
  assert.equal(at('let (|q, r)'), 'let q: int');
  assert.equal(at('print(|q + r'), 'let q: int');
  assert.equal(at('|v.x += SPEED'), 'var v: Vec2');
  assert.equal(at('(|a / b'), 'param a: int');
  assert.equal(at('print(|c.0'), 'let c: (int, int)');
  assert.equal(at('for |i in'), 'let i: int');
  assert.equal(at('sqrt(|self.x'), 'self: Vec2');
  assert.equal(at('+= |SPEED'), 'const SPEED: float = 2.5');
  assert.equal(at('0..|ROWS'), 'const ROWS: int = 22');
  assert.equal(at('|score += '), 'var score: int');
  assert.equal(at('|grid[0]'), 'var grid: [int; 16]');
  assert.equal(at('in |cells {'), 'var cells: [(int, int); 4]');
  // functions, methods, constructors and built-ins
  assert.equal(at('= |divmod(17'), 'fn divmod(a: int, b: int) -> (int, int)');
  assert.equal(at('fn |len'), 'fn Vec2.len(self) -> float');
  assert.equal(at('v.|len()'), 'fn Vec2.len(self) -> float');
  assert.equal(at('v = |Vec2('), 'struct Vec2 { x: float, y: float }');
  assert.equal(at('|sqrt('), 'fn sqrt(float) -> float    (built in)');
  assert.equal(at('|rand()'), 'fn rand() -> float    (built in)');
  assert.equal(at('|min(1'), 'fn min(int, int) -> int    (built in)');
  // fields, tuple elements, vector lanes, variants in values and in patterns
  assert.equal(at('v.|x +='), 'field Vec2.x: float');
  assert.equal(at('c.|0'), 'element 0: int    (of (int, int))');
  assert.equal(at('w.|y'), 'lane y: float    (of f32x4)');
  assert.equal(at('Dir.|Up {'), 'Dir.Up');
  assert.equal(at('{ |Up =>'), 'Dir.Up');
  assert.equal(at('if let |Some(c)'), 'Option<(int, int)>.Some((int, int))');
  // types and declarations
  assert.equal(at('enum |Dir'), 'enum Dir { Up, Down }');
  assert.equal(at('enum |Option'), 'enum Option<T> { None, Some(T) }');
  assert.equal(at('fn |main'), 'fn main()');
});

test('operators defined in an impl say which method runs', () => {
  const code = `struct C { re: float, im: float }
impl C {
  fn *(self, o: C) -> C { return C(self.re * o.re - self.im * o.im, self.re * o.im + self.im * o.re); }
}
fn main() {
  let z = C(0.0, 1.0);
  let w = z * z;
  print(w.re);
}`;
  const r = compile(code, { hovers: true });
  assert.equal(hoverAt(r, code, 'fn |*('), 'fn C.*(self, o: C) -> C');
  assert.equal(hoverAt(r, code, 'z |* z'), 'fn C.*(self, o: C) -> C');
  assert.equal(hoverAt(r, code, 'self.re |* o.re'), null); // plain float math
});

test('generics show the types each copy was made for', () => {
  const r = compile(src, { hovers: true });
  const at = (where) => hoverAt(r, src, where);
  // the template's own name says what it is in general
  assert.equal(at('fn |first'), 'fn first<T>(xs: [T]) -> Option<T>');
  // a call names the copy it calls
  assert.equal(at('|first(cells)'), 'fn first<(int, int)>(xs: [(int, int)]) -> Option<(int, int)>');
  assert.equal(at('|first(fl)'), 'fn first<float>(xs: [float]) -> Option<float>');
  // inside, a name has a type per copy, lined up
  const both = [
    'param xs: [(int, int)]    (in first<(int, int)>)',
    'param xs: [float]         (in first<float>)',
  ].join('\n');
  assert.equal(at('(|xs: [T]'), both);
  assert.equal(at('len(|xs)'), both);
  // a generic type written in the template: just its name, per copy
  assert.equal(at('-> |Option<T> {'), [
    'enum Option<(int, int)> { None, Some((int, int)) }    (in first<(int, int)>)',
    'enum Option<float> { None, Some(float) }              (in first<float>)',
  ].join('\n'));
  assert.equal(at('let |o ='), 'let o: Option<(int, int)>');
});

test("the parser's hidden names never show, and taking a tuple apart shows just the names", () => {
  const r = compile(src, { hovers: true });
  assert.equal(hoverAt(r, src, 'let (|q, r)'), 'let q: int');
  assert.equal(hoverAt(r, src, 'for (|a, b)'), 'let a: int');
  assert.equal(hoverAt(r, src, 'let |(q, r)'), null);
  assert.ok(r.hovers.every((h) => !h.text.includes('#')));
});

test('hovers work while the program has errors, except for what is wrong', () => {
  const bad = `fn main() {
  let n = 4;
  let error = n * 2;
  let s = n + true;
  print(error, s, nope);
}`;
  const r = compile(bad, { hovers: true });
  assert.equal(r.ok, false);
  assert.equal(hoverAt(r, bad, '= |n * 2'), 'let n: int');
  assert.equal(hoverAt(r, bad, 'let |error'), 'let error: int');
  assert.equal(hoverAt(r, bad, 'print(|error'), 'let error: int');
  assert.equal(hoverAt(r, bad, 'let |s'), null);
  assert.equal(hoverAt(r, bad, '|nope'), null);
  // and only when asked for
  assert.equal(compile(bad).hovers, undefined);
});

test('in every example, each hover covers a name in your code', () => {
  const dir = new URL('../examples/', import.meta.url);
  let total = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.kiln'))) {
    const code = readFileSync(new URL(f, dir), 'utf8');
    const r = compile(code, { hovers: true });
    assert.ok(r.ok, f);
    for (const h of r.hovers) {
      const text = code.slice(h.start, h.end);
      assert.match(text, /^([A-Za-z_]\w*|\d+|[-+*/%<>=!]+)$/, `${f}:${h.line}: '${text}'`);
      assert.ok(h.text && !h.text.includes('#'), `${f}:${h.line}: ${h.text}`);
    }
    total += r.hovers.length;
  }
  assert.ok(total > 2000, `${total} hovers`);
});
