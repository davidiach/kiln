import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { highlightKiln } from '../web/highlight.js';

/**
 * The hover text at a spot in src, or null. The spot is given by some text
 * around it, with '|' just before the name: at(r, src, 'print(|q + r').
 */
function hoverAt(r, src, where) {
  return hoverEntry(r, src, where)?.text ?? null;
}

function spot(src, where) {
  const bar = where.indexOf('|');
  const needle = where.replace('|', '');
  const i = src.indexOf(needle);
  assert.ok(i >= 0 && src.indexOf(needle, i + 1) < 0, `'${needle}' must occur once`);
  return i + Math.max(bar, 0);
}

function hoverEntry(r, src, where) {
  const at = spot(src, where);
  return r.hovers.find((h) => h.start <= at && at < h.end) ?? null;
}

/** Where the name at `where` is declared, as the same kind of spot ('|' before it), or null. */
function defAt(r, src, where) {
  const d = hoverEntry(r, src, where)?.def;
  if (!d) return null;
  const line = src.split('\n')[d.line - 1];
  assert.equal(src.slice(d.start - d.col + 1).startsWith(line), true, 'line and col match start');
  return `${d.line}: ${line.slice(0, d.col - 1)}|${line.slice(d.col - 1)}`;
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

test('each name leads to where it is declared', () => {
  const r = compile(src, { hovers: true });
  const def = (where) => defAt(r, src, where);
  // variables and parameters
  assert.equal(def('print(|q + r'), '16:   let (|q, r) = divmod(17, 5);');
  assert.equal(def('(|a / b'), '13: fn divmod(|a: int, b: int) -> (int, int) { return (a / b, a % b); }');
  assert.equal(def('sqrt(|self.x'), '5:   fn len(|self) -> float { return sqrt(self.x * self.x + self.y * self.y); }');
  assert.equal(def('print(|c.0'), '21:   if let Some(|c) = o { print(c.0, v.len(), grid[0]); }');
  assert.equal(def('score += |a * b'), '23:   for (|a, b) in cells { score += a * b; }');
  assert.equal(def('|score += '), '9: var |score = 0;');
  assert.equal(def('|grid[0]'), '10: var |grid: [int; 16];');
  assert.equal(def('+= |SPEED'), '7: const |SPEED = 2.5;');
  // a declaration leads to itself
  assert.equal(def('let |o ='), '19:   let |o = first(cells);');
  // functions, methods, generics, types, fields and variants
  assert.equal(def('= |divmod(17'), '13: fn |divmod(a: int, b: int) -> (int, int) { return (a / b, a % b); }');
  assert.equal(def('v.|len()'), '5:   fn |len(self) -> float { return sqrt(self.x * self.x + self.y * self.y); }');
  assert.equal(def('|first(fl)'), '14: fn |first<T>(xs: [T]) -> Option<T> { return len(xs) > 0 ? Option.Some(xs[0]) : Option.None; }');
  assert.equal(def('v = |Vec2('), '3: struct |Vec2 { x: float, y: float }');
  assert.equal(def('v.|x +='), '3: struct Vec2 { |x: float, y: float }');
  assert.equal(def('if let |Some(c)'), '1: enum Option<T> { None, |Some(T) }');
  assert.equal(def('Dir.|Up {'), '2: enum Dir { |Up, Down }');
  assert.equal(def('-> |Option<T> {'), '1: enum |Option<T> { None, Some(T) }');
  // nowhere in your code to go: built-ins, the prelude, tuple elements, lanes
  assert.equal(def('|sqrt('), null);
  assert.equal(def('|rand()'), null);
  assert.equal(def('c.|0'), null);
  assert.equal(def('w.|y'), null);
});

test('declarations have tips too, and the prelude says where its names come from', () => {
  const code = `struct Ring<T> { items: [T], n: int }
enum Shape { Dot, Circle(r: float) }
var xs: [int; 2];
fn main() {
  let r = Ring(xs, 2);
  let s = Shape.Circle(1.0);
  rect(0, 0, WIDTH, 2, 0);
  print(r.n, s);
}`;
  const r = compile(code, { hovers: true });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  // a generic's fields and variants read as written, once for all its copies
  assert.equal(hoverAt(r, code, '{ |items'), 'field Ring<T>.items: [T]');
  assert.equal(hoverAt(r, code, '|Circle(r'), 'Shape.Circle(r: float)');
  assert.equal(hoverAt(r, code, 'Shape.|Circle(1'), 'Shape.Circle(r: float)');
  assert.equal(hoverAt(r, code, 'r.|n'), 'field Ring<int>.n: int');
  assert.equal(defAt(r, code, 'r.|n'), '1: struct Ring<T> { items: [T], |n: int }');
  assert.equal(hoverAt(r, code, '|rect('), 'fn rect(x: int, y: int, w: int, h: int, color: int)    (prelude)');
  assert.equal(hoverAt(r, code, '|WIDTH'), 'const WIDTH: int = 320    (prelude)');
  assert.equal(defAt(r, code, '|rect('), null);
});

test('built-ins that take any type, type parameters, and type names before a dot', () => {
  const code = `enum Shape { Dot, Circle(r: float) }
struct Box<T> { v: T }
impl<T> Box<T> {
  fn make(v: T) -> Box<T> { return Box(v); }
}
impl Shape {
  fn unit() -> Shape { return Shape.Circle(1.0); }
}
var xs: [int; 3];
fn main() {
  let b = Box.make(2.5);
  let s = Shape.unit();
  let d = Shape.Dot;
  print(len(xs), len("hi"), select(true, 1, 2), b.v, s, d);
}`;
  const r = compile(code, { hovers: true });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  const at = (where) => hoverAt(r, code, where);
  assert.equal(at('|print('), 'fn print(int, int, int, float, Shape, Shape)    (built in)');
  assert.equal(at('|len(xs)'), 'fn len([int; 3]) -> int    (built in)');
  assert.equal(at('|len("hi")'), 'fn len(str) -> int    (built in)');
  assert.equal(at('|select('), 'fn select(bool, int, int) -> int    (built in)');
  assert.equal(at('{ v: |T }'), 'type T = float');
  assert.equal(at('make(v: |T)'), 'type T = float');
  assert.equal(at('impl |Shape'), 'enum Shape { Dot, Circle(r: float) }');
  assert.equal(at('impl<T> |Box'), 'struct Box<T> { v: T }');
  assert.equal(defAt(r, code, 'impl<T> |Box'), '2: struct |Box<T> { v: T }');
  assert.equal(at('= |Box.make'), 'struct Box<float> { v: float }');
  assert.equal(at('= |Shape.unit'), 'enum Shape { Dot, Circle(r: float) }');
  assert.equal(at('return |Shape.Circle'), 'enum Shape { Dot, Circle(r: float) }');
  assert.equal(at('= |Shape.Dot'), 'enum Shape { Dot, Circle(r: float) }');
  assert.equal(at('Circle(|r: float'), 'field Shape.Circle.r: float');
});

test('the highlighter marks a name and its uses without losing its colors', () => {
  const code = 'let x = 1;\nprint(x);';
  const html = highlightKiln(code, [[4, 5, 'use def'], [17, 18, 'use'], [11, 16, 'link']]);
  assert.match(html, /<span class="use def">x<\/span>/);
  assert.match(html, /<span class="use">x<\/span>/);
  assert.match(html, /<span class="f link">print<\/span>/);
  assert.doesNotMatch(html, /err/);
  // errors still underline, and one past the end still shows
  assert.match(highlightKiln('fn', [[2, 3]]), /<span class="err"> <\/span>$/);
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
      if (h.def) {
        // the declaration is the same name, and has a tip of its own that leads to itself
        assert.equal(code.slice(h.def.start, h.def.end), text, `${f}:${h.line}: '${text}'`);
        const there = r.hovers.find((x) => x.start === h.def.start);
        assert.ok(there && there.def?.start === h.def.start, `${f}:${h.line}: '${text}' declared on line ${h.def.line}`);
      }
    }
    total += r.hovers.length;
  }
  assert.ok(total > 2000, `${total} hovers`);
});

test('in every example, every name has a tip, except where a type parameter is declared', () => {
  const dir = new URL('../examples/', import.meta.url);
  const words = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|`[^`]*`)|\b(\d[\w.]*)|([A-Za-z_]\w*)/g;
  const keywords = new Set('fn let var const if else while for in break continue return true false as export struct enum impl match self int float bool str f32x4 i32x4 boolx4 f64x2 boolx2 _'.split(' '));
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.kiln'))) {
    const code = readFileSync(new URL(f, dir), 'utf8');
    const r = compile(code, { hovers: true });
    const covered = new Uint8Array(code.length);
    for (const h of r.hovers) covered.fill(1, h.start, h.end);
    const params = new Set([...code.matchAll(/(?:(?:struct|enum|fn)\s+\w+|impl)<([^>]+)>/g)].flatMap((m) => m[1].split(',').map((x) => x.trim())));
    for (const m of code.matchAll(words)) {
      const name = m[4];
      if (!name || keywords.has(name) || covered[m.index]) continue;
      assert.ok(params.has(name), `${f}:${code.slice(0, m.index).split('\n').length}: '${name}' has no tip`);
    }
  }
});
