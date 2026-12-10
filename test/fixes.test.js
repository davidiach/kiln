import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compile, applyFix } from '../src/compiler.js';

/** The first error's fix: its title and the program after it, which must compile. */
function fixed(src) {
  const r = compile(src);
  assert.equal(r.ok, false, 'the program should have an error');
  const e = r.errors[0];
  assert.ok(e.fix, `no fix for: ${e.message}`);
  const out = applyFix(src, e.fix);
  const r2 = compile(out);
  assert.ok(r2.ok, `after '${e.fix.title}': ${r2.errors?.[0]?.message}\n${out}`);
  return { title: e.fix.title, out };
}

test('a misspelled name, type, field, method, function or variant: change it to the one meant', () => {
  assert.deepEqual(fixed('fn main() { let speed = 2; print(sped); }'), {
    title: "Change to 'speed'",
    out: 'fn main() { let speed = 2; print(speed); }',
  });
  assert.equal(fixed('fn hello() {}\nfn main() { helo(); }').out, 'fn hello() {}\nfn main() { hello(); }');
  assert.equal(fixed('fn f(x: flot) -> int { return 0; }\nfn main() { print(f(1.0)); }').out, 'fn f(x: float) -> int { return 0; }\nfn main() { print(f(1.0)); }');
  assert.match(fixed('struct P { x: int, y: int }\nfn main() { let p = P(1, 2); print(p.xx); }').out, /print\(p\.x\)/);
  assert.match(fixed('struct P { x: int }\nimpl P { fn twice(self) -> int { return self.x * 2; } }\nfn main() { let p = P(1); print(p.twise()); }').out, /p\.twice\(\)/);
  // in a pattern, only the variant's name changes
  assert.match(fixed('enum Dir { Up, Left }\nfn main() { match Dir.Up { Dir.Up => print(1), Dir.Lef => print(2) } }').out, /Dir\.Left => print\(2\)/);
  // a variant without its enum's name
  assert.deepEqual(fixed('enum Dir { Up, Left }\nfn main() { let d = Left; print(d == Dir.Up); }').title, "Change to 'Dir.Left'");
  assert.match(fixed('enum Opt { None, Some(int) }\nfn main() { let o = Some(3); print(o == Opt.None); }').out, /let o = Opt\.Some\(3\)/);
  // a generic type's name, in front of its arguments
  assert.match(fixed('struct Box<T> { v: T }\nfn main() { let b: Bx<int> = Box(1); print(b.v); }').out, /let b: Box<int>/);
});

test("assigning to something declared with let: declare it with var", () => {
  assert.deepEqual(fixed('fn main() {\n  let n = 1;\n  n = 2;\n  print(n);\n}'), {
    title: "Declare 'n' with 'var'",
    out: 'fn main() {\n  var n = 1;\n  n = 2;\n  print(n);\n}',
  });
  assert.match(fixed('fn main() {\n  let (a, b) = (1, 2);\n  a += b;\n  print(a);\n}').out, /var \(a, b\)/);
  assert.match(fixed('let score = 0;\nfn main() { score = 3; print(score); }').out, /^var score = 0;/);
  assert.match(fixed('let grid: [int; 3] = [1, 2, 3];\nfn main() { grid[0] = 3; print(grid[0]); }').out, /^var grid/);
  // a method changing self
  assert.deepEqual(fixed('struct P { x: int }\nimpl P { fn bump(self) { self.x += 1; } }\nfn main() { var p = P(1); p.bump(); print(p.x); }').title, "Declare the method with 'var self'");
  // a loop variable can't be made var: no fix
  const r = compile('fn main() { for i in 0..3 { i = 2; } }');
  assert.equal(r.errors[0].fix, undefined);
});

test('ints and floats: convert, compare with zero', () => {
  assert.match(fixed('fn f(x: float) -> float { return x; }\nfn main() { let n = 3; print(f(n)); }').out, /f\(n as float\)/);
  // an operator's result is converted as a whole
  assert.match(fixed('fn main() { let a = 3; let b = 4; let x: float = a + b; print(x); }').out, /= \(a \+ b\) as float;/);
  assert.match(fixed('fn main() { let x = 2.5; let n: int = x * 2.0; print(n); }').out, /= \(x \* 2\.0\) as int;/);
  // mixing them: the int becomes a float
  assert.match(fixed('fn main() { let n = 3; print(n * 1.5); }').out, /print\(n as float \* 1\.5\)/);
  assert.match(fixed('fn main() { let n = 3; if n { print(1); } }').out, /if n != 0 \{/);
  assert.match(fixed('fn main() { let n = 3; while n & 1 { print(1); } }').out, /while \(n & 1\) != 0 \{/);
});

test('syntax: a missing semicolon, an arm written with = or ->', () => {
  assert.deepEqual(fixed('fn main() {\n  let a = 1\n  print(a);\n}'), { title: "Add ';'", out: 'fn main() {\n  let a = 1;\n  print(a);\n}' });
  assert.equal(fixed('fn main() { match 3 { 1 -> print(1), _ => print(2) } }').out, 'fn main() { match 3 { 1 => print(1), _ => print(2) } }');
  assert.equal(fixed('fn main() { match 3 { 1 = print(1), _ => print(2) } }').title, "Change to '=>'");
});

test('a match statement that misses cases gets an empty arm for each', () => {
  const src = 'enum Dir { Up, Down, Left, Right }\nfn main() {\n  let d = Dir.Up;\n  match d {\n    Dir.Up => print(1)\n  }\n}';
  // one per line like the others, written like them, with a comma after an arm that needs one
  assert.deepEqual(fixed(src), {
    title: 'Add the 3 missing arms',
    out: 'enum Dir { Up, Down, Left, Right }\nfn main() {\n  let d = Dir.Up;\n  match d {\n    Dir.Up => print(1),\n    Dir.Down => {}\n    Dir.Left => {}\n    Dir.Right => {}\n  }\n}',
  });
  assert.match(fixed('enum Dir { Up, Down }\nfn main() {\n  match Dir.Up {\n    Up => { print(1); }\n  }\n}').out, /\n {4}Down => \{\}\n {2}\}/);
  // on one line, with the variant's fields left out
  assert.deepEqual(fixed('enum Shape { Dot, Circle(r: float) }\nfn main() { let s = Shape.Dot; match s { Shape.Dot => { print(1); } } }'), {
    title: 'Add Shape.Circle(..) => {}',
    out: 'enum Shape { Dot, Circle(r: float) }\nfn main() { let s = Shape.Dot; match s { Shape.Dot => { print(1); } Shape.Circle(..) => {} } }',
  });
  assert.match(fixed('fn main() { let b = true; match b { true => print(1), } }').out, /true => print\(1\), false => \{\} \}/);
  assert.match(fixed('fn main() {\n  match 3 {\n    0 => { print(0); }\n  }\n}').out, /\n {4}_ => \{\}\n/);
  // a match that gives a value would need one in each arm: no fix
  const r = compile('enum Dir { Up, Down }\nfn f(d: Dir) -> int { return match d { Dir.Up => 1 }; }\nfn main() { print(f(Dir.Up)); }');
  assert.equal(r.errors[0].fix, undefined);
});

test('fixes in generic code are made once, in the code you wrote', () => {
  const src = 'fn f<T>(x: T) -> T {\n  let y = x;\n  y = x;\n  return y;\n}\nfn main() { print(f(1), f(2.0)); }';
  const r = compile(src);
  assert.equal(r.errors.length, 1);
  assert.match(fixed(src).out, /var y = x;/);
});

test('no error in the examples, so nothing to fix', () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.kiln'))) {
    assert.ok(compile(readFileSync(new URL(f, dir), 'utf8')).ok, f);
  }
});

test('kiln check --fix makes the fixes one at a time and writes the file', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kiln-fix-'));
  const cli = new URL('../bin/kiln.js', import.meta.url).pathname;
  try {
    const file = join(tmp, 'bad.kiln');
    writeFileSync(file, 'fn main() {\n  let n = 1\n  n = 2;\n  print(nn);\n}\n');
    const res = spawnSync(process.execPath, [cli, 'check', file, '--fix'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(file, 'utf8'), 'fn main() {\n  var n = 1;\n  n = 2;\n  print(n);\n}\n');
    assert.match(res.stdout, /fixed .*bad\.kiln:2:12: Add ';'/);
    assert.match(res.stdout, /Declare 'n' with 'var'/);
    assert.match(res.stdout, /Change to 'n'/);
    assert.match(res.stdout, /^ok: /m);
    // what can't be fixed is left, and reported as usual
    writeFileSync(file, 'fn main() { print(zzzzzz); }\n');
    const res2 = spawnSync(process.execPath, [cli, 'check', file, '--fix'], { encoding: 'utf8' });
    assert.equal(res2.status, 1);
    assert.equal(readFileSync(file, 'utf8'), 'fn main() { print(zzzzzz); }\n');
    assert.match(res2.stderr, /unknown name 'zzzzzz'/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
