import { test } from 'node:test';
import assert from 'node:assert/strict';
import { out, run, errors, errorsIn } from './helpers.js';
import { compile } from '../src/compiler.js';
import { instantiate } from '../src/runtime.js';
import { readFileSync } from 'node:fs';

const SHAPES = `
struct Vec2 { x: float, y: float }
enum Shape {
  Circle(center: Vec2, radius: float),
  Rect(min: Vec2, max: Vec2),
  Empty,
}
enum Dir { Up, Down, Left, Right }
impl Shape {
  fn area(self) -> float {
    return match self {
      Circle(_, r) => 3.0 * r * r,
      Rect(a, b) => (b.x - a.x) * (b.y - a.y),
      Empty => 0.0,
    };
  }
}`;

const has = (list, re) => assert.ok(list.some((m) => re.test(m)), `expected an error matching ${re}, got:\n  ${list.join('\n  ')}`);

/** The body of one function in a module's WAT listing. */
function funcWat(wat, name) {
  const start = wat.indexOf(`(func $${name} `) >= 0 ? wat.indexOf(`(func $${name} `) : wat.indexOf(`(func $${name}\n`);
  assert.ok(start >= 0, `no function ${name}`);
  return wat.slice(start, wat.indexOf('\n  )', start));
}

test('variants are made like Enum.Variant(...), print the way they are written, and compare', async () => {
  assert.equal(
    await out('print(Shape.Circle(Vec2(1.0, 2.0), 3.0), Shape.Rect(Vec2(0.0, 0.0), Vec2(2.0, 1.0)), Shape.Empty, Dir.Left);', SHAPES),
    'Shape.Circle(Vec2(1.0, 2.0), 3.0) Shape.Rect(Vec2(0.0, 0.0), Vec2(2.0, 1.0)) Shape.Empty Dir.Left',
  );
  const src = `
    let a = Shape.Circle(Vec2(1.0, 2.0), 3.0);
    var b = Shape.Empty;
    print(a == Shape.Circle(Vec2(1.0, 2.0), 3.0), a == Shape.Circle(Vec2(1.0, 2.0), 4.0), a != b, b == Shape.Empty);
    b = a;
    print(a == b, Dir.Up == Dir.Up, Dir.Up != Dir.Down, Dir.Right as int, Dir.Up as int);`;
  assert.equal(await out(src, SHAPES), 'true false true true\ntrue true true 3 0');
});

test('match runs the first arm whose pattern fits, binding the fields it names', async () => {
  const src = `
    let shapes = [Shape.Circle(Vec2(1.0, 1.0), 2.0), Shape.Rect(Vec2(0.0, 0.0), Vec2(3.0, 4.0)), Shape.Empty];
    fn describe(s: Shape) {
      match s {
        Circle(c, r) if r > 5.0 => print("big circle at", c);
        Circle(c, r) => print("circle at", c, "radius", r);
        Shape.Rect(lo, ..) => print("rect from", lo);
        _ => print("nothing");
      }
    }
    fn main() {
      for i in 0..len(shapes) { describe(shapes[i]); print(shapes[i].area()); }
      describe(Shape.Circle(Vec2(0.0, 0.0), 9.0));
    }`;
  assert.deepEqual(await run(SHAPES + src), [
    'circle at Vec2(1.0, 1.0) radius 2.0', '12.0',
    'rect from Vec2(0.0, 0.0)', '12.0',
    'nothing', '0.0',
    'big circle at Vec2(0.0, 0.0)',
  ]);
});

test('match on ints: literals, ranges, constants, alternatives, names and guards', async () => {
  const src = `
    const TEN = 10;
    fn grade(n: int) -> str {
      return match n {
        0 => "zero",
        1 | 2 | 3 => "few",
        4..=9 => "some",
        TEN => "ten",
        11..100 => "many",
        -5..0 => "a little negative",
        k if k < 0 => "very negative",
        _ => "lots",
      };
    }
    let tests = [0, 2, 4, 9, 10, 11, 99, 100, -1, -5, -6, 2147483647, -2147483648];
    fn main() {
      for i in 0..len(tests) { print(tests[i], grade(tests[i])); }
    }`;
  assert.deepEqual(await run(src), [
    '0 zero', '2 few', '4 some', '9 some', '10 ten', '11 many', '99 many', '100 lots',
    '-1 a little negative', '-5 a little negative', '-6 very negative', '2147483647 lots', '-2147483648 very negative',
  ]);
});

test('match on bools, and a name that binds the whole value', async () => {
  const src = `
    fn f(b: bool, n: int) -> int {
      let x = match b { true => 1, false => 2 };
      let y = match n { 0 => 100, other => other * 2 };
      return x + y;
    }
    fn main() { print(f(true, 0), f(false, 5)); }`;
  assert.deepEqual(await run(src), ['101 12']);
});

test('a match that gives a value unifies int literal arms with float ones', async () => {
  assert.equal(await out('let d = Dir.Down; let v = match d { Up => 1, Down => 2.5, _ => 0 }; print(v);', SHAPES), '2.5');
});

test('a match statement can return, break and continue from its arms', async () => {
  const src = `
    fn first_big(limit: int) -> int {
      for i in 0..100 {
        match i % 3 {
          0 => continue;
          1 => if i > limit { return i; }
          _ => match i { 50 => break; _ => {} }
        }
      }
      return -1;
    }
    fn sgn(n: int) -> int {
      match n {
        0 => return 0;
        k if k > 0 => return 1;
        _ => return -1;
      }
    }
    fn main() { print(first_big(20), first_big(60), sgn(5), sgn(0), sgn(-3)); }`;
  assert.deepEqual(await run(src), ['22 -1 1 0 -1']);
});

test('enums live in structs, arrays, globals and constants; zeroed ones hold the first variant', async () => {
  const src = `${SHAPES}
    struct Thing { shape: Shape, heading: Dir, n: int }
    var things: [Thing; 3];
    var heading = Dir.Right;
    const ORIGIN = Shape.Circle(Vec2(0.0, 0.0), 1.0);
    let dirs = [Dir.Down, Dir.Left];
    var blank: Shape;
    fn main() {
      things[1] = Thing(ORIGIN, dirs[1], 7);
      things[2].shape = Shape.Rect(Vec2(1.0, 1.0), Vec2(2.0, 3.0));
      for i in 0..len(things) { print(things[i], things[i].shape.area()); }
      print(heading, blank, dirs[0]);
    }`;
  assert.deepEqual(await run(src), [
    'Thing(Shape.Circle(Vec2(0.0, 0.0), 0.0), Dir.Up, 0) 0.0',
    'Thing(Shape.Circle(Vec2(0.0, 0.0), 1.0), Dir.Left, 7) 3.0',
    'Thing(Shape.Rect(Vec2(1.0, 1.0), Vec2(2.0, 3.0)), Dir.Up, 0) 2.0',
    'Dir.Right Shape.Circle(Vec2(0.0, 0.0), 0.0) Dir.Down',
  ]);
});

test('var self methods make state machines; operators work on enums too', async () => {
  const src = `
    enum Light { Red(wait: int), Green(wait: int), Yellow }
    impl Light {
      fn step(var self) {
        match self {
          Red(0) => {}
          Red(w) if w > 0 => self = Light.Red(w - 1);
          Red(_) => self = Light.Green(2);
          Green(w) => self = w == 0 ? Light.Yellow : Light.Green(w - 1);
          Yellow => self = Light.Red(1);
        }
      }
      fn <(self, o: Light) -> bool { return self.rank() < o.rank(); }
      fn rank(self) -> int { return match self { Red(_) => 0, Yellow => 1, Green(_) => 2 }; }
    }
    fn main() {}`;
  // Red(0) => {} comes first, so a light that gets to Red(0) stays red...
  const held = src.replace('fn main() {}', 'fn main() { var l = Light.Red(1); for i in 0..3 { l.step(); print(l); } }');
  assert.deepEqual(await run(held), ['Light.Red(0)', 'Light.Red(0)', 'Light.Red(0)']);
  // ...and without it, Red(_) turns it green
  const fixed = src.replace("Red(0) => {}\n", '').replace('fn main() {}', `fn main() {
      var l = Light.Red(1);
      for i in 0..7 { l.step(); print(l, Light.Yellow < l); }
    }`);
  assert.deepEqual(await run(fixed), [
    'Light.Red(0) false', 'Light.Green(2) true', 'Light.Green(1) true', 'Light.Green(0) true',
    'Light.Yellow false', 'Light.Red(1) false', 'Light.Red(0) false',
  ]);
});

test('an arm that changes the matched variable still sees the old fields', async () => {
  const src = `${SHAPES}
    var g = Shape.Circle(Vec2(1.0, 2.0), 3.0);
    var arr: [Shape; 2];
    fn main() {
      var s = Shape.Circle(Vec2(5.0, 6.0), 7.0);
      match s { Circle(c, r) => { s = Shape.Empty; print(c, r, s); } _ => {} }
      match g { Circle(c, r) => { g = Shape.Empty; print(c, r, g); } _ => {} }
      arr[1] = Shape.Rect(Vec2(1.0, 1.0), Vec2(2.0, 2.0));
      match arr[1] { Rect(a, b) => { arr[1] = Shape.Empty; print(a, b, arr[1]); } _ => {} }
    }`;
  assert.deepEqual(await run(src), [
    'Vec2(5.0, 6.0) 7.0 Shape.Empty',
    'Vec2(1.0, 2.0) 3.0 Shape.Empty',
    'Vec2(1.0, 1.0) Vec2(2.0, 2.0) Shape.Empty',
  ]);
});

test('the matched value is evaluated exactly once', async () => {
  const src = `${SHAPES}
    var calls = 0;
    var vs: [i32x4; 3];
    fn make() -> Shape { calls += 1; return Shape.Circle(Vec2(1.0, 1.0), 2.0); }
    fn at() -> int { calls += 1; return 1; }
    fn main() {
      vs[1] = i32x4(1, 2, 3, 4);
      match make() { Circle(_, r) => print(r); _ => {} }
      let k = match vs[at()].z { 3 => "three", _ => "?" };
      print(k, calls);
    }`;
  assert.deepEqual(await run(src), ['2.0', 'three 2']);
});

test('variants share slots by type, and fields of mixed types go where they fit', async () => {
  const src = `
    enum Mixed { A(x: float, n: int), B(n: int, x: float, m: int), C(v: f32x4, s: str, ok: bool) }
    fn probe(m: Mixed) -> int { return 0; }
    let items = [Mixed.A(1.5, 2), Mixed.B(3, 4.5, 6), Mixed.C(f32x4(1.0, 2.0, 3.0, 4.0), "hi", true)];
    fn main() {
      print(probe(items[0]));
      for i in 0..len(items) {
        print(items[i]);
        match items[i] {
          A(x, n) => print(x, n);
          B(n, x, m) => print(n, x, m);
          C(v, s, ok) => print(v.w, s, ok);
        }
      }
      print(items[1] == Mixed.B(3, 4.5, 6), items[1] == Mixed.B(3, 4.5, 7), items[0] == items[1]);
    }`;
  assert.deepEqual(await run(src), [
    '0',
    'Mixed.A(1.5, 2)', '1.5 2',
    'Mixed.B(3, 4.5, 6)', '3 4.5 6',
    'Mixed.C(f32x4(1.0, 2.0, 3.0, 4.0), hi, true)', '4.0 hi true',
    'true false false',
  ]);
  // A variant's fields take slots in increasing order, so B.n shares A.n's slot but B.x, after it, gets
  // a new one: tag + 7 slots, where giving every field its own would take 8.
  const params = funcWat(compile(src, { inline: false }).wat, 'probe').split('\n')[0].match(/\(param \$[^ ]+ \w+\)/g);
  assert.deepEqual(params, [
    '(param $m.tag i32)', '(param $m.x f64)', '(param $m.n i32)', '(param $m.x_2 f64)', '(param $m.m i32)',
    '(param $m.v v128)', '(param $m.s i32)', '(param $m.ok i32)',
  ]);
});

test('a match without guards is one br_table, and bound fields are read in place', () => {
  const src = `${SHAPES}
    export fn area(s: Shape) -> float {
      match s {
        Circle(_, r) => return 3.0 * r * r;
        Rect(a, b) => return (b.x - a.x) * (b.y - a.y);
        Empty => return 0.0;
      }
    }
    export fn turn(d: int) -> int { return match d { 0 => 1, 1 => 3, 2 => 0, _ => 2 }; }
    fn main() {}`;
  const r = compile(src, { inline: false });
  const area = funcWat(r.wat, 'area');
  assert.match(area, /local\.get \$s\.tag\n\s+br_table 0 1 2 2 {2};; Circle Rect Empty/);
  assert.doesNotMatch(area, /local\.set|\(local /, 'a parameter that no arm changes is matched in place');
  assert.match(area, /local\.get \$s\.radius\/max\.x/, 'r is the slot it was stored in');
  assert.match(funcWat(r.wat, 'turn'), /br_table 0 1 2 3/);
});

test('guards and sparse ints compile to tests, one arm after another', () => {
  const r = compile(`export fn f(n: int) -> int { return match n { 0 => 1, 1000 => 2, k if k > 5 => 3, _ => 4 }; }`);
  const f = funcWat(r.wat, 'f');
  assert.doesNotMatch(f, /br_table/);
  assert.match(f, /i32\.const 1000\n\s+i32\.ne\n\s+br_if 0 {2};; no match: next arm/);
  assert.match(f, /br_if 0 {2};; guard is false: next arm/);
});

test('comparing with a constant variant checks only its tag and fields', () => {
  const r = compile(`${SHAPES}
    export fn up(d: Dir) -> bool { return d == Dir.Up; }
    export fn empty(s: Shape) -> bool { return s != Shape.Empty; }
    fn main() {}`, { inline: false });
  for (const name of ['up', 'empty']) {
    const body = funcWat(r.wat, name).split('\n').slice(1).map((l) => l.trim()).filter((l) => !l.startsWith(';;'));
    assert.deepEqual(body, ['local.get $' + (name === 'up' ? 'd' : 's') + '.tag', `i32.const ${name === 'up' ? 0 : 2}`, name === 'up' ? 'i32.eq' : 'i32.ne', 'return']);
  }
});

test('exported functions take and return enums as their leaves', async () => {
  const src = `${SHAPES}
    export fn grow(s: Shape, k: float) -> Shape {
      return match s { Circle(c, r) => Shape.Circle(c, r * k), _ => s };
    }
    fn main() {}`;
  const r = compile(src);
  const inst = await instantiate(r, { print: () => {} });
  // tag, center.x/min.x, center.y/min.y, radius/max.x, max.y
  assert.deepEqual(inst.exports.grow(0, 1, 2, 3, 0, 2), [0, 1, 2, 6, 0]);
  assert.deepEqual(inst.exports.grow(2, 0, 0, 0, 0, 2), [2, 0, 0, 0, 0]);
});

test('match errors explain what is missing or unreachable', () => {
  const e = (body) => errors(`${SHAPES}\nconst LIMIT = 10;\nfn main() {\n${body}\n}`);
  has(e('let s = Shape.Empty; match s { Circle(c, r) => print(r); }'), /this match doesn't handle Shape\.Rect and Shape\.Empty \[hint: add Rect\(\.\.\) => \.\.\., Empty => \.\.\., or _ => \.\.\. for everything else\]/);
  has(e('match true { true => print(1); }'), /this match doesn't handle false/);
  has(e('match 3 { 0 => print(0); 1..=5 => print(1); }'), /doesn't handle every int: ints below 0 and ints from 6 up are missing/);
  has(e('match Dir.Up { Up => print(1); _ => print(2); Down => print(3); }'), /this arm can never run: Down is already handled above/);
  has(e('match Dir.Up { Up | Down => print(1); Left | Right => print(2); _ => print(3); }'), /this arm can never run: every value is already handled above/);
  has(e('match Dir.Up { Up if true => print(1); Down | Left | Right => print(2); }'), /doesn't handle Dir\.Up .*'if' guard don't count/);
  has(e('match Dir.Up { Upp => print(1); _ => print(2); }'), /Dir has no variant 'Upp' \[hint: did you mean 'Up'\?\]/);
  has(e('match Shape.Empty { Circle(c) => print(1); _ => print(2); }'), /Circle has 2 fields \(center, radius\), but the pattern has 1 \[hint: use \.\. to skip the rest: Circle\(c, \.\.\)\]/);
  has(e('match Shape.Empty { Empty(x) => print(1); _ => print(2); }'), /Shape\.Empty has no fields/);
  has(e('match Shape.Empty { Dir.Up => print(1); _ => print(2); }'), /this match is on Shape, not Dir/);
  has(e('match Shape.Empty { Circle(c, r) | Empty => print(1); _ => print(2); }'), /a pattern with '\|' can't bind names/);
  has(e('match Shape.Empty { Rect(a, a) => print(1); _ => print(2); }'), /'a' is bound twice/);
  has(e('match 1.5 { _ => print(1); }'), /can't match on a float \[hint: .*if \/ else if/);
  has(e('match "hi" { _ => print(1); }'), /can't match on a str/);
  has(e('match Dir.Up { 0 => print(1); _ => print(2); }'), /this match is on Dir, so its patterns are its variants/);
  has(e('match 3 { true => print(1); _ => print(2); }'), /this match is on an int, and true and false are bools/);
  has(e('match 3 { 5..5 => print(1); _ => print(2); }'), /this range is empty/);
  has(e('let x = match Dir.Up { Up => 1, _ => "no" };'), /the arms of this match give different types: int and str/);
  has(e('let x = match Dir.Up { Up => print(1), _ => 2 };'), /this arm has no value/);
  has(errors('const X = match 1 { _ => 2 }; fn main() {}'), /'match' can't be used in a constant expression/);
  has(errors('fn f(d: int) -> int { match d { 0 => return 1; 1 => print(1); _ => return 2; } } fn main() {}'), /must return an int on every path/);
  assert.deepEqual(errors('fn f(d: int) -> int { match d { 0 => return 1; _ => return 2; } } fn main() { print(f(0)); }'), []);
});

test('enum errors point at the fix', () => {
  const e = (body) => errors(`${SHAPES}\nfn main() {\n${body}\n}`);
  has(e('let d = Dir.Upp;'), /enum 'Dir' has no variant 'Upp' \[hint: did you mean 'Up'\?\]/);
  has(e('let s = Shape.Circle;'), /Shape\.Circle needs its fields \[hint: e\.g\. Shape\.Circle\(center, radius\)\]/);
  has(e('let d = Dir.Up();'), /Dir\.Up has no fields \[hint: write it without parentheses: Dir\.Up\]/);
  has(e('let s = Shape.Circle(1.0, 2.0);'), /argument 1 of 'Shape\.Circle': expected Vec2, found float/);
  has(e('let d = Up;'), /unknown name 'Up' \[hint: did you mean 'Dir\.Up'\?\]/);
  has(e('let s = Circle(Vec2(0.0, 0.0), 1.0);'), /'Circle' is a variant of Shape; write Shape\.Circle\(\.\.\.\)/);
  has(e('let s = Shape(1.0);'), /'Shape' is an enum; make a value with one of its variants/);
  has(e('let s = Shape.Empty; print(s.radius);'), /Shape values don't have fields \[hint: match on it to read its fields/);
  has(e('print(Dir.Up + Dir.Down);'), /can't apply '\+' to Dir and Dir/);
  has(e('print(Dir.Up < Dir.Down);'), /define it: impl Dir \{ fn <\(self, o: Dir\) -> bool/);
  has(e('print(Shape.Empty as int);'), /can't convert Shape to int, because its variants carry fields/);
  has(e('print(3 as Dir);'), /can't convert int to Dir \[hint: make a Dir with one of its variants, like Dir\.Up\]/);
  has(errors('enum List { Cons(head: int, tail: List), Nil } fn main() {}'), /enum 'List' contains itself/);
  has(errors('enum E { A, A } fn main() {}'), /variant 'A' is declared twice/);
  has(errors('enum E { } fn main() {}'), /enum 'E' needs at least one variant/);
  has(errors('enum E { A } impl E { fn A(self) {} } fn main() {}'), /E has a variant named 'A', so a method can't use that name too/);
  has(errors('enum E { A { x: int } } fn main() {}'), /a variant's fields go in parentheses: A\(x: float, y: float\)/);
  has(errors('enum E { A(x: [int; 3]) } fn main() {}'), /an enum variant's fields can't be arrays/);
  has(errors('fn main() { let x = match 1 { _ => { 2 } }; }'), /a match that gives a value needs a value after '=>', not a block/);
  has(errors('fn main() { match 1 { _ = 2; } }'), /expected '=>' after the pattern/);
  has(errors('fn main() { match 1 { "a" => {} } }'), /strings can't be matched/);
  has(errors('fn main() { match 1 { _ => let x = 1; } }'), /wrap the arm in braces/);
});

test('enum fields can be unnamed, and a variant pattern without parentheses ignores the fields', async () => {
  const src = `
    enum Token { Num(int), Op(int, bool), End }
    fn show(t: Token) -> str { return match t { Num => "number", Op(_, true) => "?", Op => "operator", End => "end" }; }
    fn main() {}`;
  assert.deepEqual(await run(src.replace('fn main() {}', 'fn main() { print(show(Token.Op(1, true)), show(Token.Op(1, false))); }')), ['? operator']);
  const ok = src.replace('Op(_, true) => "?", ', '').replace('fn main() {}', 'fn main() { print(show(Token.Num(4)), show(Token.Op(43, false)), show(Token.End), Token.Op(1, true)); }');
  assert.deepEqual(await run(ok), ['number operator end Token.Op(1, true)']);
});

test('built-in struct arithmetic is not available for structs that hold an enum', () => {
  // An enum's tag is an int leaf, but adding tags would make values of no variant.
  const pre = 'enum E { A, B }\nstruct S { e: E }\nstruct T { s: S, n: int }\n';
  const fails = (body) => errorsIn(body, pre);
  assert.match(fails('var s = S(E.B);\n s += s;')[0], /can't apply '\+' to S and S.*S holds an enum/);
  assert.match(fails('let s = S(E.B);\n let t = s * 2;')[0], /can't apply '\*' to S and int/);
  assert.match(fails('let t = T(S(E.B), 1);\n let u = t + t;')[0], /T holds an enum/);
  assert.match(fails('let s = S(E.B);\n let t = -s;')[0], /can't apply '-' to S/);
  // Equality is still fine.
  assert.deepEqual(fails('let s = S(E.B);\n let same = s == s;'), []);
});

test('in the sand example, smoke rises', async () => {
  // An empty world with one puff of smoke; frames after t = 6, so no taps pour in.
  const src = readFileSync(new URL('../examples/sand.kiln', import.meta.url), 'utf8')
    .replace('fn main() {', 'fn main() {\n  world[100 * W + 80] = Cell.Smoke(60);\n}\n\nfn scene() {')
    .concat(`
export fn smoke_y() -> int {
  for i in 0..W * H {
    match world[i] { Smoke(_) => { return i / W; } _ => {} }
  }
  return -1;
}
`);
  const r = compile(src);
  assert.ok(r.ok, r.ok ? '' : r.errors[0].message);
  const inst = await instantiate(r, { print: () => {} });
  inst.main();
  for (let f = 0; f < 20; f++) inst.frame(10 + f / 60);
  const y = inst.exports.smoke_y();
  assert.ok(y >= 0 && y < 90, `the smoke should have risen from row 100, but it is at row ${y}`);
});
