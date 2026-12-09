import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { rename } from '../src/rename.js';
import { run } from './helpers.js';

/** Rename the name at `where` ('|' just before it) to `to`. */
function ren(src, where, to) {
  const needle = where.replace('|', '');
  const i = src.indexOf(needle);
  assert.ok(i >= 0 && src.indexOf(needle, i + 1) < 0, `'${needle}' must occur once`);
  return rename(src, i + where.indexOf('|'), to);
}

const src = `enum Shape { Dot, Circle(r: float) }
struct Vec2 { x: float, y: float }
impl Vec2 {
  fn len(self) -> float { return sqrt(self.x * self.x + self.y * self.y); }
}
struct Box<T> { v: T }
fn first<T>(b: Box<T>) -> T { return b.v; }
var score = 0;
fn add(s: int) { score += s; }
fn main() {
  let v = Vec2(3.0, 4.0);
  let sh = Shape.Circle(v.len());
  match sh {
    Circle(r) => print(r),
    Dot => print(0),
  }
  add(first(Box(2)));
  print(v.x, score);
}`;

test('a rename changes the declaration and every use, and nothing else', async () => {
  const cases = [
    ['let |v =', 'p', 3],
    ['struct |Vec2', 'Vec', 3], // the struct, its impl, the constructor (len's self has no name to change)
    ['v.|len()', 'length', 2],
    ['|x: float, y', 'px', 4], // the field: in the struct and the three reads, not the vector lanes or other x
    ['|Circle(r: float)', 'Ring', 3], // a variant: declared, made, matched
    ['|Shape.Circle', 'Form', 2],
    ['fn |first', 'unbox', 2],
    ['struct |Box', 'Crate', 3],
    ['|score += s', 'points', 3],
    ['(|s: int)', 'amount', 2],
  ];
  for (const [where, to, count] of cases) {
    const r = ren(src, where, to);
    assert.ok(!r.error, `${where}: ${r.error}`);
    assert.equal(r.count, count, where);
    assert.ok(compile(r.source).ok, where);
    for (const s of r.spans) assert.equal(r.source.slice(s.start, s.end), to);
    // and back again gives exactly what we started with
    const back = rename(r.source, r.spans[0].start, src.slice(src.indexOf(where.replace('|', '')) + where.indexOf('|')).match(/^\w+/)[0]);
    assert.equal(back.source, src, where);
  }
  // the program does the same thing
  assert.deepEqual(await run(ren(src, '|x: float, y', 'px').source), await run(src));
});

test("a rename that would change what a name means isn't made", () => {
  // a use would be captured by a parameter of the same name, and the program would still compile
  const code = `var score = 0;
fn show(s: int) { print(s, score); }
fn main() { show(2); }`;
  assert.match(ren(code, 'var |score', 's').error, /would change what 'score' on line 2 refers to/);
  // or it wouldn't
  assert.match(ren(src, '|score += s', 's').error, /would break the program: can't assign twice to immutable variable 's' \(line 9\)/);
  // two things with one name
  assert.match(ren(src, 'fn |add', 'main').error, /'main' is a name the playground calls/);
  assert.match(ren(src, 'fn |add', 'first').error, /would break the program/);
  assert.match(ren(src, 'let |v =', 'sh').error, /would (break the program|change what)/);
});

test('what can and can not be renamed', () => {
  assert.match(ren(src, '|sqrt(', 'root').error, /'sqrt' is built in/);
  assert.match(ren(src, '|print(r)', 'say').error, /'print' is built in/);
  assert.match(ren(`fn main() { rect(0, 0, 1, 1, 0); }`, '|rect', 'box').error, /comes from the prelude/);
  assert.match(ren(src, 'fn |main', 'start').error, /the playground calls 'main' by name/);
  assert.match(ren(src, 'len(|self)', 'me').error, /'self' can't be renamed/);
  assert.match(ren(src, 'let |v =', 'let').error, /part of the language/);
  assert.match(ren(src, 'let |v =', 'int').error, /part of the language/);
  assert.match(ren(src, 'let |v =', '2x').error, /isn't a name/);
  assert.match(ren(src, 'let |v =', 'a-b').error, /isn't a name/);
  assert.match(ren(src, '|{ v: T }', 'w').error, /put the caret on a name/);
  assert.equal(ren(src, 'let |v =', 'v').count, 0);
  assert.match(ren(`export fn tick() {}\nfn main() { tick(); }`, 'fn |tick', 'step').error, /exported/);
  assert.match(ren(`fn main() { let x = ; }`, 'let |x', 'y').error, /has errors/);
});

test("a name that's also somewhere the compiler didn't check isn't renamed", () => {
  // a generic nobody calls isn't checked, so its body has no tips: 'count' there might be this one
  const code = `var count = 0;
fn bump<T>(x: T) { count += 1; }
fn main() { count = 2; print(count); }`;
  assert.match(ren(code, 'var |count', 'n').error, /also on line 2, where the compiler didn't check it/);
});

test('every name in snake can be renamed and renamed back', () => {
  const code = readFileSync(new URL('../examples/snake.kiln', import.meta.url), 'utf8');
  const r = compile(code, { hovers: true });
  const seen = new Set();
  let n = 0;
  for (const h of r.hovers) {
    if (!h.def || seen.has(h.def.start)) continue;
    seen.add(h.def.start);
    const name = code.slice(h.start, h.end);
    if (['main', 'frame', 'self'].includes(name)) continue;
    const a = rename(code, h.start, 'zz');
    assert.ok(!a.error, `line ${h.line} '${name}': ${a.error}`);
    assert.equal(rename(a.source, a.spans[0].start, name).source, code, `line ${h.line} '${name}'`);
    n++;
  }
  assert.ok(n > 60, `${n} names`);
});
