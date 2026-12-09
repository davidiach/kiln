import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { completions } from '../web/complete.js';

const src = `struct Vec2 { x: float, y: float }
impl Vec2 {
  fn len(self) -> float { return sqrt(self.x * self.x + self.y * self.y); }
  fn zero() -> Vec2 { return Vec2(0.0, 0.0); }
}
enum Shape { Dot, Circle(r: float) }
var points: [Vec2; 4];
var total = 0;
fn make(x: float) -> Vec2 { return Vec2(x, x); }
fn main() {
  let speed = 2.0;
  let v = Vec2(3.0, 4.0);
  for i in 0..4 {
    let v = i;
    print(v);
  }
  let w = f32x4(1.0);
  print(speed, v.len(), w.x);
}`;

/** Labels offered after typing `typed` right after `after` (or with Ctrl+Space when `manual`). */
function offered(after, typed, { manual = false, info = null } = {}) {
  const r = compile(src, { hovers: true });
  const i = src.indexOf(after);
  assert.ok(i >= 0 && src.indexOf(after, i + 1) < 0, `'${after}' must occur once`);
  const at = i + after.length;
  const now = src.slice(0, at) + typed + src.slice(at);
  const c = completions(now, at + typed.length, info ?? { source: src, names: r.names, hovers: r.hovers }, { manual });
  return c ? c.items.map((x) => x.label) : [];
}

test('names in scope come first, then the rest of the program, the prelude and built-ins', () => {
  // in main, after `let v = ...;`: the locals so far, nearest first
  const all = offered('let v = Vec2(3.0, 4.0);\n', '', { manual: true });
  assert.deepEqual(all.slice(0, 2), ['v', 'speed']);
  assert.ok(all.indexOf('make') < all.indexOf('rect') && all.indexOf('rect') < all.indexOf('sqrt') && all.indexOf('sqrt') < all.indexOf('while'));
  // what's typed narrows it, by prefix, then by a part after _
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'sp'), ['speed', 'KEY_SPACE']);
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'to').slice(0, 2), ['total', 'to_bits']);
  assert.ok(offered('let v = Vec2(3.0, 4.0);\n', 'down').includes('key_down'));
  // nothing to offer when the name is all there, even if longer ones start with it
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'speed'), []);
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'tot'), ['total']);
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'total'), []);
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'v'), []);
});

test('a local is offered only where it can be used', () => {
  // not before its declaration
  assert.ok(!offered('let speed = 2.0;\n', 've').includes('v'));
  // a loop variable inside the loop only
  assert.ok(offered('    let v = i;\n', '').length === 0); // nothing typed, not manual
  assert.ok(offered('    let v = i;\n', '', { manual: true }).includes('i'));
  assert.ok(!offered('let w = f32x4(1.0);\n', '', { manual: true }).includes('i'));
  // the inner v hides the outer one, and goes away after its block
  const r = compile(src, { hovers: true });
  const inner = src.indexOf('print(v);');
  const c = completions(src, inner + 'print('.length, { source: src, names: r.names, hovers: r.hovers }, { manual: true });
  assert.equal(c.items.filter((x) => x.label === 'v').length, 1);
  assert.equal(c.items.find((x) => x.label === 'v').detail, 'let v: int');
  const after = completions(src, src.indexOf('print(speed') + 'print('.length, { source: src, names: r.names, hovers: r.hovers }, { manual: true });
  assert.equal(after.items.find((x) => x.label === 'v').detail, 'let v: Vec2');
});

test("after a dot: a value's fields and methods, a type's variants and static methods", () => {
  const at = 'let w = f32x4(1.0);\n';
  assert.deepEqual(offered(at, 'v.'), ['x', 'y', 'len']);
  assert.deepEqual(offered(at, 'v.l'), ['len']);
  assert.deepEqual(offered(at, 'w.'), ['x', 'y', 'z', 'w']);
  assert.deepEqual(offered(at, 'Vec2.'), ['zero']);
  assert.deepEqual(offered(at, 'Shape.'), ['Dot', 'Circle']);
  // through calls, elements and fields
  assert.deepEqual(offered(at, 'make(1.0).'), ['x', 'y', 'len']);
  assert.deepEqual(offered(at, 'Vec2.zero().'), ['x', 'y', 'len']);
  assert.deepEqual(offered(at, 'points[2].'), ['x', 'y', 'len']);
  assert.deepEqual(offered(at, 'v.len().'), []);
});

test('nothing is offered in comments, strings, numbers, or where a new name goes', () => {
  const at = 'let w = f32x4(1.0);\n';
  assert.deepEqual(offered(at, '// sp'), []);
  assert.deepEqual(offered(at, 'print("sp'), []);
  assert.deepEqual(offered(at, 'let x = 1.'), []);
  assert.deepEqual(offered(at, 'let sp'), []);
  assert.deepEqual(offered(at, 'fn ma'), []);
  // after a string, names again
  assert.deepEqual(offered(at, 'print("a", sp'), ['speed', 'KEY_SPACE']);
});

test('positions are mapped through what was typed since the last compile', () => {
  // the last compile that checked the program was before this typing, which doesn't parse yet
  const r = compile(src, { hovers: true });
  const info = { source: src, names: r.names, hovers: r.hovers };
  const after = 'let w = f32x4(1.0);\n';
  const at = src.indexOf(after) + after.length;
  const typed = '  let tmp = 5;\n  v.';
  const now = src.slice(0, at) + typed + src.slice(at);
  assert.equal(compile(now).ok, false);
  assert.deepEqual(completions(now, at + typed.length, info).items.map((x) => x.label), ['x', 'y', 'len']);
  // below the typing, names still find their tips, moved down with the text
  const later = now.indexOf('print(speed, v.') + 'print(speed, v.'.length;
  assert.deepEqual(completions(now, later, info).items.map((x) => x.label), ['x', 'y', 'len']);
  // a local can be used up to the brace that ends its block
  const end = src.lastIndexOf('}');
  const tail = `${src.slice(0, end)}sp${src.slice(end)}`;
  assert.deepEqual(completions(tail, end + 2, info).items.map((x) => x.label), ['speed', 'KEY_SPACE']);
  const outside = `${src}\nfn more() { sp }`;
  assert.deepEqual(completions(outside, outside.length - 2, info).items.map((x) => x.label), ['KEY_SPACE']);
});

test('in snake: the generic types and their copies', () => {
  const code = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const r = compile(code, { hovers: true });
  const info = { source: code, names: r.names, hovers: r.hovers };
  const after = 'let head = body.at(0);\n';
  const at = code.indexOf(after) + after.length;
  const ask = (typed) => completions(code.slice(0, at) + typed + code.slice(at), at + typed.length, info)?.items.map((x) => x.label) ?? [];
  assert.deepEqual(ask('head.'), ['x', 'y']);
  assert.deepEqual(ask('body.at(0).'), ['x', 'y']);
  assert.deepEqual(ask('Option.'), ['None', 'Some']);
  assert.deepEqual(ask('Ring.'), ['over']);
  assert.ok(ask('body.').includes('pop_front') && !ask('body.').includes('over'));
  assert.deepEqual(ask('he'), ['head', 'heading', 'HEIGHT']);
});
