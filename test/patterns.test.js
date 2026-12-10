// Nested patterns: sub-patterns in variant and struct fields, alternatives
// inside fields, name @ pattern, open ranges, and the exhaustiveness check
// that sees through them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, errors } from './helpers.js';
import { compile } from '../src/compiler.js';

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ') || '(none)'}`);

const CMDS = `
enum Dir { Up, Down, Left, Right }
enum Cmd { Move(dir: Dir, steps: int), Turn(Dir), Wait(int), Stop }
struct P { x: int, y: int }
enum Opt { Some(int), None }
const LIMIT = 3;
`;

test('fields can hold numbers, ranges, constants, variants, alternatives and bindings', async () => {
  const src = `${CMDS}
    fn say(c: Cmd) -> str {
      return match c {
        Move(Up | Down, 0) => "still",
        Move(Up, 1..=LIMIT) => "up a bit",
        Move(Up, _) => "up far",
        Move(Down, ..=-1) => "down backwards",
        Move(Down, _) => "down",
        Move(Left | Right, _) => "sideways",
        Turn(Left) => "turn left",
        Turn(d) => "turn",
        Wait(0) | Stop => "nothing",
        Wait(10..) => "long wait",
        Wait(_) => "wait",
      };
    }
    fn main() {
      print(say(Cmd.Move(Dir.Up, 0)), say(Cmd.Move(Dir.Down, 0)), say(Cmd.Move(Dir.Up, 3)), say(Cmd.Move(Dir.Up, 4)));
      print(say(Cmd.Move(Dir.Down, -4)), say(Cmd.Move(Dir.Down, 4)), say(Cmd.Move(Dir.Right, 0)));
      print(say(Cmd.Turn(Dir.Left)), say(Cmd.Turn(Dir.Up)), say(Cmd.Wait(0)), say(Cmd.Stop), say(Cmd.Wait(12)), say(Cmd.Wait(3)));
    }`;
  assert.deepEqual(await run(src), [
    'still still up a bit up far',
    'down backwards down sideways',
    'turn left turn nothing nothing long wait wait',
  ]);
});

test('structs can be matched, at the top and inside variants', async () => {
  const src = `${CMDS}
    struct Vec2 { x: float, y: float }
    enum Shape { Circle(center: Vec2, radius: float), Dot(P), Empty }
    fn where(p: P) -> str {
      return match p {
        P(0, 0) => "origin",
        P(0, _) => "on y",
        P(_, 0) => "on x",
        P(x, y) if x == y => "diagonal",
        P(..=-1, _) => "left",
        _ => "elsewhere",
      };
    }
    fn describe(s: Shape) -> str {
      return match s {
        Circle(Vec2(x, _), r) if x > r => "circle right of the y axis",
        Circle(..) => "circle",
        Dot(P(0, 0)) => "dot at the origin",
        Dot(P(x, ..)) => "dot",
        Empty => "nothing",
      };
    }
    fn main() {
      print(where(P(0, 0)), where(P(0, 5)), where(P(3, 0)), where(P(2, 2)), where(P(-1, 7)), where(P(4, 1)));
      print(describe(Shape.Circle(Vec2(5.0, 1.0), 2.0)), describe(Shape.Circle(Vec2(1.0, 1.0), 2.0)));
      print(describe(Shape.Dot(P(0, 0))), describe(Shape.Dot(P(0, 1))), describe(Shape.Empty));
    }`;
  assert.deepEqual(await run(src), [
    'origin on y on x diagonal left elsewhere',
    'circle right of the y axis circle',
    'dot at the origin dot nothing',
  ]);
});

test('name @ pattern binds what the pattern matched; a lower-case name binds a whole enum', async () => {
  const src = `${CMDS}
    fn digit(o: Opt) -> str {
      return match o {
        Some(n @ 0..=9) => "digit",
        Some(n @ (10 | 100 | 1000)) => "round",
        Some(_) => "number",
        None => "none",
      };
    }
    fn main() {
      print(digit(Opt.Some(7)), digit(Opt.Some(100)), digit(Opt.Some(42)), digit(Opt.None));
      match Cmd.Move(Dir.Left, 2) { Move(d @ (Left | Right), n) => print(d, n); other => print(other); }
      match Cmd.Wait(5) { Move(d @ (Left | Right), n) => print(d, n); other => print(other); }
      match P(0, 4) { p @ P(0, _) => print("on y:", p); p => print(p); }
      match 7 { n @ 1..=9 => print("small", n); n => print(n); }
      match Opt.Some(3) { Some(n @ 1..=9) => print(n * 2); _ => {} }
    }`;
  assert.deepEqual(await run(src), ['digit round number none', 'Dir.Left 2', 'Cmd.Wait(5)', 'on y: P(0, 4)', 'small 7', '6']);
});

test('open ranges cover every int without _', async () => {
  const src = `
    fn sgn(n: int) -> int { return match n { ..=-1 => -1, 0 => 0, 1.. => 1 }; }
    fn bucket(n: int) -> int { return match n { ..0 => 0, 0..10 => 1, 10.. => 2 }; }
    fn main() { print(sgn(-5), sgn(0), sgn(9), bucket(-1), bucket(0), bucket(9), bucket(10), sgn(-2147483648), sgn(2147483647)); }`;
  assert.deepEqual(await run(src), ['-1 0 1 0 1 1 2 -1 1']);
});

test('the checker lists every value a nested match misses, as patterns to add', () => {
  const e = (body) => errors(`${CMDS}\nfn f(c: Cmd, p: P, o: Opt) -> int {\n${body}\n}\nfn main() {}`);
  has(e('return match c { Move(Up, _) => 1, Move(Down, 0..) => 2, Turn(_) => 3, Stop => 4 };'),
    /this match doesn't handle Cmd\.Move\(Down, \.\.=-1\), Cmd\.Move\(Left, _\), Cmd\.Move\(Right, _\) and Cmd\.Wait\(\.\.\) \[hint: add Move\(Down, \.\.=-1\) => \.\.\., Move\(Left, _\) => \.\.\., Move\(Right, _\) => \.\.\., \.\.\., or _ => \.\.\. for everything else\]/);
  has(e('return match p { P(0, _) => 1, P(_, 0) => 2 };'), /doesn't handle P\(\(\.\.=-1 \| 1\.\.\), \(\.\.=-1 \| 1\.\.\)\)/);
  has(e('return match o { Some(0..=9) => 1, None => 2 };'), /doesn't handle Opt\.Some\(\(\.\.=-1 \| 10\.\.\)\)/);
  has(e('return match c { Move(_, _) => 1, Move(Up, 2) => 2, _ => 3 };'), /this arm can never run: everything it matches is already handled above/);
  assert.deepEqual(e('return match c { Move(Up | Down, _) => 1, Move(Left | Right | Up, _) => 2, _ => 3 };'), [], 'partly overlapping arms are fine');
  has(e('return match c { Turn(Up) if true => 1, Turn(_) => 2, Move(..) | Wait(_) => 3 };'), /doesn't handle Cmd\.Stop .*'if' guard don't count/);
  // with a guard on every Turn arm, the Turns are missing too
  has(e('return match c { Turn(Up) if true => 1, Turn(d) if true => 2, Move(..) | Wait(_) | Stop => 3 };'), /doesn't handle Cmd\.Turn\(\.\.\)/);
});

test('pattern errors say what a field holds', () => {
  const e = (body) => errors(`${CMDS}\nstruct V { x: float }\nfn f(c: Cmd, p: P, v: V) -> int {\n${body}\n}\nfn main() {}`);
  has(e('return match c { Move(Lfet, _) => 1, _ => 2 };'), /Dir has no variant 'Lfet' \[hint: did you mean 'Left'\?\]/);
  has(e('return match c { Move(1, _) => 1, _ => 2 };'), /this field is a Dir, so its patterns are its variants/);
  has(e('return match c { Move(_, true) => 1, _ => 2 };'), /this field is an int, and true and false are bools/);
  has(e('return match v { V(1) => 1, _ => 2 };'), /this field is a float, not an int \[hint: bind it with a name and test it in a guard/);
  has(e('return match v { V(1.5) => 1, _ => 2 };'), /floats can't be matched/);
  has(e('return match p { Q(x, y) => 1 };'), /this match is on a P, so its pattern is P\(\.\.\.\) with a pattern for each field \[hint: like P\(x, y\)\]/);
  has(e('return match p { P(x) => 1 };'), /P has 2 fields \(x, y\), but the pattern has 1 \[hint: use \.\. to skip the rest: P\(x, \.\.\)\]/);
  has(e('return match c { Move(Up | Down, n) | Wait(n) => n, _ => 3 };'), /a pattern with '\|' can't bind names/);
  assert.equal(e('return match c { Move(Up | Down, n) | Wait(n) => n, _ => 3 };').length, 1, 'one error, not one per name');
  has(e('return match c { Move(d, d) => 1, _ => 2 };'), /'d' is bound twice/);
  has(e('return match c { Wait(5..2) => 1, _ => 2 };'), /this range is empty/);
  has(e('return match c { Move(Dir.Up, _) => 1, Move(Cmd.Stop, _) => 2, _ => 3 };'), /this field is a Dir, not Cmd/);
  assert.deepEqual(e('return match p { P(x, y) => x + y };'), []);
});

test('a nested match tests fields with comparisons; a flat one still jumps through a table', () => {
  const src = `${CMDS}
    fn f(c: Cmd) -> int { return match c { Move(Up, 1..=3) => 1, Move(..) => 2, Turn(Left | Right) => 3, _ => 4 }; }
    fn g(d: Dir) -> int { return match d { Up => 1, Down => 2, _ => 3 }; }
    fn main() { print(f(Cmd.Stop), g(Dir.Up)); }`;
  const r = compile(src, { inline: false });
  assert.ok(r.ok, r.errors?.map((x) => x.message).join('\n'));
  const fn = (name) => r.wat.slice(r.wat.indexOf(`(func $${name} `), r.wat.indexOf('\n  )', r.wat.indexOf(`(func $${name} `)));
  assert.match(fn('f'), /fields differ: next arm/);
  assert.match(fn('f'), /i32\.and/);
  assert.doesNotMatch(fn('f'), /br_table/);
  assert.match(fn('g'), /br_table/);
});

// ---------------------------------------------------------------- random matches

// Every int pattern below uses numbers in 0..=4, so these values fall into
// every class of ints the patterns can tell apart.
const INTS = [-2147483648, -1, 0, 1, 2, 3, 4, 5, 2147483647];
const DIRS = ['A', 'B', 'C'];
const TYPES = `
enum D { A, B, C }
enum E { X(d: D, n: int), Y(b: bool), Z }
struct S { e: E, k: int }
`;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random pattern for type t: { text, test(value) -> bool }. */
function randomPattern(t, r, depth = 0) {
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const any = { text: '_', test: () => true };
  if (r() < 0.25) return any;
  if (r() < 0.12 && depth < 2) {
    const a = randomPattern(t, r, depth + 1);
    const b = randomPattern(t, r, depth + 1);
    return { text: `(${a.text} | ${b.text})`, test: (v) => a.test(v) || b.test(v) };
  }
  if (t === 'D') {
    const d = pick(DIRS);
    return { text: d, test: (v) => v === d };
  }
  if (t === 'bool') {
    const b = r() < 0.5;
    return { text: `${b}`, test: (v) => v === b };
  }
  if (t === 'int') {
    const a = Math.floor(r() * 5);
    const b = a + Math.floor(r() * (5 - a));
    return pick([
      { text: `${a}`, test: (v) => v === a },
      { text: `${a}..=${b}`, test: (v) => v >= a && v <= b },
      { text: `..=${a}`, test: (v) => v <= a },
      { text: `${a}..`, test: (v) => v >= a },
    ]);
  }
  if (t === 'E') {
    const k = pick(['X', 'X', 'Xany', 'Y', 'Z']);
    if (k === 'Z') return { text: 'Z', test: (v) => v.v === 'Z' };
    if (k === 'Xany') return { text: 'X(..)', test: (v) => v.v === 'X' };
    if (k === 'Y') {
      const b = randomPattern('bool', r, depth + 1);
      return { text: `Y(${b.text})`, test: (v) => v.v === 'Y' && b.test(v.b) };
    }
    const d = randomPattern('D', r, depth + 1);
    const n = randomPattern('int', r, depth + 1);
    return { text: `X(${d.text}, ${n.text})`, test: (v) => v.v === 'X' && d.test(v.d) && n.test(v.n) };
  }
  const e = randomPattern('E', r, depth + 1);
  const k = randomPattern('int', r, depth + 1);
  return { text: `S(${e.text}, ${k.text})`, test: (v) => e.test(v.e) && k.test(v.k) };
}

function values(t) {
  const es = [...DIRS.flatMap((d) => INTS.map((n) => ({ v: 'X', d, n }))), { v: 'Y', b: false }, { v: 'Y', b: true }, { v: 'Z' }];
  if (t === 'E') return es;
  return es.flatMap((e) => INTS.map((k) => ({ e, k })));
}

function kiln(v) {
  const e = (x) => (x.v === 'X' ? `E.X(D.${x.d}, ${x.n})` : x.v === 'Y' ? `E.Y(${x.b})` : 'E.Z');
  return v.e ? `S(${e(v.e)}, ${v.k})` : e(v);
}

test('random nested matches: the checker and the compiled code agree with brute force', async () => {
  const r = rng(2024);
  let compiled = 0;
  let completed = 0;
  for (let round = 0; round < 400; round++) {
    const t = r() < 0.5 ? 'E' : 'S';
    const arms = Array.from({ length: 1 + Math.floor(r() * 5) }, () => randomPattern(t, r));
    if (r() < 0.3) arms.push({ text: '_', test: () => true });
    const vals = values(t);
    // brute force: which arm each value takes, which arms never run, and what's missed
    const taken = vals.map((v) => arms.findIndex((a) => a.test(v)));
    const dead = arms.filter((a, i) => !vals.some((v, j) => a.test(v) && taken[j] === i)).length;
    const missed = taken.includes(-1);
    const fn = (list) => `${TYPES}\nfn f(x: ${t}) -> int { return match x { ${list.map((a, i) => `${a.text} => ${i}`).join(', ')} }; }\n`;
    const src = fn(arms);
    const errs = errors(`${src}fn main() {}`);
    const what = `\n${src}\n${errs.join('\n')}`;
    assert.equal(errs.filter((m) => /can never run/.test(m)).length, dead, `unreachable arms${what}`);
    assert.equal(errs.some((m) => /doesn't handle/.test(m)), missed, `exhaustiveness${what}`);
    assert.equal(errs.length, (dead ? dead : 0) + (missed ? 1 : 0), `other errors${what}`);
    if (missed && !dead) {
      // the arms the hint suggests handle exactly what's left
      const hint = errs[0].match(/\[hint: add (.*), or _ => \.\.\. for everything else\]/)?.[1];
      if (hint && !hint.endsWith(', ...')) {
        const extra = hint.split(' => ...').map((s) => s.replace(/^, /, '').trim()).filter(Boolean).map((text) => ({ text }));
        const fixed = errors(`${fn([...arms, ...extra])}fn main() {}`);
        assert.deepEqual(fixed, [], `with the suggested arms${what}\n${extra.map((x) => x.text).join(' / ')}`);
        completed++;
      }
    }
    if (dead || missed) continue;
    const main = `fn main() {\n${vals.map((v) => `print(f(${kiln(v)}));`).join('\n')}\n}`;
    const out = await run(src + main);
    assert.deepEqual(out.map(Number), taken, `arms taken${what}`);
    compiled++;
  }
  assert.ok(compiled >= 50, `only ${compiled} random matches compiled`);
  assert.ok(completed >= 25, `only ${completed} matches were completed from the hint`);
});

test('a huge match is checked quickly or refused, never left hanging', () => {
  const fields = 'struct Q { a: int, b: int, c: int, d: int, e: int, f: int }';
  const arms = [];
  for (let i = 0; i < 40; i++) arms.push(`Q(${[0, 1, 2, 3, 4, 5].map((j) => ((i >> j) & 1 ? `${i % 7}..` : `..=${(i * j) % 9}`)).join(', ')}) => ${i}`);
  const src = `${fields}\nfn f(q: Q) -> int { return match q { ${arms.join(', ')}, _ => -1 }; }\nfn main() {}`;
  const t0 = performance.now();
  const errs = errors(src);
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
  assert.ok(errs.every((m) => /never run|too many cases/.test(m)), errs.join('\n'));
});
