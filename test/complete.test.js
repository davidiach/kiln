import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { completions, signatureAt } from '../web/complete.js';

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
  assert.deepEqual(offered('let v = Vec2(3.0, 4.0);\n', 'sp'), ['speed', 'sprite', 'Sprite', 'KEY_SPACE']);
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
  assert.deepEqual(offered(at, 'print("a", sp'), ['speed', 'sprite', 'Sprite', 'KEY_SPACE']);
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
  assert.deepEqual(completions(tail, end + 2, info).items.map((x) => x.label), ['speed', 'sprite', 'Sprite', 'KEY_SPACE']);
  const outside = `${src}\nfn more() { sp }`;
  assert.deepEqual(completions(outside, outside.length - 2, info).items.map((x) => x.label), ['sprite', 'Sprite', 'KEY_SPACE']);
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

/** The signature shown after typing `typed` right after `after`, with the active parameter in [brackets]. */
function signature(after, typed, source = src) {
  const r = compile(source, { hovers: true });
  const i = source.indexOf(after);
  assert.ok(i >= 0 && source.indexOf(after, i + 1) < 0, `'${after}' must occur once`);
  const at = i + after.length;
  const now = source.slice(0, at) + typed + source.slice(at);
  const s = signatureAt(now, at + typed.length, { source, names: r.names, hovers: r.hovers });
  if (!s) return null;
  const [a, b] = s.params[s.active] ?? [s.label.length, s.label.length];
  return `${s.label.slice(0, a)}[${s.label.slice(a, b)}]${s.label.slice(b)}`;
}

test('in a call, the signature of what is called, with the argument being typed marked', () => {
  const at = 'let speed = 2.0;\n';
  // functions in the program, the prelude and built-ins
  assert.equal(signature(at, '  make('), 'make([x: float]) -> Vec2');
  assert.equal(signature(at, '  rect(1, '), 'rect(x: int, [y: int], w: int, h: int, color: int)');
  assert.equal(signature(at, '  rect(1, make(2.0).len(), 3'), 'rect(x: int, y: int, [w: int], h: int, color: int)');
  assert.equal(signature(at, '  min(1.0, '), 'min(float, [float]) -> float');
  assert.equal(signature(at, '  print(1, '), 'print([values...])');
  // the innermost call that's still open
  assert.equal(signature(at, '  rect(make('), 'make([x: float]) -> Vec2');
  assert.equal(signature(at, '  rect(make(1.0), '), 'rect(x: int, [y: int], w: int, h: int, color: int)');
  // constructors take the fields; variants their values; methods skip self when called on a value
  assert.equal(signature(at, '  Vec2(1.0, '), 'Vec2(x: float, [y: float])');
  assert.equal(signature(at, '  Shape.Circle('), 'Shape.Circle([r: float])');
  assert.equal(signature(at, '  Vec2.zero('), 'Vec2.zero() -> Vec2[]');
  assert.equal(signature(at, '  make(1.0).len('), 'Vec2.len(self) -> float[]');
  // too many arguments: nothing marked
  assert.equal(signature(at, '  make(1.0, '), 'make(x: float) -> Vec2[]');
  // commas in strings and nested lists don't count
  assert.equal(signature(at, '  text(1, "a, b", '), 'text(x: int, y: int, [s: str], color: int)');
});

test('no signature outside a call, in a declaration or in a comment', () => {
  const at = 'let speed = 2.0;\n';
  assert.equal(signature(at, '  make(1.0)'), null);
  assert.equal(signature(at, '  if ('), null);
  assert.equal(signature(at, '  let a = [1, '), null);
  assert.equal(signature(at, '  // make('), null);
  assert.equal(signature(at, '  text("make('), null);
  assert.equal(signature(at, '  nothing('), null);
  assert.equal(signature('fn main() {', '}\nfn other(a: int, '), null);
  // a block in between ends the search
  assert.equal(signature(at, '  make({ '), null);
});

test('signatures in generic code', () => {
  const code = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  // an instance where the program uses it, the template where it doesn't yet
  assert.equal(signature('let Some(i) = find(body, ', '', code), 'find<Cell>(r: Ring<Cell>, [x: Cell]) -> Option<int>');
  assert.equal(signature('let head = body.at(0);\n', '  find(body, ', code), 'find<T>(r: Ring<T>, [x: T]) -> Option<int>');
  assert.equal(signature('let head = body.at(0);\n', '  body.push_back(', code), 'Ring<Cell>.push_back(var self, [x: Cell])');
  assert.equal(signature('let head = body.at(0);\n', '  Option.Some(', code), 'Option<T>.Some([T])');
});
