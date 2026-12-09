import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, errors } from './helpers.js';
import { compile, applyFix } from '../src/compiler.js';
import { rename } from '../src/rename.js';
import { completions } from '../web/complete.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

test('break and continue can name the loop they leave or go on with', async () => {
  const src = `
var grid: [int; 12] = [0, 0, 0, 0, 0, 7, 0, 0, 0, 3, 0, 0];
var xs: [int; 5] = [1, 2, 3, 4, 5];
fn main() {
  // the first cell that isn't empty: stop both loops at once
  var fx = -1;
  var fy = -1;
  outer: for y in 0..3 {
    for x in 0..4 {
      if grid[y * 4 + x] != 0 { fx = x; fy = y; break outer; }
    }
  }
  print(fx, fy);
  // continue the outer loop from inside the inner one
  var n = 0;
  rows: for y in 0..4 { for x in 0..4 { if x > y { continue rows; } n += 1; } }
  print(n);
  // while loops, for-each loops, and a break as a match arm
  var i = 0;
  var hits = 0;
  outer2: while i < 10 { i += 1; var j = 0; while true { j += 1; if j == 3 { continue outer2; } if i == 5 { break outer2; } hits += 1; } }
  print(i, hits);
  var s = 0;
  all: for a in xs { for b in xs { if a * b > 8 { continue all; } s += a * b; } }
  print(s);
  var k = 0;
  arms: for m in 0..5 { match m { 3 => break arms, _ => { k += m; } } }
  print(k);
  // a plain break still leaves only the innermost loop
  var t = 0;
  named: for a in 0..3 { for b in 0..3 { if b == 1 { break; } t += 1; } }
  print(t);
}`;
  assert.deepEqual(await run(src), ['1 1', '10', '5 8', '61', '3', '3']);
});

test('a labeled break or continue is a br to that loop', () => {
  const r = compile('export fn f() -> int { var n = 0; outer: for y in 0..4 { for x in 0..4 { if x == y { continue outer; } if x + y > 4 { break outer; } n += 1; } } return n; }');
  assert.ok(r.ok);
  assert.match(r.wat, /br \d+\s+;; continue outer/);
  assert.match(r.wat, /br \d+\s+;; break outer/);
});

test('the return check follows labeled breaks out of nested loops', () => {
  // breaking out of the outer 'while true' from inside another loop: the function can fall off its end
  has(errors('fn f() -> int { outer: while true { while true { break outer; } } } fn main() { print(f()); }'), /must return an int on every path/);
  assert.ok(compile('fn f() -> int { outer: while true { while true { break outer; } } return 7; } fn main() { print(f()); }').ok);
  // a labeled break of an inner loop doesn't leave the outer 'while true'
  assert.ok(compile('fn f() -> int { var i = 0; while true { inner: while true { i += 1; break inner; } if i > 3 { return i; } } } fn main() { print(f()); }').ok);
  // nor does continuing the outer loop
  assert.ok(compile('fn f() -> int { var i = 0; outer: while true { i += 1; for j in 0..2 { if i < 5 { continue outer; } } return i; } } fn main() { print(f()); }').ok);
});

test('label mistakes', () => {
  has(errors('fn main() { for i in 0..3 { break outr; } }'), /no loop around this 'break' is called 'outr'/);
  has(errors('fn main() { a: for i in 0..3 { a: for j in 0..3 { break a; } } }'), /this loop is inside another loop called 'a'/);
  has(errors('fn main() { a: if true { } }'), /only loops can have a label, like a: for i in 0\.\.n/);
  has(errors('fn main() { outer: for i in 0..3 { } break outer; }'), /'break' can only be used inside a loop/);
  has(errors('fn main() { outer: for i in 0..3 { } for j in 0..3 { continue outer; } }'), /no loop around this 'continue' is called 'outer'/);
  // a misspelled label gets the fix
  const src = 'fn main() { outer: for i in 0..3 { for j in 0..3 { break outr; } } }';
  const e = compile(src).errors[0];
  assert.equal(e.hint, "did you mean 'outer'?");
  assert.ok(compile(applyFix(src, e.fix)).ok);
});

test('labels have tips, lead to their loop, rename everywhere, and are offered after break', () => {
  const src = 'fn main() {\n  outer: for y in 0..3 {\n    for x in 0..3 { if x == y { continue outer; } if x > 1 { break outer; } }\n  }\n}';
  const r = compile(src, { hovers: true });
  const tips = r.hovers.filter((h) => src.slice(h.start, h.end) === 'outer');
  assert.equal(tips.length, 3);
  assert.ok(tips.every((h) => h.text === 'label outer: a for loop' && h.def.start === src.indexOf('outer')));
  const renamed = rename(src, src.lastIndexOf('outer'), 'rows');
  assert.equal(renamed.count, 3);
  assert.equal(renamed.source, src.replaceAll('outer', 'rows'));
  // completion after break: the labels above, nearest first
  const two = 'fn main() {\n  a: for y in 0..3 {\n    b: while true {\n      break \n    }\n  }\n}';
  const c = compile(two.replace('break \n', 'break b;\n'), { hovers: true });
  const at = two.indexOf('break ') + 6;
  const list = completions(two, at, { source: two, names: c.names, hovers: c.hovers }, { manual: true });
  assert.deepEqual(list.items.map((x) => x.label), ['b', 'a']);
});
