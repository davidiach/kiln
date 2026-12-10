// Function values: a top-level function named without calling it is a value
// of its function type, fn(params) -> ret, that can be stored, passed,
// returned, compared and called. No closures: only top-level functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { out, run, errorsIn, errors } from './helpers.js';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState, inspectState, pokeState } from '../src/runtime.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

const OPS = `
fn double(x: int) -> int { return x * 2; }
fn inc(x: int) -> int { return x + 1; }
fn neg(x: int) -> int { return -x; }`;

/** The body of one function in a module's WAT listing. */
function funcWat(wat, name) {
  const start = wat.indexOf(`(func $${name} `);
  assert.ok(start >= 0, `no function ${name}`);
  return wat.slice(start, wat.indexOf('\n  )', start));
}

test('functions pass, return, and call through variables', async () => {
  const src = `${OPS}
fn apply(f: fn(int) -> int, x: int) -> int { return f(x); }
fn twice(f: fn(int) -> int, x: int) -> int { return f(f(x)); }
fn pick(i: int) -> fn(int) -> int {
  if i == 0 { return double; }
  return inc;
}
fn main() {
  print(apply(double, 21), twice(inc, 5), pick(0)(7), pick(1)(7));
  var f = double;
  print(f(4));
  f = neg;
  print(f(4));
}`;
  assert.deepEqual(await run(src), ['42 7 14 8', '8', '-4']);
});

test('arrays, slices, struct fields and enum variants hold functions', async () => {
  const src = `${OPS}
struct Button { label: str, on: fn(int) -> int }
enum Step { Map(fn(int) -> int), Stop }
var ops: [fn(int) -> int; 3] = [double, inc, neg];
var steps = [Step.Map(double), Step.Map(inc), Step.Stop];
fn run_all(fs: [fn(int) -> int], x: int) -> int {
  var v = x;
  for f in fs { v = f(v); }
  return v;
}
fn main() {
  for i in 0..3 { print(ops[i](10)); }
  print(run_all(ops, 5), run_all(ops[1..], 5));
  let b = Button("go", inc);
  print(b.label, b.on(1));
  var v = 3;
  for s in 0..3 {
    match steps[s] {
      Step.Map(f) => { v = f(v); }
      Step.Stop => {}
    }
  }
  print(v);
  ops[0] = neg;
  print(ops[0](10));
}`;
  assert.deepEqual(await run(src), ['20', '11', '-10', '-11 -6', 'go 2', '7', '-10']);
});

test('function values compare with == and !=; a function type names its signature', async () => {
  assert.equal(await out('let f = double;\nlet g = inc;\nprint(f == double, f == g, f != g, f == f);', OPS), 'true false true true');
  // types are equal when their signatures are
  assert.equal(await out('let f: fn(int) -> int = double;\nvar g: fn(int) -> int = inc;\ng = f;\nprint(g(1));', OPS), '2');
  // void functions, functions of structs, functions returning functions
  const src = `${OPS}
struct V { x: float, y: float }
fn len2(v: V) -> float { return v.x * v.x + v.y * v.y; }
fn hello() { print("hello"); }
fn choose(n: int) -> fn(int) -> int { return n > 0 ? inc : neg; }
fn main() {
  let h: fn() = hello;
  h();
  let l: fn(V) -> float = len2;
  print(l(V(3.0, 4.0)));
  let c: fn(int) -> fn(int) -> int = choose;
  print(c(1)(10), c(-1)(10));
}`;
  assert.deepEqual(await run(src), ['hello', '25.0', '11 -10']);
});

test('a struct can hold a function that takes the struct itself', async () => {
  const src = `
struct Shape { size: float, area: fn(Shape) -> float }
fn square(s: Shape) -> float { return s.size * s.size; }
fn disc(s: Shape) -> float { return 3.0 * s.size * s.size; }
var shapes = [Shape(2.0, square), Shape(1.0, disc)];
fn main() {
  for s in shapes { print(s.area(s)); }
}`;
  assert.deepEqual(await run(src), ['4.0', '3.0']);
});

test('constants and globals start out holding functions', async () => {
  const src = `${OPS}
const D = double;
var current = inc;
var table: [fn(int) -> int; 4] = [D, inc, neg, D];
struct Rule { name: str, f: fn(int) -> int }
const R = Rule("neg", neg);
fn main() {
  print(D(5), current(5), table[3](5), R.f(5));
  current = D;
  print(current(5));
}`;
  assert.deepEqual(await run(src), ['10 6 10 -5', '10']);
});

test('a call through a constant is a plain call, and can be inlined', () => {
  const r = compile(`${OPS}\nconst D = double;\nstruct Rule { f: fn(int) -> int }\nconst R = Rule(neg);\nfn main() {\n  print(D(5), R.f(5));\n}`);
  assert.ok(r.ok);
  const main = funcWat(r.wat, 'main');
  assert.doesNotMatch(main, /call_indirect/);
  assert.match(main, /inlined double/);
  assert.match(main, /inlined neg/);
});

test('only functions used as values go in the table, after an empty slot 0', () => {
  const src = `${OPS}
fn unused() -> fn(int) -> int { return neg; }
fn apply(f: fn(int) -> int, x: int) -> int { return f(x); }
fn main() {
  print(apply(double, 1), apply(inc, 2), double(3));
}`;
  const r = compile(src);
  assert.ok(r.ok);
  assert.match(r.wat, /\(table 3 funcref\)/);
  assert.match(r.wat, /\(elem \(i32\.const 1\) \$double \$inc\)/);
  assert.doesNotMatch(r.wat, /\$neg/); // only named in a function nothing calls
  assert.match(r.wat, /call_indirect \(type \d+\)  ;; f/);
  assert.match(r.wat, /i32\.const 1  ;; double/);
  assert.ok(r.sections.some((s) => s.name === 'table') && r.sections.some((s) => s.name === 'element'));
  // calls through variables that no function is ever put in: still a table, with only slot 0
  const empty = compile('var f: fn();\nfn main() { f(); }');
  assert.ok(empty.ok && WebAssembly.validate(empty.binary));
  assert.match(empty.wat, /\(table 1 funcref\)/);
  assert.doesNotMatch(empty.wat, /elem/);
  // without function values: no table at all
  const plain = compile('fn main() { print(1); }');
  assert.ok(!plain.sections.some((s) => s.name === 'table'));
  assert.doesNotMatch(plain.wat, /table/);
});

test('a function inlined everywhere it is called still exists to be called as a value', async () => {
  const src = `${OPS}
var f = double;
fn main() {
  print(double(2), double(3));
  print(f(4));
}`;
  const r = compile(src);
  assert.ok(r.ok);
  assert.match(r.wat, /\(func \$double /);
  assert.deepEqual(await run(src), ['4 6', '8']);
});

test('calling a function variable that was never set traps with its name and line', async () => {
  await assert.rejects(run(`${OPS}\nvar f: fn(int) -> int;\nfn main() {\n  print(f(1));\n}`), /called 'f', which holds no function \(line 7\)/);
  await assert.rejects(
    run(`${OPS}\nvar fs: [fn(int) -> int; 4];\nstruct B { on: fn() }\nvar b: B;\nfn main() {\n  fs[0] = inc;\n  print(fs[0](1));\n  b.on();\n}`),
    /called 'b\.on', which holds no function \(line 11\)/,
  );
  await assert.rejects(run(`${OPS}\nvar fs: [fn(int) -> int; 4];\nfn main() {\n  print(fs[2](1));\n}`), /called 'fs\[\.\.\.\]', which holds no function \(line 7\)/);
});

test('arguments are checked against the function type', () => {
  has(errorsIn('let f = double;\nf(1.5);', OPS), /argument 1 of 'f': expected int, found float/);
  has(errorsIn('let f = double;\nf(1, 2);', OPS), /'f' takes 1 argument but 2 were given \[hint: signature: fn\(int\) -> int\]/);
  has(errorsIn('let f: fn(float) -> float = double;', OPS), /'f': expected fn\(float\) -> float, found fn\(int\) -> int/);
  has(errorsIn('var f = double;\nf = len;', OPS), /'len' is built in, so it can't be used as a value/);
  has(errorsIn('let h = hello;\nlet v = h();', `${OPS}\nfn hello() {}`), /can't store the result of a function that returns nothing/);
});

test('function values can only be called, passed around and compared', () => {
  has(errorsIn('print(double);', OPS), /can't print a function/);
  has(errorsIn('let x = double as int;', OPS), /can't convert fn\(int\) -> int to int/);
  has(errorsIn('let b = double < inc;', OPS), /can't apply '<' to fn\(int\) -> int and fn\(int\) -> int/);
  has(errorsIn('let n = double + 1;', OPS), /can't apply '\+'/);
  has(errorsIn('match double { _ => {} }', OPS), /can't match on a fn\(int\) -> int/);
  has(errorsIn('let x = 3;\nx(1);', OPS), /'x' is a variable, not a function/);
  has(errorsIn('let k = (3)(4);', OPS), /int values can't be called/);
  has(errorsIn('double = inc;', OPS), /can't assign to function 'double'/);
  has(errorsIn('let p = P(double);\nprint(p);', `${OPS}\nstruct P { f: fn(int) -> int }`), /can't print a P, which holds a function/);
});

test('built-ins and methods are not values; the hint shows a wrapper', () => {
  has(errorsIn('let s = sqrt;'), /'sqrt' is built in, so it can't be used as a value \[hint: call it, or wrap it in a function of your own: fn my_sqrt\(x: float\) -> float \{ return sqrt\(x\); \}\]/);
  has(errorsIn('let s = print;'), /'print' is built in/);
  has(errorsIn('let q = V.len;', 'struct V { x: float }\nimpl V { fn len(self) -> float { return self.x; } }'), /methods can't be used as values \[hint: wrap it in a function: fn len_of\(v: V\) -> float \{ return v\.len\(\); \}\]/);
});

test('exported functions take and return plain numbers only', () => {
  has(errors('export fn f(g: fn(int) -> int) -> int { return g(1); }\nfn main() {}'), /exported function 'f' can't take or return function values/);
});

test('a function type can only hold types a function can take', () => {
  has(errorsIn('let f: fn([int; 3]);'), /array types are only allowed for top-level variables/);
  has(errorsIn('let f: fn(Nope);'), /unknown type 'Nope'/);
});

// ------------------------------------------------------------- live reload

function build(src) {
  const r = compile(src, { exportState: true });
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  assert.ok(WebAssembly.validate(r.binary));
  return r;
}

test('after an edit, a function value still names the function of that name', async () => {
  const v1 = `${OPS}
struct Rule { f: fn(int) -> int }
var current = inc;
var rule = Rule(inc);
var steps: [fn(int) -> int; 3] = [inc, inc, inc];
var none: fn(int) -> int;
var gone = inc;
fn bye(x: int) -> int { return 0; }
fn frame(t: float) {}
fn main() {
  current = neg;
  rule = Rule(double);
  steps[1] = neg;
  steps[2] = double;
  gone = bye;
}`;
  // the table order changes, bye is gone, and a new function comes first
  const v2 = `
fn first(x: int) -> int { return 100 + x; }
fn neg(x: int) -> int { return -x; }
fn double(x: int) -> int { return x * 2; }
fn inc(x: int) -> int { return x + 1; }
struct Rule { f: fn(int) -> int }
var current = inc;
var rule = Rule(inc);
var steps: [fn(int) -> int; 3] = [first, inc, inc];
var none: fn(int) -> int;
var gone = first;
fn frame(t: float) {
  print(current(5), rule.f(5), steps[0](5), steps[1](5), steps[2](5), gone(5), none == none);
}
fn main() {
  current = neg;
  rule = Rule(double);
  steps[1] = neg;
  steps[2] = double;
}`;
  const a = await instantiate(build(v1), { print: () => {} });
  a.main();
  const lines = [];
  const b = await instantiate(build(v2), { print: (l) => lines.push(l) });
  const report = transferState(a, b);
  b.frame(0);
  assert.deepEqual(lines, ['-5 10 6 -5 10 105 true']);
  assert.ok(report.reset.includes('gone'));
  assert.ok(report.kept.includes('current') && report.kept.includes('steps'));
});

test('a function value starts as declared if its function changed type or is no longer used as a value', async () => {
  const v1 = 'fn f(x: int) -> int { return x; }\nfn g(x: int) -> int { return 2 * x; }\nfn n(x: int) -> int { return -x; }\nvar h = f;\nvar m = f;\nfn frame(t: float) {}\nfn main() { h = g; m = n; }';
  // g now takes a float; n is still there, but only called
  const v2 = 'fn f(x: int) -> int { return x; }\nfn g(x: float) -> float { return 2.0 * x; }\nfn n(x: int) -> int { return -x; }\nvar h = f;\nvar m = f;\nvar k = g;\nfn frame(t: float) { print(h(3), m(3), n(3)); }';
  const a = await instantiate(build(v1), { print: () => {} });
  a.main();
  const lines = [];
  const b = await instantiate(build(v2), { print: (l) => lines.push(l) });
  const report = transferState(a, b);
  b.frame(0);
  assert.deepEqual(lines, ['3 3 -3']);
  assert.deepEqual(report.reset, ['h', 'm']);
});

test('the State tab shows function values by name and picks them from a list', async () => {
  const src = `${OPS}
fn half(x: float) -> float { return x / 2.0; }
var current = double;
var other: fn(int) -> int;
var h = half;
var chain: [fn(int) -> int; 2] = [inc, neg];
fn frame(t: float) { print(current(10)); }`;
  const lines = [];
  const inst = await instantiate(build(src), { print: (l) => lines.push(l) });
  const st = inspectState(inst);
  const get = (n) => st.find((e) => e.name === n);
  assert.equal(get('current').value, 'double');
  assert.equal(get('current').type, 'fn(int) -> int');
  assert.deepEqual(get('current').choices, ['none', 'double', 'inc', 'neg']);
  assert.equal(get('other').value, 'none');
  assert.deepEqual(get('h').choices, ['none', 'half']);
  assert.equal(get('chain').value, '[inc, neg]');
  assert.equal(pokeState(inst, 'current', 'neg'), null);
  inst.frame(0);
  assert.deepEqual(lines, ['-10']);
  assert.equal(pokeState(inst, 'current', 'half'), 'expected none or one of: double, inc, neg');
  assert.equal(pokeState(inst, 'current', 'none'), null);
  assert.equal(inspectState(inst).find((e) => e.name === 'current').value, 'none');
  assert.throws(() => inst.frame(0), /called 'current', which holds no function/);
});
