// Bounds-check elimination: codegen leaves out index (and division) checks
// that a range analysis proves can't fail, and keeps every other one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { run } from './helpers.js';
import { compile, formatError } from '../src/compiler.js';
import { instantiate } from '../src/runtime.js';

function build(src, options = {}) {
  const r = compile(src, options);
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  assert.ok(WebAssembly.validate(r.binary));
  return r;
}

/** How many checks (calls to a trap import) one function of `src` makes. */
function checksIn(src, fn = 'main') {
  const wat = build(src, { inline: false }).wat; // so small functions stay where they are
  const start = wat.indexOf(`(func $${fn} `);
  assert.ok(start >= 0, `no function ${fn}`);
  const body = wat.slice(start, wat.indexOf('\n  )', start));
  return (body.match(/call \$__trap(_bounds)?\b/g) || []).length;
}

const ARR = 'const N = 16;\nconst W = 8;\nconst H = 4;\nvar a: [int; N];\nvar g: [int; W * H];\n';

test('loops over a range that fits need no checks', () => {
  assert.equal(checksIn(`${ARR}fn main() {\n  for i in 0..N { a[i] = i; }\n  for i in 0..=N - 1 { a[i] += 1; }\n  for i in 1..N { a[i] += a[i - 1]; }\n}`), 0);
  // nested loops and arithmetic on loop variables
  assert.equal(checksIn(`${ARR}fn main() {\n  for y in 0..H {\n    for x in 0..W { g[y * W + x] = x + y; }\n  }\n  for i in 0..N / 2 { a[2 * i + 1] = a[N - 1 - 2 * i]; }\n}`), 0);
  // the bounds may be expressions, as in the prelude's rect
  const rect = `${ARR}fn fill(x: int, y: int, w: int, h: int) {
  let x0 = max(x, 0);
  let x1 = min(x + w, W);
  for yy in max(y, 0)..min(y + h, H) {
    for xx in x0..x1 { g[yy * W + xx] = 1; }
  }
}
fn main() { fill(-2, 1, 20, 9); }`;
  assert.equal(checksIn(rect, 'fill'), 0);
});

test('masks, remainders, shifts, min, max, clamp and abs bound an index', () => {
  const src = `${ARR}fn f(n: int) -> int {
  return a[n & 15] + a[n >>> 28] + a[(n & 255) >> 4] + a[clamp(n, 0, N - 1)] + a[min(abs(n % 16), 15)];
}
fn main() { print(f(-7)); }`;
  assert.equal(checksIn(src, 'f'), 0);
  // n % 16 alone can be negative, and n >> 28 too
  assert.equal(checksIn(`${ARR}fn f(n: int) -> int { return a[n % 16] + a[n >> 28]; }\nfn main() { print(f(3)); }`, 'f'), 2);
});

test('a guard bounds an index inside its branch, and after it if the branch leaves', () => {
  // the prelude's pixel
  assert.equal(checksIn(`${ARR}fn put(x: int, y: int) {\n  if x >= 0 && x < W && y >= 0 && y < H { g[y * W + x] = 1; }\n}\nfn main() { put(3, 2); }`, 'put'), 0);
  assert.equal(checksIn(`${ARR}fn get(i: int) -> int {\n  if i < 0 || i >= N { return 0; }\n  return a[i];\n}\nfn main() { print(get(3)); }`, 'get'), 0);
  assert.equal(checksIn(`${ARR}fn get(i: int) -> int {\n  if !(i >= 0 && i < N) { return 0; }\n  return a[i];\n}\nfn main() { print(get(3)); }`, 'get'), 0);
  // in a loop, continue and break leave too
  assert.equal(checksIn(`${ARR}fn main() {\n  for k in -5..40 {\n    if k < 0 { continue; }\n    if k >= N { break; }\n    a[k] = 1;\n  }\n}`), 0);
  // the right side of && only runs where the left side holds; else branches know the opposite
  assert.equal(checksIn(`${ARR}fn f(i: int) -> bool { return i < N && i >= 0 && a[i] > 0; }\nfn main() { print(f(2)); }`, 'f'), 0);
  assert.equal(checksIn(`${ARR}fn f(i: int) -> int {\n  if i < 0 || i >= N { return -1; } else { return a[i]; }\n}\nfn main() { print(f(2)); }`, 'f'), 0);
  assert.equal(checksIn(`${ARR}fn f(i: int) -> int { return i >= 0 && i < N ? a[i] : 0; }\nfn main() { print(f(2)); }`, 'f'), 0);
});

test("a let keeps its range; a small function gives its body's range", () => {
  assert.equal(checksIn(`${ARR}fn main() {\n  for i in 0..100 {\n    let k = i % N;\n    a[k] += 1;\n  }\n}`), 0);
  const src = `${ARR}fn cell(x: int, y: int) -> int { return y * W + x; }
fn main() {
  for y in 0..H {
    for x in 0..W { g[cell(x, y)] = 1; }
  }
}`;
  assert.equal(checksIn(src), 0);
  assert.equal(checksIn(src.replace('fn main', 'fn unused() {}\nfn main'), 'main'), 0);
  assert.match(build(src, { inline: false }).wat, /always in bounds/);
});

test('slices and strings: an index below len(xs) of the same unchanged xs', () => {
  const src = `var store: [int; 10];
fn smooth(xs: [int]) {
  for i in 1..len(xs) - 1 { xs[i] = (xs[i - 1] + xs[i] + xs[i + 1]) / 3; }
}
fn count(s: str, c: int) -> int {
  var n = 0;
  for i in 0..len(s) { if s[i] == c { n += 1; } }
  return n;
}
fn last(xs: [int]) -> int {
  if len(xs) == 0 { return 0; }
  return xs[len(xs) - 1];
}
fn main() { smooth(store); print(count("banana", 97), last(store)); }`;
  assert.equal(checksIn(src, 'smooth'), 0);
  assert.equal(checksIn(src, 'count'), 0);
  // a different slice's length says nothing about xs
  assert.equal(checksIn(`var s1: [int; 4];\nvar s2: [int; 9];\nfn f(xs: [int], ys: [int]) -> int {\n  var t = 0;\n  for i in 0..len(ys) { t += xs[i]; }\n  return t;\n}\nfn main() { print(f(s1, s2)); }`, 'f'), 1);
});

test('a divisor known not to be zero needs no check', () => {
  assert.equal(checksIn('fn f(x: int, n: int) -> int {\n  if n > 0 { return x % n + x / n; }\n  return 0;\n}\nfn main() { print(f(7, 2)); }', 'f'), 0);
  assert.equal(checksIn('fn f(x: int, n: int) -> int { return x / n; }\nfn main() { print(f(7, 2)); }', 'f'), 1);
});

test('checks stay wherever an index might be out of bounds', async () => {
  const kept = [
    'for i in 0..=N { a[i] = 1; }', // one too far
    'for i in 0..N { a[i + 1] = 1; }',
    'for i in -1..N { a[i] = 1; }',
    'for i in 0..N { a[i * 300000000 / 300000000] = 1; }', // i * 300000000 wraps around
    'var k = 0;\n  if k < N { k += 20; a[k] = 1; }', // k changes after the test
    'for i in 0..N { if i < 0 || i < N { a[i + 1] = 1; } }',
    'var n = N;\n  for i in 0..n { a[i] = 1; }',
  ];
  for (const body of kept) assert.equal(checksIn(`${ARR}fn main() {\n  ${body}\n}`), 1, body);
  // a slice variable that the loop changes
  assert.equal(checksIn('var s: [int; 8];\nfn main() {\n  var xs = s[0..8];\n  for i in 0..len(xs) {\n    xs = xs[1..];\n    print(xs[i]);\n  }\n}').toString(), '2');
  // and they still trap where they should
  await assert.rejects(run(`${ARR}fn main() {\n  for i in 0..=N { a[i] = 1; }\n}`), /index 16 is out of bounds for 'a', which has 16 elements \(line 7\)/);
  await assert.rejects(run('var s: [int; 8];\nfn main() {\n  var xs = s[0..8];\n  for i in 0..len(xs) {\n    xs = xs[1..];\n    print(xs[i]);\n  }\n}'), /index 4 is out of bounds for 'xs', which has 3 elements \(line 6\)/);
});

test('elideChecks: false keeps every check', () => {
  const src = `${ARR}fn main() {\n  for i in 0..N { a[i] = i; }\n}`;
  assert.match(build(src, { elideChecks: false }).wat, /call \$__trap/);
  assert.doesNotMatch(build(src).wat, /call \$__trap/);
  assert.match(build(src).wat, /;; always in bounds: the index is in 0\.\.=15/);
});

test('every example gives the same pixels and output with and without the checks', async () => {
  for (const file of readdirSync(new URL('../examples', import.meta.url))) {
    const src = readFileSync(new URL(`../examples/${file}`, import.meta.url), 'utf8');
    const runIt = async (options) => {
      let seed = 7;
      const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      const lines = [];
      const inst = await instantiate(build(src, options), { print: (l) => lines.push(l), sound: () => {}, random });
      inst.main?.();
      for (let f = 0; f < 10; f++) inst.frame?.(f / 60);
      return { lines, pixels: Buffer.from(inst.pixels?.() ?? []).toString('base64') };
    };
    assert.deepEqual(await runIt({}), await runIt({ elideChecks: false }), file);
  }
});

// Random programs: index expressions under loops and guards must trap (or
// not) exactly the same with and without elimination.
test('random index expressions behave the same with and without the checks', async () => {
  let seed = 2024;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const NEAR = ['i', 'i + 1', 'i - 1', 'j', 'i & 15', 'i >> 1', 'i / 2', 'i % 16', '(i * 3) % 16', 'min(i, 15)', 'max(i, 0)', 'clamp(i, 0, 15)', 'N - 1 - i', 'abs(i)', 'i >>> 1', 'min(i + 1, N - 1)', 'n0', '(n0 + i) % 16'];
  const ix = (d = 2, near = NEAR) => {
    if (d === 0 || rnd() < 0.5) return pick(near);
    return `${pick(['min', 'max'])}(${ix(d - 1)}, ${ix(d - 1)})`;
  };
  const cmp = () => `${pick(['i', 'j', 'n0'])} ${pick(['<', '<=', '>', '>=', '==', '!='])} ${pick(['0', 'N', 'N - 1', '15', 'len(xs)', '-1', 'j'])}`;
  const cond = () => (rnd() < 0.5 ? cmp() : `${cmp()} ${pick(['&&', '||'])} ${cmp()}`);
  let elided = 0;
  for (let n = 0; n < 120; n++) {
    const body = [`let j = ${ix(0, NEAR.filter((x) => x !== 'j'))};`];
    for (let s = 0; s < 3; s++) {
      body.push(pick([
        () => `a[${ix()}] += 1;`,
        () => `if ${cond()} { a[${ix()}] += 1; }`,
        () => `if ${cond()} { continue; }`,
        () => `xs[${ix()}] += 1;`,
        () => `if ${cmp()} && a[${ix()}] >= 0 { t += 1; }`,
      ])());
    }
    const src = `const N = 16;
var a: [int; N];
var store: [int; 12];
var t = 0;
fn go(xs: [int], n0: int) {
  for i in ${pick(['0', '1', '-2', 'n0'])}..${pick(['', '='])}${pick(['N', 'N - 1', 'N + 1', 'len(xs)', 'len(xs) - 1', '18'])} {
    ${body.join('\n    ')}
  }
}
fn main() {
  go(store[2..], ${pick([-2, 0, 1, 3])});
  print(t, a[0], a[N - 1], store[11]);
}`;
    const outcome = async (options) => {
      const r = compile(src, options);
      assert.ok(r.ok, src);
      const lines = [];
      try {
        const inst = await instantiate(r, { print: (l) => lines.push(l) });
        inst.main();
        return lines.join('|');
      } catch (e) {
        return `trap: ${e.message}`;
      }
    };
    elided += (compile(src).wat.match(/always in bounds/g) || []).length;
    assert.equal(await outcome({}), await outcome({ elideChecks: false }), src);
  }
  assert.ok(elided > 50, `only ${elided} checks were left out`);
});
