// Functions written as values: fn(t: float) -> float { ... } where a value
// goes. Each is a plain top-level function with a made-up name (main#fn1, the
// first in main), so it can't see the locals around it: there are no closures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, errors } from './helpers.js';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState, inspectState } from '../src/runtime.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

function build(src) {
  const r = compile(src, { exportState: true });
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  assert.ok(WebAssembly.validate(r.binary));
  return r;
}

test('a function written where a value goes can be passed, kept in a local and called', async () => {
  const src = `
fn apply(f: fn(int) -> int, x: int) -> int { return f(x); }
fn main() {
  print(apply(fn(x: int) -> int { return x * 3; }, 5));
  let sq = fn(v: int) -> int { return v * v; };
  print(sq(7), apply(sq, 4));
  print(fn(a: int, b: int) -> int { return a - b; }(9, 4));
}`;
  assert.deepEqual(await run(src), ['15', '49 16', '5']);
});

test('globals, constants and struct fields start out holding one', async () => {
  const src = `
struct Curve { name: str, f: fn(float) -> float }
var curves = [Curve("QUAD", fn(t: float) -> float { return t * t; }), Curve("LIN", fn(t: float) -> float { return t; })];
var shape = fn(t: float) -> float { return 1.0 - t; };
const TWICE = fn(x: int) -> int { return x * 2; };
fn main() {
  for c in curves { print(c.name, c.f(0.5), shape(c.f(0.5))); }
  print(TWICE(21));
}`;
  assert.deepEqual(await run(src), ['QUAD 0.25 0.75', 'LIN 0.5 0.5', '42']);
});

test('one can be written inside another, inside a method, or with no return value', async () => {
  const src = `
var hits = 0;
fn twice(f: fn()) { f(); f(); }
struct P { x: int }
impl P { fn each(self) -> int { let f = fn(v: int) -> int { return v + 100; }; return f(self.x); } }
struct Q { x: int }
impl Q { fn each(self) -> int { let f = fn(v: int) -> int { return v + 200; }; return f(self.x); } }
fn keep<T>(x: T) -> T { let f = fn(v: int) -> int { return v + 1; }; hits += f(0); return x; }
fn main() {
  let f = fn(x: int) -> int { let g = fn(y: int) -> int { return y + 1; }; return g(x) * 2; };
  print(f(3));
  print(P(1).each(), Q(1).each());
  twice(fn() { hits += 1; });
  print(keep(3), keep(1.5), hits);
  let a = fn() {};
  let b = fn() {};
  print(a == a, a == b);
}`;
  assert.deepEqual(await run(src), ['8', '101 201', '3 1.5 4', 'true false']);
});

test('each is named after where it is written; the tip on fn shows its type', () => {
  const src = `
struct P { x: int }
impl P { fn each(self) -> int { let f = fn(v: int) -> int { return v; }; return f(self.x); } }
var shape = fn(t: float) -> float { return t; };
fn main() { let f = fn(x: int, y: int) -> int { return fn(z: int) -> int { return z; }(x + y); }; print(f(1, 2), P(3).each()); }`;
  const r = compile(src, { hovers: true, wat: true, inline: false });
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  const names = [...r.wat.matchAll(/\(func \$(\S+#fn\d+)/g)].map((m) => m[1]);
  assert.deepEqual(names.sort(), ['P.each#fn1', 'main#fn1', 'main#fn2', 'shape#fn1']);
  const tips = r.hovers.filter((h) => src.slice(h.start, h.end) === 'fn').map((h) => h.text);
  assert.deepEqual(tips, ['fn(v: int) -> int', 'fn(t: float) -> float', 'fn(x: int, y: int) -> int', 'fn(z: int) -> int']);
  assert.ok(!r.hovers.some((h) => h.text.includes('#')), 'no tip shows a made-up name');
});

test("it can't use the locals, self or type parameters of the code around it", () => {
  const closure = errors('fn main() { let k = 3; let f = fn(x: int) -> int { return x * k; }; print(f(2)); }');
  has(closure, /'k' is a local of the function this one is written in, and Kiln has no closures/);
  const nested = errors('fn main() { let f = fn(x: int) -> int { let g = fn(y: int) -> int { return y + x; }; return g(x); }; print(f(1)); }');
  has(nested, /'x' is a local of the function this one is written in/);
  const self = errors('struct P { x: int }\nimpl P { fn go(self) -> int { let f = fn(v: int) -> int { return v + self.x; }; return f(1); } }\nfn main() { print(P(1).go()); }');
  has(self, /'self' belongs to the method this one is written in, and Kiln has no closures/);
  const T = errors('fn map<T>(x: T) -> T { let f = fn(v: T) -> T { return v; }; return f(x); }\nfn main() { print(map(3)); }');
  has(T, /'T' is a type parameter of the function this one is written in, and a function written as a value can't use it/);
  // a global is fine, and so is a local of the same name declared inside it
  assert.deepEqual(errors('var k = 3;\nfn main() { let f = fn(x: int) -> int { let k = 2; return x * k; }; print(f(2)); }'), []);
});

test('its errors talk about it as written, not by its made-up name', () => {
  has(errors('fn main() { fn helper() { } }'), /functions must be declared at top level, not inside other functions \[hint: or, as a value without a name: let helper = fn\(\.\.\.\) \{ \.\.\. \};\]/);
  has(errors('var f = fn helper(x: int) -> int { return x; };'), /a function written as a value has no name \[hint: drop 'helper': fn\(\.\.\.\) \{ \.\.\. \}\]/);
  has(errors('fn main() { let f = fn<T>(x: T) -> T { return x; }; }'), /a function written as a value can't have type parameters/);
  has(errors('fn main() { let f = fn(x: int) -> int { if x > 0 { return 1; } }; print(f(1)); }'), /this function must return an int on every path/);
  has(errors('fn apply(f: fn(int) -> int) -> int { return f(1); }\nfn main() { print(apply(fn(x: float) -> float { return x; })); }'),
    /argument 1 of 'apply': expected fn\(int\) -> int, found fn\(float\) -> float/);
  const direct = compile('fn main() { print(fn(a: int) -> int { return a; }(1.5)); print(fn(a: int) -> int { return a; }(1, 2)); }');
  assert.deepEqual(direct.errors.map((e) => `${e.message} | ${e.hint}`), [
    'argument 1 of this function: expected int, found float | convert it with \'as int\'',
    'this function takes 1 argument but 2 were given | signature: fn(a: int) -> int',
  ]);
});

test('after an edit, a global holding one runs its new body', async () => {
  const v1 = `
var shape = fn(t: float) -> float { return 1.0 - t; };
var pick: fn(float) -> float;
fn frame(t: float) {}
fn main() { pick = fn(t: float) -> float { return t * t; }; }`;
  // a function comes first now, and the one in main changed its body
  const v2 = `
fn first(t: float) -> float { return 9.0; }
var shape = fn(t: float) -> float { return 1.0 - t; };
var pick: fn(float) -> float;
fn frame(t: float) { print(shape(0.5), pick(0.5)); }
fn main() { pick = fn(t: float) -> float { return t * t * t; }; }`;
  const a = await instantiate(build(v1), { print: () => {} });
  a.main();
  const lines = [];
  const b = await instantiate(build(v2), { print: (l) => lines.push(l) });
  const report = transferState(a, b);
  b.frame(0);
  assert.deepEqual(lines, ['0.5 0.125']);
  assert.ok(report.kept.includes('pick'));
  const st = inspectState(b);
  assert.equal(st.find((e) => e.name === 'pick').value, 'main#fn1');
  assert.deepEqual(st.find((e) => e.name === 'shape').choices, ['none', 'shape#fn1', 'main#fn1']);
});
