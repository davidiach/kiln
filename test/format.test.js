// The formatter: one standard layout, keeping comments and line breaks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { format, mapOffset } from '../src/format.js';
import { run } from './helpers.js';

const fmt = (src) => {
  const r = format(src);
  assert.ok(r.ok, r.errors?.[0]?.message);
  assert.equal(format(r.text).text, r.text, 'formatting twice changes nothing');
  return r.text;
};

const dir = new URL('../examples/', import.meta.url).pathname;
const examples = readdirSync(dir).filter((f) => f.endsWith('.kiln'));

test('every example is already formatted', () => {
  for (const f of examples) {
    const src = readFileSync(join(dir, f), 'utf8');
    const r = format(src);
    assert.ok(r.ok, `${f}: ${r.errors?.[0]?.message}`);
    assert.equal(r.text, src, `${f} would change`);
    assert.equal(r.changed, false);
  }
});

test('spacing: around operators, after commas and colons, none inside brackets', () => {
  assert.equal(fmt('fn  add( a:int,b:int )->int{return a+b*2;}'), 'fn add(a: int, b: int) -> int { return a + b * 2; }\n');
  assert.equal(fmt('var xs:[int;3]=[ 1,2 ,3 ];'), 'var xs: [int; 3] = [1, 2, 3];\n');
  assert.equal(fmt('fn main(){let t=x<0?-x:x;print(t as float,-t,!(t>=-2));}'),
    'fn main() { let t = x < 0 ? -x : x; print(t as float, -t, !(t >= -2)); }\n');
  assert.equal(fmt('fn main(){for i in -3..=3{xs[i+1]=i;} let s=xs[0..N-1];}'),
    'fn main() { for i in -3..=3 { xs[i + 1] = i; } let s = xs[0..N - 1]; }\n');
  assert.equal(fmt('fn f(s:Shape){match s{Shape.Circle(r)=>{},(false,..)=>{},_=>{ }}}'),
    'fn f(s: Shape) { match s { Shape.Circle(r) => {}, (false, ..) => {}, _ => {} } }\n');
  assert.equal(fmt('fn main(){outer:for y in 0..3{if y==1{break outer;}}}'),
    'fn main() { outer: for y in 0..3 { if y == 1 { break outer; } } }\n');
  assert.equal(fmt('var f=fn(t:float)->float{return t*t;};\nstruct B{on:fn()}'),
    'var f = fn(t: float) -> float { return t * t; };\nstruct B { on: fn() }\n');
});

test("type brackets hug their names; comparisons and shifts don't", () => {
  assert.equal(fmt('struct Box<T>{v:T}\nimpl<T> Box<T>{fn get(self)->T{return self.v;}}'),
    'struct Box<T> { v: T }\nimpl<T> Box<T> { fn get(self) -> T { return self.v; } }\n');
  assert.equal(fmt('fn main(){let b:Box<Box<int>>=Box(Box(1));let c=a<b;let d=a>>1;let e=f<int>(2);}'),
    'fn main() { let b: Box<Box<int>> = Box(Box(1)); let c = a < b; let d = a >> 1; let e = f<int>(2); }\n');
  assert.equal(fmt('fn find(n:int)->Option<int>{return n>0?Some(n):None;}'),
    'fn find(n: int) -> Option<int> { return n > 0 ? Some(n) : None; }\n');
});

test('operator methods keep their name next to the parameters', () => {
  assert.equal(fmt('impl V{fn +(self,o:V)->V{return o;}\nfn -(self)->V{return self;}}'),
    'impl V { fn +(self, o: V) -> V { return o; }\n  fn -(self) -> V { return self; } }\n');
});

test('indentation: two spaces a level, and lines inside a paren line up with what follows it', () => {
  const src = `fn main() {
let c = rgb(1.0,
0.5,
    0.2);
let d = rgb(
1.0,
0.5,
);
twice(fn() {
hits += 1;
});
if a &&
b {
print(1);
}
let w = text_width("hi")
+ 2;
match k {
0 =>
Dir.Up,
_ => Dir.Down,
}
}
`;
  assert.equal(fmt(src), `fn main() {
  let c = rgb(1.0,
              0.5,
              0.2);
  let d = rgb(
    1.0,
    0.5,
  );
  twice(fn() {
    hits += 1;
  });
  if a &&
    b {
    print(1);
  }
  let w = text_width("hi")
    + 2;
  match k {
    0 =>
      Dir.Up,
    _ => Dir.Down,
  }
}
`);
});

test('comments and blank lines stay; runs of blank lines become one', () => {
  const src = `

// at the top
const N=10;// how many



fn main(){
    // inside
  let a=1;    // one
  let bb=22;  // two
/* block */ let c=3;
}
`;
  assert.equal(fmt(src), `// at the top
const N = 10; // how many

fn main() {
  // inside
  let a = 1;   // one
  let bb = 22; // two
  /* block */ let c = 3;
}
`);
  // comments that were lined up stay lined up when the code before them grows
  assert.equal(fmt('let a=1;     // one\nlet bbbbb=2; // two\n'), 'let a = 1;     // one\nlet bbbbb = 2; // two\n');
  // and ones that weren't keep at least the column they were at
  assert.equal(fmt('let a=1;       // one\nlet b=2; // two\n'), 'let a = 1;     // one\nlet b = 2; // two\n');
});

test("a program that doesn't parse is left alone", () => {
  const r = format('fn main() {\n  let = ;\n}\n');
  assert.equal(r.ok, false);
  assert.match(r.errors[0].message, /expected a variable name/);
  assert.equal(r.errors[0].span.line, 2);
});

test('formatting changes no behavior', async () => {
  const src = `struct  P{x:int,y:int}
impl P{fn +(self,o:P)->P{return P(self.x+o.x,self.y+o.y);}}
fn main(){let p=P(1,2)+P(3,
4);print(p.x,p.y,-p.x*2,p.x<p.y,10>>1);
for i in 0..3{print(i);}}`;
  assert.deepEqual(await run(fmt(src)), await run(src));
  assert.deepEqual(await run(src), ['4 6 -8 true 5', '0', '1', '2']);
});

test('the caret stays with the token it was at', () => {
  const src = 'fn main(){let total=a+b;}';
  const r = format(src);
  const at = src.indexOf('tal'); // inside 'total'
  const to = mapOffset(r, src, at);
  assert.equal(r.text.slice(to - 2, to + 3), 'total');
  assert.equal(r.text.slice(mapOffset(r, src, src.indexOf('b;')), mapOffset(r, src, src.indexOf('b;')) + 1), 'b');
  assert.equal(mapOffset(r, src, src.length), r.text.length - 1);
});

test('kiln fmt writes files, --check lists the ones it would change, and - reads standard input', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kiln-fmt-'));
  const cli = new URL('../bin/kiln.js', import.meta.url).pathname;
  try {
    const messy = join(tmp, 'messy.kiln');
    const tidy = join(tmp, 'tidy.kiln');
    const bad = join(tmp, 'bad.kiln');
    writeFileSync(messy, 'fn main(){print(1+2);}\n');
    writeFileSync(tidy, 'fn main() { print(1); }\n');
    writeFileSync(bad, 'fn main() { let = ; }\n');
    const check = spawnSync(process.execPath, [cli, 'fmt', messy, tidy, '--check'], { encoding: 'utf8' });
    assert.equal(check.status, 1);
    assert.equal(check.stdout, `${messy}\n`);
    assert.equal(readFileSync(messy, 'utf8'), 'fn main(){print(1+2);}\n');
    const res = spawnSync(process.execPath, [cli, 'fmt', messy, tidy], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `formatted ${messy}\n`);
    assert.equal(readFileSync(messy, 'utf8'), 'fn main() { print(1 + 2); }\n');
    const err = spawnSync(process.execPath, [cli, 'fmt', bad], { encoding: 'utf8' });
    assert.equal(err.status, 1);
    assert.match(err.stderr, /expected a variable name/);
    assert.equal(readFileSync(bad, 'utf8'), 'fn main() { let = ; }\n');
    const pipe = spawnSync(process.execPath, [cli, 'fmt', '-'], { input: 'let x=-1;', encoding: 'utf8' });
    assert.equal(pipe.stdout, 'let x = -1;\n');
    const ex = spawnSync(process.execPath, [cli, 'fmt', '--check', ...examples.map((f) => join(dir, f))], { encoding: 'utf8' });
    assert.equal(ex.status, 0, ex.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
