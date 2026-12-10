# Kiln

**A tiny statically typed language that compiles straight to WebAssembly, with a live-coding pixel playground.**

Kiln's compiler is about 7,000 lines of dependency-free JavaScript. It lexes, parses, type-checks and
then writes the WebAssembly binary *byte by byte*: no LLVM, no Binaryen, no `wat2wasm`. It is fast
enough to recompile on every keystroke, so the playground feels like a fantasy console: type
code on the left and watch it run at native speed on a 320×240 screen on the right, with sound.

![The Kiln playground running the voxel landscape example](docs/img/playground.jpg)

<table>
<tr>
<td><img src="docs/img/landscape.png" width="320" alt="Voxel landscape"><br><sub><b>landscape</b>: voxel-space terrain flyover</sub></td>
<td><img src="docs/img/raymarch.png" width="320" alt="Ray marcher"><br><sub><b>raymarch</b>: signed distance fields, soft shadows</sub></td>
</tr>
<tr>
<td><img src="docs/img/mandelbrot.png" width="320" alt="Mandelbrot zoom"><br><sub><b>mandelbrot</b>: endless deep zoom, two pixels at a time in double precision</sub></td>
<td><img src="docs/img/julia.png" width="320" alt="Julia set"><br><sub><b>julia</b>: morphing Julia sets, four pixels at a time with SIMD</sub></td>
</tr>
<tr>
<td><img src="docs/img/fire.png" width="320" alt="Fire"><br><sub><b>fire</b>: the word KILN, burning</sub></td>
<td><img src="docs/img/plasma.png" width="320" alt="Plasma"><br><sub><b>plasma</b>: the demoscene classic</sub></td>
</tr>
<tr>
<td><img src="docs/img/particles.png" width="320" alt="Particle fountain"><br><sub><b>particles</b>: 4,000 particles with additive light</sub></td>
<td><img src="docs/img/sand.gif" width="320" alt="Falling sand"><br><sub><b>sand</b>: falling sand, water, plants and fire; every cell is an enum</sub></td>
</tr>
<tr>
<td><img src="docs/img/life.png" width="320" alt="Game of Life"><br><sub><b>life</b>: Conway's Life with glowing trails; draw with the mouse</sub></td>
<td><img src="docs/img/synth.png" width="320" alt="Synthesizer"><br><sub><b>synth</b>: a playable synthesizer, computed sample by sample</sub></td>
</tr>
<tr>
<td><img src="docs/img/dodge.png" width="320" alt="Stardust"><br><sub><b>dodge</b>: a small arcade game with sound effects</sub></td>
<td><img src="docs/img/sequencer.gif" width="320" alt="Step sequencer"><br><sub><b>sequencer</b>: click to compose; a 16-step drum and melody loop</sub></td>
</tr>
<tr>
<td><img src="docs/img/sort.gif" width="320" alt="Quicksort"><br><sub><b>sort</b>: quicksort one comparison at a time, on a stack of slices</sub></td>
<td><img src="docs/img/easing.gif" width="320" alt="Easing curves"><br><sub><b>easing</b>: nine easing curves, kept in an array of functions</sub></td>
</tr>
<tr>
<td><img src="docs/img/snake.gif" width="320" alt="Snake"><br><sub><b>snake</b>: snake on a generic <code>Ring&lt;T&gt;</code>, steering itself until you take over</sub></td>
<td><img src="docs/img/hello.png" width="320" alt="Hello, Kiln"><br><sub><b>hello</b>: where the playground starts</sub></td>
</tr>
</table>

Every image above was rendered headlessly by the Kiln CLI, from the programs in [`examples/`](examples): the stills
with `kiln render` and the animations with `kiln gif`.

## Try it

```sh
npm run serve          # builds the playground and serves it at http://localhost:8000
```

Or run `npm run build` and open `dist/index.html` directly. It's a single self-contained file that works
offline, from `file://`. There's nothing to install: the project has zero dependencies.

### The guided tour

New to Kiln? Press **Tour** in the playground (or open `#tour`). Eighteen short lessons cover printing, types,
drawing, loops, animation, input, functions, arrays, slices, structs, enums, functions as values, generics, sprites,
sound, tunes, maps, and finally the WebAssembly your code turns into.
Each lesson explains one idea, gives you a starter program and sets one small task.

![A lesson in the guided tour, checked off after drawing a house](docs/img/tour.jpg)

You don't press a "check" button: the playground watches what your program *does* (what it prints, the pixels on
screen, the sounds it makes, whether it reacts while you hold the mouse) and the lesson turns green as soon as the task
is met. Because the checks look at behavior rather than your exact code, any working answer counts. You can skip
around, peek at a solution and flip back to your own attempt. Progress and edits are saved in your browser.

The lessons live in [`web/lessons.js`](web/lessons.js). Their checks are plain functions of a snapshot of the running
program, so the test suite takes the tour headlessly: every starter must run *without* passing, and every solution
(plus some alternative answers) must pass.

The command-line tool runs on Node 20+:

```sh
node bin/kiln.js run examples/hello.kiln          # compile and run main()
node bin/kiln.js wat examples/plasma.kiln         # print the generated WebAssembly text
node bin/kiln.js build examples/fire.kiln         # write fire.wasm and its source map, fire.wasm.map
node bin/kiln.js render examples/raymarch.kiln -t 3 -o shot.png   # headless screenshot
node bin/kiln.js audio examples/sequencer.kiln -t 8 -o loop.wav    # headless audio recording
node bin/kiln.js gif examples/sort.kiln -t 6 -o sort.gif           # headless animated GIF
node bin/kiln.js html examples/dodge.kiln -o dodge.html            # a standalone page that plays it
node bin/kiln.js profile examples/sand.kiln      # the hottest lines over 60 frames
node bin/kiln.js check mine.kiln --fix           # make the changes the errors suggest
node bin/kiln.js fmt *.kiln                      # lay them out the standard way (--check only lists them)
```

### Live edits keep their state

Edit a program while it runs and the new version takes over where the old one was, instead of starting again. Its
globals and arrays keep their values, so you can recolor the falling sand without losing the sand, retune the
synthesizer while it plays, or fix a bug in a game without losing your place. **Run** starts over from `main()`, and
unticking **Keep state** makes every edit start over too. The guided tour always starts over, so each lesson's
check sees a fresh run.

![Recoloring the sand while it falls: the pile on screen turns pink and nothing is lost](docs/img/live.jpg)

What carries over is matched by name, so a value survives as long as its meaning is still clear:

- A global or array keeps its value if the new program still declares it, even while no code uses it (so commenting
  code out and back in loses nothing). A new one starts as declared, and `main()` doesn't run again.
- Struct fields match by name, in any order. Enum values match by variant name, even if the variants were
  reordered, and keep the fields that still exist. A value whose type changed (an `int` that became a `float`, say)
  starts as declared.
- Arrays keep as many elements as both versions have.
- A slice keeps pointing at the same elements of the array of that name, even if the array moved or grew. If they're
  gone, it starts as declared.
- A string keeps its text, even if you edited its literal out of the program.
- A function value keeps naming the function of that name, if the new program still uses it as a value and its type
  is the same.
- The status line says what happened, for example `↻ updated, state kept · reset speed · new lives`.

The same information drives the **State** tab next to the console. It shows the program's globals and arrays as it
runs, flashing whatever just changed. An array of enums is summed up by variant, so the sand world reads as
`Air ×14997, Water ×1223, Wall ×824, …`. Click a number or a bool to change it: set `best` to 9999 in the arcade game
and it's on the high-score display the next frame. A global that holds a function shows its name, and clicking it
lists the functions of its type to pick from.

![The State tab, watching the falling-sand world](docs/img/state.png)

Under the hood, the playground compiles with `compile(src, { exportState: true })`. Every global is then exported, and
the result carries a small manifest: each global's and array's type, its leaves and their addresses, and the string
literal table. `transferState(old, new)` from [`src/runtime.js`](src/runtime.js) decodes each old value, merges it
into the new layout, and writes it into the new instance before its first frame. JavaScript can't read a `v128` global,
so programs with vector globals get two generated helpers that copy them through memory:

```wasm
(global $freq (mut v128) (v128.const f32x4 220 220 220 220))
(global $tick (export "tick") (mut i32) (i32.const 0))

(func $__save_v128 (export "__save_v128") (param $addr i32)
  local.get $addr
  global.get $freq
  v128.store
)
```

The test suite checks this in a strong way: every example is run for 20 frames, swapped into a fresh copy of itself, and
run for 20 more, and its pixels must match a run that never swapped.

### The Profile tab shows where the time goes

Open the **Profile** tab and the playground compiles the program again with counters, then swaps that build in
without restarting. The tab lists the hottest lines, how often each ran per frame and its share of the work, and
tints them in the editor. Prelude lines are listed under their function's name. A program without `frame()` gets a
profile of its `main()`: the hello example spends 93% of it in `fib`.

It paid off right away. In the sand example, `rect` took 41% of every frame just to draw the 2×2 cells. Four stores
straight into `screen` per cell made frames about 20% faster.

![The Profile tab on the plasma example, with the hot lines tinted in the editor](docs/img/profile.jpg)

`compile(src, { profile: true })` gives every statement a counter in linear memory, at an address a global holds:

```wasm
;; 24: s += sin(sqrt(cx * cx + cy * cy + 1.0) * 1.5 + t);
;; profile: count a run of line 24
global.get $__prof
global.get $__prof
i32.load offset=76
i32.const 1
i32.add
i32.store offset=76
```

How things are counted:

- A loop counts its setup once and its test and step every round.
- An inlined call counts at the line of the function it came from.
- Each arm of a `match` that gives a value counts on its own.

Counts aren't time, so a line's share is an estimate: its own wasm instructions times its runs. That leaves out the
statements nested in it and the functions it calls, which count on their own lines. A call into the host, such as
`sin`, counts as one instruction. The counters slow a program down by anywhere from nothing to 60%, depending on how
much each statement does, so they're only compiled in while the tab is open. `takeProfile(instance)` and
`profileLines(...)` in [`src/runtime.js`](src/runtime.js) read them.

The same report is on the command line: `kiln profile examples/sand.kiln` runs 60 frames and prints the hottest lines.

### Paint sprites in the code

A sprite is pixel art written in the program (see [Sprites](#sprites)), and the editor shows each of its pixels in
its color. Put the caret inside one and a pixel editor opens beside it: paint with the left button, rub out with the
right, fill an area, flip it, or change its size, and the code changes as you go, a stroke at a time (so **Ctrl+Z**
takes a stroke back). The running program picks up the new pixels like any other edit, without starting again: in
the Meadow example, the fox changes while it walks. **Esc** closes the pixel editor until the caret leaves the sprite.

### Compose tunes in the code

A tune is music written in the program (see [Tunes](#tunes)), and the editor colors each note by its pitch, so the
same note looks the same wherever it is. Put the caret inside one and a piano roll opens beside it, a tab for each
voice:

- **Writing:** click a cell to put a note there, drag right to hold it longer or up and down to change its pitch, and
  click a note to take it away (or right-click it). You hear each note as you place it.
- **Shaping:** change a voice's wave, add or remove voices, change the number of steps, and show more octaves.
- **Listening:** **Play** loops the tune on its own, from the text as it is, with a playhead.

Each stroke is one edit, so **Ctrl+Z** takes it back, and the running program hears it at once: in the Music box
example, the song changes as it plays, notes falling onto a keyboard.

### Draw maps in the code

A tilemap is a level written in the program, a character per cell (see [Tilemaps](#tilemaps)), and the editor shows
each cell in the average color of its tile, so the walls and coins of a maze stand out in the code. Put the caret
inside one and a map editor opens beside it, drawn with the tiles themselves: pick a tile and paint with the left
button, empty cells with the right, fill an area, or change the map's size. Each stroke is one edit (**Ctrl+Z** takes
it back), and the running program picks up the new level at once: in the Maze example, a wall painted in front of
the slime makes it find another way. What the program did to the map it had, such as the coins already picked up,
stays through edits elsewhere; an edit to the map itself starts it over as drawn.

### Record a GIF

Press **GIF** under the screen to start recording, and press it again to stop. The playground saves `sand.gif` (named
after the program) and shows it in the console, with a button to save it again. It records what
the screen shows, live edits and restarts included, at 30 frames a second and twice the size, with square pixels, for
up to 30 seconds. `kiln gif examples/sand.kiln -t 4 --from 1` does the same headlessly, from 1 to 5 seconds in;
`--scale` and `--fps` change the size and frame rate.

The encoder in [`src/gif.js`](src/gif.js) is about 400 lines with no dependencies. Programs that draw with a few
colors come out exactly and small: four seconds of falling sand at 320×240 take 221 KB. See
[How it works](#how-it-works) for what it does with the rest.

### Export a standalone page

**Export** downloads the program as one HTML file that plays it, without the editor: the screen, scaled to fit, with
the keyboard, mouse and sound, a restart button and full screen. Anything the program prints shows under the screen,
and a runtime error shows on it, with its line. The file works offline, from `file://`, and is about 100 KB plus the
program's module: 106 KB for the dodge game. `kiln html examples/dodge.kiln` writes the same page.

### Touch screens and gamepads

On a phone or tablet, the playground and exported pages show buttons under the screen for the keys the program reads:
a d-pad with just the arrows it uses (dodge gets ◀ ▶), and a button for each other key (**Space**). Slide a finger
across the d-pad to change direction; a diagonal presses two arrows. A gamepad works everywhere: its d-pad and left
stick press the arrows, and A, B, X and Y press the program's other keys in order (Start presses Enter if it reads it).

The compiler knows the keys: every `key_down(KEY_LEFT)` with a constant goes into `compile(...).keys`, counted over
the functions that can run. A program that computes its keys (`key_down(48 + n)`) gets buttons only for the constant
ones, and `anyKey` says so.

### Pause and rewind

**Pause** under the screen stops the program's clock, and a slider shows up with the last 20 seconds on it. Drag it
back to see any earlier frame, or step one frame at a time with the arrow buttons or the arrow keys. The State tab
follows, so you can watch a value change frame by frame, or find the frame where the ball went through the wall.

Edit the code while paused and the frame on screen is drawn again by the new version, from the frame before it, so a
fix shows on the exact moment it was meant for. **Resume** goes on from the frame shown, with live input again; the
frames that came after it are dropped, as are those before an edit, which the new code didn't draw. Frames that run
again print nothing and make no sound.

**Step through** runs the frame shown again, line by line. The editor marks the line it's stopped before, and the
State tab lists that function's locals, the calls that led there (click one to see its line) and the globals as they
are at that point, while the screen shows what the frame has drawn so far. **F10** steps over a call to the next line,
**F11** steps into it, **Shift+F11** finishes the function and stops back in its caller, and **F8** goes on to the
next breakpoint, or to the end of the frame. Click the gutter, or press **F9** on a line, to set a breakpoint there,
or press **Ctrl+F10** to run to the line the caret is on. Values that changed since the last stop flash, and resting
the mouse on a variable in the code shows its value there. **Esc** stops stepping and the whole frame is shown again.

Breakpoints work while the program runs, too. Set one, and the first frame that reaches its line pauses the program
and opens stepping right there, with the frames before still there to rewind through. Snake pauses at once on a line
in `draw()`, but only when the snake moves on a line in `step()`, and never on the game-over screen's lines while the
autopilot plays. Resume goes on until the next frame that reaches a breakpoint; clear them to let it run.

A global can pause it too: click the eye next to it in the State tab, and the first frame that changes it pauses the
program and steps right after the statement that did, saying what it was and what it became. In Snake, watching
`score` stops in `step()`, right after `score += 1;`, the next time the snake eats. **F8** goes on to the next change
in the same frame, and **Shift+F8** back to the one before.

Stepping never changes the program: each step runs the frame again from where it started, up to the next stop. So
going back is as easy as going on: **Shift+F10** steps back to the line before (skipping over calls, like F10 the
other way), and **Shift+F8** goes back to the previous breakpoint. You can step through the same frame as often as
you like, go a frame forward and step through that one, or edit the code and step through the frame as the new
version draws it.

Every program can be rewound and stepped through, without changes to the program: see [How it works](#how-it-works).

### The editor knows your program

Rest the mouse on a name in the editor and a tip says what it is, in Kiln:

```
let dx: int
field Vec2.x: float
const COLS: int = 32
fn find<Cell>(r: Ring<Cell>, x: Cell) -> Option<int>
fn C2.*(self, o: C2) -> C2
```

That works for every name in your program but a generic's own `<T>`: variables, parameters, constants, globals and
arrays, wherever they're declared or used; functions, methods and built-ins at each call (a built-in shows the types it
was used with: `min(1, 2)` is `fn min(int, int) -> int`, and `print(n, "x")` is `fn print(int, str)`); fields, tuple
elements and vector lanes; struct and enum names, variants in values and in patterns, and an operator defined in an
`impl` where it's used. Inside a generic, `T` says what it stands for (`type T = Cell`). Inside a generic, a name can have a
different type in each copy the program uses, so the tip lists them all:

```
param xs: [Cell]    (in first<Cell>)
param xs: [Dir]     (in first<Dir>)
```

Names from the prelude say so (`fn rect(x: int, y: int, w: int, h: int, color: int)    (prelude)`), as built-ins do.
Tips come from the last compile, which runs as you type, so they work while the program has errors too, except on
what the errors are about.

**Ctrl+click** a name (**Cmd+click** on a Mac), or put the caret on it and press **F12**, to go to where it's
declared: a function, a variable, a struct's field, an enum's variant, the `fn *` behind a `*`. Holding Ctrl or Cmd
underlines the names that lead somewhere. With the caret on a name, its declaration and every use of it are tinted,
with the declaration underlined, so you can see at a glance where a variable is read, or which calls a function has.

**F2** renames the name at the caret everywhere: type the new name in the box over it and press Enter. One undo puts it
all back. Only what the name refers to changes: renaming a struct's field `x` leaves a vector's `.x` and every other
`x` alone. A rename that would break the program (the new name is taken) or change what another name means (a
parameter of that name would capture a use) is refused with the reason, and so are built-in and prelude names, `main`
and `frame`, and exported functions.

As you type a name, a list shows what it can be, with each name's type. Your local variables come first, nearest
first, and only where they can be used; then your functions, types and globals, the prelude's names and the built-ins.
After a dot, the list is what's before it has: `head.` lists `x` and `y`, `body.` lists a `Ring<Cell>`'s methods, and
`body.at(0).` follows `at` to the `Cell` it gives. `Dir.` lists the variants, and `Vec2.` the methods called on the type.
Arrow keys pick, Enter or Tab takes one, Esc closes the list, and **Ctrl+Space** opens it with nothing typed. The list
comes from the last compile that got as far as checking, so it keeps working while what you're typing doesn't parse
yet.

Typing `(` or `,` in a call shows what's called above the line, with the argument you're on in bold: `rect(x: int,
**y: int**, w: int, h: int, color: int)`. It follows the caret through nested calls, skips `self` for a method called
on a value, shows a struct's fields for its constructor and a variant's values, and names the copy of a generic function
the call uses where the program already uses it (`find<Cell>(r: Ring<Cell>, x: Cell)`). Esc hides it, and
**Ctrl+Shift+Space** shows it again.

Resting the mouse on a squiggle shows the error and its help. Where there's one likely fix (a misspelled name, a `let`
that's assigned to, a missing `;`, the arms a match statement is missing; see [Friendly errors](#friendly-errors)),
**Ctrl+.** makes it, as one undo step, and the Problems panel has a button for it.

**Shift+Alt+F**, or the **Format** button, lays the code out the standard way:

```rust
// before
fn  wrap(c:Cell)->Cell{
return Cell((c.x+COLS)%COLS,
(c.y+ROWS)%ROWS);
}

// after
fn wrap(c: Cell) -> Cell {
  return Cell((c.x + COLS) % COLS,
              (c.y + ROWS) % ROWS);
}
```

Each level of brackets indents two spaces, and so does a line that carries on the statement above. Lines inside a `(`
or `[` with something after it on its line line up with that something. Operators get a space on each side, and commas
and colons a space after. Your comments stay, and so do your line breaks. Comments after code that were lined up stay
lined up, and runs of blank lines become one. It's one undo step, and the caret stays at the token it was on. Code
that doesn't parse is left alone, and the tip says what's in the way. `kiln fmt` does the same to files, and `kiln fmt
--check` lists the ones that aren't formatted yet, for a CI step. All the examples are formatted.

## A taste

```rust
// Every pixel adds up a few sine waves; the sum picks a color.
fn frame(t: float) {
  for y in 0..HEIGHT {
    for x in 0..WIDTH {
      let u = x as float / 38.0;
      let v = y as float / 38.0;
      let s = sin(u + t) + sin((v + t) * 0.7) + sin((u + v + t * 0.6) * 0.8);
      pixel(x, y, hsv(s * 0.15 + t * 0.05, 0.8, 1.0));
    }
  }
}
```

`main()` runs once; `frame(t)` runs every animation frame. Programs draw into a 320×240 framebuffer
(colors are `0xRRGGBB`), read the mouse and keyboard, and `print()` to a console.

## The language

```rust
const N = 64;                     // compile-time constant (folded away)
var grid: [int; N * N];           // arrays are global, zeroed, bounds-checked; functions take slices of them
let palette = [0x000000, 0xff8800, 0xffffff];
var score = 0;                    // mutable global

fn clamp01(x: float) -> float {
  return x < 0.0 ? 0.0 : (x > 1.0 ? 1.0 : x);
}

fn main() {
  let name = "kiln";              // immutable, type inferred (str)
  var total = 0;                  // mutable
  for i in 0..len(name) { total += name[i]; }    // strings index to bytes
  for i in 1..=10 { if i % 2 == 0 { continue; } total += i; }
  while total > 100 { total /= 2; }
  print("total:", total, "half:", total as float / 2.0);
}
```

- **Types:** `int` (i32), `float` (f64), `bool`, `str` (in `"quotes"`, or in `` `backticks` `` as written, over
  several lines if need be), structs, enums, SIMD vectors, [sprites](#sprites), [tunes](#tunes), [tilemaps](#tilemaps), fixed-size global arrays of any of
  those except `str`, [slices](#slices) of those arrays, and [functions](#function-values) like `fn(float) -> float`.
- **No silent conversions.** `int + float` is an error that suggests `as float`. One concession for
  comfort: integer *literals* (and untyped integer constants) adapt to float context, so `x * 2` works when `x` is a float.
- **`let` is immutable, `var` is mutable.** Assigning to a `let` is a compile error with a fix-it hint.
- **Control flow:** `if`/`else if`/`else`, `while`, `for i in a..b` and `a..=b`, `for x in array_or_slice`, `break`,
  `continue`, `return`, `match`, and `cond ? a : b`. A loop can have a label, so `break` and `continue` can leave or
  go on with an outer one from inside another: `outer: for y in 0..H { for x in 0..W { if hit(x, y) { break outer; } } }`.
  A label the loops around don't have is an error (with "did you mean"), and so is giving a loop the label of one it's
  inside.
- **Operators:** the usual arithmetic, comparison and logical operators (short-circuiting), plus `& | ^ ~ << >> >>>` and
  compound assignment. Bitwise operators bind tighter than comparisons, so `x & 1 == 1` means what it looks like.
- **Built-ins** compile to single wasm instructions where possible (`sqrt`, `floor`, `min`, `abs`, `select`, ...);
  transcendental functions (`sin`, `pow`, ...) are imported from the host.
- **The standard prelude is written in Kiln** ([`src/prelude.js`](src/prelude.js)): `pixel`, `rect`, `circle`, Bresenham
  `line`, `hsv`, `blend`, a 3×5 bitmap font for `text` and `number`, integer `hash`, value `noise` and `fbm`.
  It's compiled together with your program, and whatever you don't use is stripped.

### Structs

```rust
struct Vec2 { x: float, y: float }
struct Ball { pos: Vec2, vel: Vec2, color: int }

const GRAVITY = Vec2(0.0, 260.0);   // constructed like a call, folded at compile time
var balls: [Ball; 100];             // arrays of structs

fn length(v: Vec2) -> float { return sqrt(v.x * v.x + v.y * v.y); }

fn step(dt: float) {
  for i in 0..len(balls) {
    var b = balls[i];               // structs are values: this is a copy
    b.vel += GRAVITY * dt;          // component-wise math
    b.pos += b.vel * dt;
    if b.pos.y > 239.0 { b.vel.y *= -0.8; }
    balls[i] = b;                   // write it back
  }
}
```

- Structs are **values**, like numbers: assigning or passing one copies it. There are no pointers and no heap.
- Structs whose fields are all floats (or all ints) get **component-wise** `+ - * / %`, with each other or with a
  single number on either side, GLSL-style. Any struct supports `==` and `!=`.
- `print(v)` shows a struct the way you'd construct it: `Ball(Vec2(1.0, 2.0), Vec2(0.0, 0.0), 16746496)`.

Under the hood, a struct is **flattened into its scalar fields**. A `Vec2` local is two wasm locals, a `Vec2` parameter
is two wasm parameters, and a function returning one uses wasm's multi-value returns. So vector math costs exactly what
the scalar version would. This function:

```rust
export fn add(a: Vec2, b: Vec2) -> Vec2 { return a + b; }
```

compiles to two additions, with no memory traffic and no temporaries:

```wasm
(func $add (export "add") (param $a.x f64) (param $a.y f64) (param $b.x f64) (param $b.y f64) (result f64 f64)
  local.get $a.x
  local.get $b.x
  f64.add
  local.get $a.y
  local.get $b.y
  f64.add
  return
)
```

Arrays of structs are laid out in linear memory with natural alignment, and `balls[i].vel.y` compiles to one bounds
check plus a single `f64.load` at a constant offset.

### Methods

```rust
impl Vec2 {
  fn zero() -> Vec2 { return Vec2(0.0, 0.0); }        // static: Vec2.zero()
  fn dot(self, o: Vec2) -> float { return self.x * o.x + self.y * o.y; }
  fn length(self) -> float { return sqrt(self.dot(self)); }
  fn normalize(self) -> Vec2 { return self / self.length(); }
}

impl Ball {
  fn update(var self, dt: float) {                    // changes the ball it's called on
    self.vel += GRAVITY * dt;
    self.pos += self.vel * dt;
  }
}

balls[i].update(dt);
let speed = balls[i].vel.length();
```

- Methods live in `impl` blocks and are namespaced per struct, so a `Vec2` and a `Vec3` can each have `length()`.
- `self` is a copy, so calling `v.length()` can never change `v`. Writing to a plain `self` is a compile error that
  suggests `var self`.
- A **`var self`** method changes the value it's called on. It works on variables, array elements and fields of
  either; calling one on a temporary or an immutable value is an error. A method without `self` is called on the type:
  `Vec2.zero()`.

A method is an ordinary function named `Type.method` with `self`'s fields as its first parameters. A `var self` method is
*copy-in/copy-out*: it returns the updated receiver as extra results (wasm multi-value again), and the caller stores them
back where the receiver came from:

```wasm
(func $Ball.update (param $self.pos.x f64) (param $self.pos.y f64) (param $self.vel.x f64) (param $self.vel.y f64)
                   (param $self.color i32) (param $dt f64) (result f64 f64 f64 f64 i32)
```

The ray marcher's vector math and the particle fountain's update loop use methods; both render byte-for-byte the same
images as before, at the same speed.

### Operator methods

```rust
struct Complex { re: float, im: float }

impl Complex {
  // (a + bi)(c + di) = (ac - bd) + (ad + bc)i
  fn *(self, o: Complex) -> Complex {
    return Complex(self.re * o.re - self.im * o.im, self.re * o.im + self.im * o.re);
  }
  fn abs2(self) -> float { return self.re * self.re + self.im * self.im; }
}

while i < max_iter && z.abs2() < 256.0 {
  z = z * z + c;        // your *, then the built-in component-wise +
  i += 1;
}
```

- Define `+ - * / % == != < <= > >=` inside an `impl`, and unary `-` as `fn -(self)`.
- Operators **overload by operand type**, and the struct can be on either side: `fn *(self, k: float)` handles `z * 2.0`
  and `fn *(k: float, z: Complex)` handles `2.0 * z`. An int literal is accepted where a float operand is expected.
- **Derived comparisons:** `!=` comes from `==`, and `>`, `<=`, `>=` from `<`. Operands are still evaluated left to
  right, and an operator you define yourself always wins over a derived one.
- Anything you don't define keeps the **built-in behavior** (component-wise math, structural `==`), so `Complex` above
  gets `+` and `-` for free. Compound assignment (`z *= w`) uses your operator too.
- The checker requires exactly one or two operands, a struct of the impl's type on one side, `bool` from comparisons,
  and no `var self`. Using an operator a struct has no built-in version of (like `<`, or `+` on a struct with a `str`
  field) gets a hint showing the method to write.

An operator is a method named `Type.op<symbol>`, so `z * w` is a call to `$Complex.op*` (overloads get a `_2`, `_3`
suffix). User operators run at run time, so they can't appear in a `const`.

To keep operators as cheap as the math they replace, codegen **inlines** small functions: any function, method or
operator whose body is a single `return <expr>;` of at most 48 nodes is expanded in place, up to 4 levels deep and at
most 1000 inlined nodes per function. Arguments are evaluated once, left to right, into locals (a variable argument is
used in place), and a function inlined at every call site is left out of the module. This function:

```rust
export fn step(z: Complex, c: Complex) -> Complex { return z * z + c; }
```

compiles to the complex multiplication pasted in place, then the component-wise `+`, with no call:

```wasm
(func $step (export "step") (param $z.re f64) (param $z.im f64) (param $c.re f64) (param $c.im f64) (result f64 f64)
  (local $t.4 f64) (local $t.5 f64)
  ;; inlined Complex.op*
  local.get $z.re
  local.get $z.re
  f64.mul
  local.get $z.im
  local.get $z.im
  f64.mul
  f64.sub
  local.get $z.re
  local.get $z.im
  f64.mul
  local.get $z.im
  local.get $z.re
  f64.mul
  f64.add
  local.set $t.5
  local.tee $t.4
  local.get $c.re
  f64.add
  local.get $t.5
  local.get $c.im
  f64.add
  return
)
```

Written this way with plain `float`s, the Mandelbrot example rendered exactly the same pixels as the hand-written
scalar loop it replaced, within about 8% of its speed. (It now uses SIMD; see below.) Inlining also makes the ray
marcher 19% faster. `compile(src, { inline: false })`
turns it off; the tests check that every example prints, draws and plays exactly the same either way.

### Enums and match

```rust
enum Shape {
  Circle(center: Vec2, radius: float),
  Rect(min: Vec2, max: Vec2),
  Empty,
}
enum Dir { Up, Down, Left, Right }

fn area(s: Shape) -> float {
  return match s {
    Circle(_, r) => PI * r * r,             // bind the fields you need, skip the rest with _
    Rect(a, b) => (b.x - a.x) * (b.y - a.y),
    Empty => 0.0,
  };
}

match key {
  0 => reset();
  1..=9 => pick(key);                       // ranges: 1..=9 includes 9, 0..10 doesn't include 10
  KEY_UP | KEY_DOWN => { scroll(key); }     // alternatives and constants
  n if n < 0 => return;                     // a name binds the whole value; `if` adds a guard
  _ => {}                                   // anything else
}
```

- A variant is made like `Shape.Circle(Vec2(0.0, 0.0), 2.0)` or `Dir.Up`, and **prints the same way**. `==` and `!=`
  compare the variant and its fields. An enum whose variants carry no fields converts to its index with `as int`.
- `match` works on **enums, ints, bools and structs**, as a statement (each arm runs a block or one statement) or as
  an expression (each arm gives a value, and an int arm next to a float arm becomes a float).
- Patterns: a variant with a pattern for each field (`Circle(c, r)`, `Circle(c, ..)`, or a bare `Circle` for any
  circle), numbers, ranges (`1..=9`, `0..10`, and open ones like `..=-1` and `10..`), constants, `true`/`false`, `_`,
  a name, `name @ pattern`, alternatives with `|`, and a guard after `if`. Fields take patterns too: see below.
- **The checker makes sure every value is handled** and that no arm comes too late to ever run, and says what's missing:

  ```
  error: this match doesn't handle Shape.Rect and Shape.Empty
    = help: add Rect(..) => ..., Empty => ..., or _ => ... for everything else
  ```

  Arms with a guard don't count towards handling a value, since the guard may be false. A function whose last
  statement is a match that returns in every arm returns on every path.
- Enums can have methods (`var self` too, for state machines) and operators. They can be locals, parameters, return
  values, struct fields, globals, constants and array elements. A zeroed enum holds its first variant with zero fields.
  An enum can't contain itself, because there is no heap.

#### Patterns inside fields

A field's pattern can be anything a match takes, so a pattern can look as deep into a value as it likes:

```rust
enum Cmd { Move(dir: Dir, steps: int), Turn(Dir), Wait(int), Stop }
struct P { x: int, y: int }

fn say(c: Cmd) -> str {
  return match c {
    Move(Up | Down, 0) => "still",           // a variant of the field's enum; | inside a field
    Move(Up, n @ 1..=3) => "up a bit",       // name @ pattern binds what the pattern matched
    Move(Down, ..=-1) => "down, backwards",  // open ranges
    Move(d, _) => "moving",
    Turn(Left) | Wait(0) | Stop => "nothing much",
    Turn(_) | Wait(_) => "busy",
  };
}

match p {                                    // structs match by their fields, in order
  P(0, 0) => print("origin");
  P(0, _) | P(_, 0) => print("on an axis");
  P(x, y) => print(x, y);
}
```

- In an enum field, a capitalized name must be one of the enum's variants (`Move(Lfet, _)` is an error that suggests
  `Left`); a lower-case one binds the field. Floats, strings and vectors can't be compared in a pattern: bind them and
  test them in a guard.
- **The checker sees through fields.** It lists every value no arm handles, as patterns you can paste in:

  ```
  error: this match doesn't handle Cmd.Move(Down, ..=-1), Cmd.Move(Left, _), Cmd.Move(Right, _) and Cmd.Wait(..)
    = help: add Move(Down, ..=-1) => ..., Move(Left, _) => ..., Move(Right, _) => ..., ..., or _ => ... for everything else
  ```

  An arm that only handles values the arms above it already handle is an error, as before.
- A match whose patterns look inside fields tests the fields after the tag, with comparisons and-ed and or-ed
  together without branches, and falls through to the next arm when they differ, like a guard. A match whose patterns
  don't still compiles to one jump table; the examples compile to the same bytes as before nested patterns existed.

An enum is flattened like a struct: a **tag** says which variant it is, followed by **slots** the variants share.
Each variant puts its fields' leaves into slots of their types, so `Shape` needs four floats, not seven. Its
`Circle.center.x` and `Rect.min.x` are the same slot, and so are `radius` and `max.x`. A slot a variant doesn't use
holds zero, which is what lets `==` compare two shapes slot by slot, and makes `s == Shape.Empty` one `i32.eq` on the tag.

A match without guards compiles to **one `br_table`** that jumps straight to the arm. A field you bind is just the slot
it lives in, so binding costs nothing:

```wasm
(func $area (export "area") (param $s.tag i32) (param $s.center.x/min.x f64) (param $s.center.y/min.y f64)
                            (param $s.radius/max.x f64) (param $s.max.y f64) (result f64)
  block (result f64)
    block
      block
        block
          local.get $s.tag
          br_table 0 1 2 2  ;; Circle Rect Empty
        end
        ;; 10: Circle(_, r) => PI * r * r,
        f64.const 3.141592653589793
        local.get $s.radius/max.x
        f64.mul
        local.get $s.radius/max.x
        f64.mul
        br 2
      end
      ;; 11: Rect(a, b) => (b.x - a.x) * (b.y - a.y),
      local.get $s.radius/max.x
      local.get $s.center.x/min.x
      f64.sub
      local.get $s.max.y
      local.get $s.center.y/min.y
      f64.sub
      f64.mul
      br 1
    end
    ;; 12: Empty => 0.0,
    f64.const 0
  end
  return
)
```

A match on ints uses a table too when its values span at most 256 (the values outside it go to the arm for everything
else). Sparse
values and guards compile to tests, one arm after another, and a range test is a single unsigned comparison. The value
being matched is evaluated once. A local variable is read in place, unless an arm assigns to it; then the leaves the
arms read are copied first, so bindings keep the values they matched. The [sand](examples/sand.kiln) example is a
falling-sand world of 17,600 cells, each an `enum Cell { Air, Wall, Sand, Water, Plant, Fire(life: int), Smoke(life: int) }`,
and its whole physics is a match on the cell.

### Slices

Arrays are global, but functions can still work on them: a **slice** `[T]` is a view of part of an array, and a `var`
array used as a value is a slice of all of it.

```rust
var heights: [int; 320];

fn sum(xs: [int]) -> int {
  var t = 0;
  for x in xs { t += x; }                 // for-each works on arrays and slices
  return t;
}

fn smooth(xs: [int]) {
  for i in 1..len(xs) - 1 {
    xs[i] = (xs[i - 1] + 2 * xs[i] + xs[i + 1]) / 4;   // writes go to the array
  }
}

fn main() {
  smooth(heights[100..200]);              // also heights[a..=b], heights[a..] and heights[..b]
  print(sum(heights), sum(heights[..10]), len(heights[5..]));
}
```

- A slice is two wasm values, a pointer and a length (`$xs.ptr` and `$xs.len`), so passing or returning one costs
  nothing. Slices can be locals, parameters, return values, struct and enum fields, globals and array elements. A
  global slice starts out empty.
- Reading or writing `xs[i]` is bounds-checked, and so is slicing:
  `can't slice 2..9 out of 'xs', which has 5 elements (line 12)`. Constant bounds on an array are checked when you
  compile, so `heights[100..200]` is just two constants, and `for i in 0..len(xs) { xs[i] }` needs no check at all
  (see [How it works](#how-it-works)).
- `for x in xs` evaluates `xs` once and reads each element when it gets to it, so it sees writes to elements ahead of
  it. A slice in a local variable is walked in place. `x` is read-only, as in a range loop.
- A struct can hold a slice of itself, so a tree fits in an array: `struct Node { val: int, kids: [Node] }`.
- Only `var` arrays become slices, because a slice can write. A `let` array can still be walked with `for x in` and
  measured with `len`.
- Slices have no `==` and can't be printed whole; compare or print their elements. Since arrays never move or go away,
  a slice can't dangle.

The [quicksort](examples/sort.kiln) example sorts one comparison per step, from a stack of jobs that each hold a slice of
the bars still to sort; finishing a partition pushes the two slices on either side of the pivot.

### Function values

A top-level function named without calling it is a value, and so is a function written where a value goes, with no
name: `fn(t: float) -> float { return t * t; }`. Its type is its signature, written `fn(int, int) -> bool`, or just
`fn(Vec2)` when it returns nothing. Function values can be stored, passed, returned, compared and called.

```rust
fn quad(t: float) -> float { return t * t; }
fn cubic(t: float) -> float { return t * t * t; }

// takes a function and calls it
fn ease_out(f: fn(float) -> float, t: float) -> float { return 1.0 - f(1.0 - t); }

struct Curve { name: str, f: fn(float) -> float }
var curves = [Curve("QUAD", quad), Curve("CUBIC", cubic)];
var shape = ease_out;                    // fn(fn(float) -> float, float) -> float
var smooth = fn(t: float) -> float { return t * t * (3.0 - 2.0 * t); };

fn frame(t: float) {
  for c in curves {
    let y = shape(c.f, fract(t));        // call it like any function
    let same = c.f == quad;              // compare with == and !=
  }
  let back = ease_out(fn(t: float) -> float { return t * t * t; }, 0.5);
}
```

- **They can live anywhere a value can:** locals, parameters, return values, struct fields, enum variants, globals,
  array elements and slices. `x.f(1)` calls a struct field `f` that holds a function, unless the struct has a method
  called `f`. Any expression that gives a function can be called, as in `ops[i](x)` or `pick(n)(x)`.
- **A function value is one `i32`:** the function's position in the module's table. Only functions used as values
  go in the table, and the call is a `call_indirect`:

  ```wasm
  (table 3 funcref)
  (elem (i32.const 1) $quad $cubic)
  ...
  i32.const 2  ;; cubic
  ```

- **Position 0 is "no function."** A function variable that was never set holds it, and calling it traps with the
  name you called: `called 'shape', which holds no function (line 12)`.
- **A call through a constant is a plain call.** With `const EASE = quad;`, `EASE(t)` compiles to `call $quad` and can be
  inlined.
- **A function written as a value is a top-level function with a made-up name.** It's named after where it's
  written: `main#fn1` is the first one in `main`, `Ball.update#fn2` the second in a method, and `smooth#fn1` the one
  in `smooth`'s initializer. The State tab and the profiler show that name. It doesn't change when other code does,
  so after a live edit a global that holds one still does, and runs its new body.
- **There are no closures.** A function written inside another can't use that function's locals, `self` or type
  parameters, and the error says which one it tried:

  ```
  error: 'k' is a local of the function this one is written in, and Kiln has no closures
    hint: pass it in as a parameter, or keep it in a global
  ```

  Built-ins like `sqrt` and methods aren't values, and the error shows a one-line wrapper to write instead. Function
  values can't be printed or converted with `as`, and exported functions can't take or return them, since JavaScript
  would pass plain numbers.

The [easing](examples/easing.kiln) example keeps nine easing curves in an array of structs and plots them all with one
loop. `shape` is a function that takes a curve, and **SPACE** switches it between easing in, out, and both. You can also
switch it from the State tab while it runs.

### Generics

Structs, enums and functions can take type parameters in angle brackets. An `impl<T>` adds methods to every
version of a generic type.

```rust
enum Option<T> { None, Some(T) }
struct Ring<T> { items: [T], start: int, n: int }

impl<T> Ring<T> {
  fn over(items: [T]) -> Ring<T> { return Ring(items, 0, 0); }
  fn at(self, i: int) -> T { return self.items[(self.start + i) % len(self.items)]; }
  fn pop_front(var self) -> Option<T> { ... }
}

// for a ring of any type, == compares
fn find<T>(r: Ring<T>, x: T) -> Option<int> {
  for i in 0..r.n { if r.at(i) == x { return Option.Some(i); } }
  return Option.None;
}

var cells: [Cell; 704];
var body: Ring<Cell>;

fn main() {
  body = Ring.over(cells);                  // T is Cell, from the array
  let hit = find(body, Cell(3, 4));         // find<Cell>
  let none: Option<float> = Option.None;    // T is float, from the variable's type
  let one = Option<int>.Some(1);            // or give the types yourself
}
```

- **Types come from the values.** `Box(5)` is a `Box<int>` and `first(xs)` with `xs: [float]` calls `first<float>`.
  What the values leave open, like the `T` of `Option.None`, comes from the type the result should have: the
  variable's type, the function's return type, the parameter it's passed to, or the other side of `==`. Otherwise
  you write the types out, as in `Option<int>.None` or `zero<float>()`. When the values disagree, float beats int:
  `max_of(1, 2.5)` calls `max_of<float>`, and the `1` becomes `1.0`, as int literals do wherever a float is wanted.
- **Each set of types gets its own copy.** The compiler makes an instance for every set of types the program uses,
  like `Ring<Cell>` and `Ring<Dir>`, with its own layout, methods and machine code, and checks and compiles it like
  code written by hand (C++ and Rust do the same; it's called monomorphization). So generic code costs nothing at run
  time and can do anything the types allow: `==` on any `T`, `+` and `>` on numbers, `var s: T;` for a zero. In the
  WebAssembly tab instances have their own names, like `$find<Cell>` and `$Ring<Dir>.pop_front`, and the State tab
  and `print` show them the same way: `Option<int>.Some(3)`.
- **Patterns use the plain name.** `match o { Some(Box(v)) => ..., None => ... }` matches an `Option<Box<int>>`, and
  `Option.Some(...)` works too.
- **A generic is checked where it's used.** Its type annotations are checked right away, but a body is checked once
  for each instance, so a mistake shows up when something calls it, naming the instance: `can't apply '+' to int and
  bool (in add<int>)`. Each mistake is reported once, however many instances find it.
- **Limits.** Type parameters can't be constrained (there are no traits): an instance whose types don't support an
  operation is an error inside that instance. Methods can't add type parameters of their own, an `impl` must cover
  every version of its type (`impl<T> Box<T>`, not `impl Box<int>`), and generic functions can't be used as values,
  exported, or be `main`, `frame` or `audio`. A generic used with more than 64 sets of types is an error, which catches
  a function that calls itself with a bigger type each time.

The [snake](examples/snake.kiln) example uses one `Ring<T>` for the snake's body and for the turns you type ahead,
`Option<Cell>` for the food and `Option<int>` for the best score. Five instances end up as functions in the module
(`Ring<Cell>.push_front`, `Ring<Cell>.pop_back`, `Ring<Dir>.push_back`, `Ring<Dir>.pop_front` and `find<Cell>`); small
ones like `at` and `unwrap_or` are inlined, and methods nothing calls are left out.

### Tuples

A tuple groups a few values without declaring a struct: `(3, 2.5)` is an `(int, float)`. Functions return several
values that way, and `let` takes them apart again.

```rust
fn divmod(a: int, b: int) -> (int, int) { return (a / b, a % b); }

fn main() {
  let (q, r) = divmod(17, 5);           // 3 2
  let pair = divmod(9, 4);
  print(pair, pair.0, pair.1);          // (2, 1) 2 1

  var x = 1;
  var y = 2;
  (x, y) = (y, x);                      // swap: the right side is worked out first

  let ((a, _), ok) = ((1, 2), true);    // nested, and _ skips an element
  let (w, h): (float, float) = (4, 3);  // the annotation makes the ints floats

  let msg = match (x > y, r) {          // match on several values at once
    (true, 0) => "bigger, even",
    (true, _) => "bigger",
    (false, ..) => "not bigger",
  };
}
```

- **Tuples are values like structs.** They go in variables, arrays (`[(int, int); 8]`), struct fields, enum payloads,
  generics (`Option<(int, int)>`), function types and constants; `==` and `!=` compare them element by element, and
  `t.0 = 5` changes one element of a `var`. An exported function returning a tuple gives JavaScript an array.
- **Taking a tuple apart** works in `let` and `var`, at the top level too (`var (score, lives) = (0, 3);`), and in
  assignments to any places: `(p.x, arr[i]) = (arr[i], p.x)`. Patterns in `match` take tuples apart the same way and
  are checked for missing cases like any other pattern.
- **They cost nothing.** A tuple lives in locals, one per element, like a struct; `let (a, b) = f()` gives `a` and `b`
  the locals `f`'s result arrived in, without copying, and a swap is a few `local.get`s and `local.set`s.
- **No one-element tuples.** `(x)` is just `x` in parentheses, so a tuple has at least two elements, and there's no
  `()`; a function that returns nothing leaves out `->`.

The [snake](examples/snake.kiln) example turns a direction into a step with `let (dx, dy) = delta(d);`.

### Patterns in if, while, let and for

Patterns aren't only for `match`. When one case matters, `if let` tests for it, `while let` loops while it holds,
and `let ... else` leaves when it doesn't:

```rust
if let Some(b) = best { number(294, 7, b, WHITE); }

// take the next turn typed ahead, skipping any that would go back into the neck
while let Some(d) = turns.pop_front() {
  if !reverses(d, heading) { heading = d; break; }
}

fn blocked(c: Cell) -> bool {
  let Some(i) = find(body, c) else { return false; };   // i exists from here on
  return i < body.count() - 1;
}

let Vec2(x, y) = v;              // a pattern that always matches needs no else
for (name, score) in table { }   // and loops take tuples apart

// lets and conditions chain with &&: each part can use the names before it
if let Some(c) = food && let Some(i) = find(body, c) && i > 0 { print("food under the body at", i); }
while let Some(d) = turns.pop_front() && d != heading { heading = d; }
```

- **They are matches.** `if let P = v { A } else { B }` is `match v { P => { A }, _ => { B } }`, and `while let` is a
  `while true` around a match whose other arm is `break`. So any pattern works, including nested ones, ranges and
  `|`, and they compile to the same code as the match would.
- **Chains are matches too.** A condition after a `let` is that arm's guard, so `if let Some(x) = o && x > 3 { A }
  else { B }` is `match o { Some(x) if x > 3 => { A }, _ => { B } }`. More lets nest one match in another. With an
  `else`, a hidden flag records whether `A` ran, so `B` is compiled once and only sees the names from outside the
  chain, never the pattern's. A condition can also come first (`if ready && let Some(x) = o`). `||` can't join a
  chain, since then it's unclear which names exist; put that part in parentheses.
- **`let ... else`** binds the pattern's names for the rest of the block. Its `else` must leave with `return`,
  `break` or `continue`, since the code after it needs those names. Without `else` the pattern must always match,
  like a struct's (`let Vec2(x, y) = v;`); otherwise the error says which values it misses.
- **Mistakes are caught**: a pattern that always matches in `if let` (use `let`), in `while let` (the loop would never
  stop) or with an `else` that can never run.

Snake uses all three: `if let` to draw the food and the best score, `while let` for the turns you type ahead, and
`let ... else` to look for the snake's body in a cell.

### SIMD vectors

```rust
let v = f32x4(1.0, 2.0, 3.0, 4.0);   // four 32-bit floats in one 128-bit value
let w = v * 2.0 + v;                 // lane by lane; a scalar fills all four lanes
let m = w > 5.0;                     // a boolx4 mask: one bool per lane
let r = select(m, w, 0.0);           // f32x4(0.0, 6.0, 9.0, 12.0)
if any(m) { print(r.y); }            // lanes are .x .y .z .w
```

- **`f32x4`** holds four 32-bit floats and supports `+ - * / %` and comparisons. **`i32x4`** holds four ints and supports
  `+ - *`, comparisons, `& | ^ ~` and shifts by an int. It has no `/`, because WebAssembly SIMD has no integer
  division, and the checker says so.
- **`f64x2`** holds two 64-bit floats, with the same operations as `f32x4` but full double precision.
- **Comparisons give a mask:** `boolx4` for four-lane vectors, `boolx2` for `f64x2`. Combine masks with `& | ^ !`, test
  them with `any(m)`/`all(m)`, choose lane by lane with `select(m, a, b)`, and count with `m as i32x4` (or
  `m as f64x2`), which gives 1 or 0 per lane. Using a mask as an `if` condition is an error that points to
  `any`/`all`.
- **Lanes** are `.x .y .z .w` (`.x .y` for two-lane types), for reading and writing, wherever the vector lives. An
  `f32x4` lane reads as an ordinary (64-bit) `float`.
- **A scalar next to a vector** fills every lane. Int literals adapt to `f32x4` and `f64x2` like they do to `float`,
  and everything else needs an explicit `as`.
- **Lane-wise builtins:** `sqrt floor ceil trunc round abs min max clamp`. `as` converts between vector types with the
  same number of lanes: `f32x4`, `i32x4` and `boolx4`, or `f64x2` and `boolx2`.
- **Bit-casts:** `to_bits(v)` reads an `f32x4`'s IEEE 754 bit patterns as an `i32x4`, and `from_bits(i)` turns them
  back. A `v128` is just 128 bits, so both compile to no instructions at all.
- **Vectors are values:** locals, parameters, return values, struct fields, globals, array elements and constants (folded
  at compile time, with f32 rounding for `f32x4`). A struct whose fields are all `f32x4` (or all `f64x2`) gets
  component-wise math and operators, like any other struct.

Each vector is a single wasm `v128` value, so `a * b + c` on four pixels compiles to two instructions. The
[`julia`](examples/julia.kiln) example shades four pixels per loop iteration. Its `C4` struct holds four complex
numbers, so the inner loop still reads like the math:

```rust
for i in 0..MAX_ITER {
  let inside = z.abs2() < 256.0;      // which lanes haven't escaped
  if !any(inside) { break; }
  n += inside as i32x4;               // count only those
  let next = z * z + c;
  z = C4(select(inside, next.re, z.re), select(inside, next.im, z.im));
}
```

```wasm
;; inlined C4.abs2
local.get $z.re
local.get $z.re
f32x4.mul
local.get $z.im
local.get $z.im
f32x4.mul
f32x4.add
v128.const f32x4 256 256 256 256
f32x4.lt
local.tee $inside
v128.any_true
```

The coloring is four-wide too. Smooth coloring needs `log2(ln|z|)` for every pixel, and WebAssembly SIMD has no
logarithm, so the example builds one from the float format. `to_bits` reads the exponent straight out of bits 23–30,
and a short series handles the mantissa:

```rust
fn log2v(x: f32x4) -> f32x4 {
  let bits = to_bits(x);
  let e = ((bits >> 23) & 255) - 127;
  let m = from_bits((bits & 0x7fffff) | 0x3f800000);   // same mantissa, exponent 0
  let s = (m - 1.0) / (m + 1.0);                       // log2(m) = 2/ln(2) * atanh(s)
  let s2 = s * s;
  return e as f32x4 + s * (2.8853901 + s2 * (0.9617967 + s2 * (0.5770780 + s2 * 0.4121986)));
}
```

Its error is under 2e-5, far finer than one palette step; a test keeps it under 3e-5. Only the palette lookups
and the pixel writes are still one lane at a time.

Compared with the same program written with `float`s one pixel at a time (which calls JavaScript's `log` twice per
pixel), it renders the same image (no pixel differs by more than 8/255) and runs a whole frame **about 2.3× faster**
(2.15–2.5× across the animation, in Node 22). Before the coloring went four-wide, it was 1.5×. The iteration loop
alone is 1.7–2× faster. It doesn't reach 4×, because every iteration also pays for the mask, and a group of four
keeps going until its slowest pixel escapes.

**Two lanes in double precision.** The [`mandelbrot`](examples/mandelbrot.kiln) example zooms up to 640,000× into the set.
By the end, neighboring pixels are about 2e-8 apart, less than an f32 can resolve near the zoom's center (its
spacing there is 6e-8). So the example uses `f64x2`: a `C2` struct with the same `*` operator and the same masked
loop, two pixels at a time. The cost of the masks shows more with two lanes than with four. Measured across the zoom
against the scalar `float` version:

| version | speed | pixels |
|---|---|---|
| scalar `float`, one pixel at a time | 1× | the reference |
| `f64x2`, two at a time (the example) | **1.17×** (1.10–1.24×) | identical, in every frame |
| `f32x4`, four at a time | 1.70× | from 25 s of zoom on, 19–44% are off by more than 24/255 |

There is no scalar `f32` type: on current CPUs, scalar f32 and f64 add and multiply run at the same speed, so the gain
comes from the lanes. Lanes are always named, never indexed with a variable.

### Sprites

`sprite(...)` turns pixel art written in the code into a `Sprite`, while compiling. Each character is a pixel: `0`-`9`
and `a`-`f` pick one of 16 colors and `.` is see-through. The text goes in backticks, which can span lines, and the
spaces around each row are ignored, so the rows can be indented with the code.

```rust
let FOX = sprite(`
  ...........6..6.
  ..........66.66.
  ..........666666
  .33.......666066
  3366......666660
  .366666666666633
  ..666666666663..
  ..66666666666...
  ..6.6......6.6..
  ..4.4......4.4..
`);
let HEART = sprite(`
  .1.1.
  11111
  .111.
  ..1..
`, [0xffffff, 0xe03050]);         // a palette of its own: 0 is white, 1 is red

fn frame(t: float) {
  clear(0x7cc4f0);
  FOX.draw(20, 100);                // its top-left corner at (20, 100)
  FOX.draw_flipped(80, 100);        // facing the other way
  FOX.draw_scaled(140, 80, 2);      // twice the size; draw_scaled_flipped mirrors it too
  FOX.draw_color(220, 100, 0x000000);   // its shape in one color: a shadow, or a flash when hit
  if HEART.pixel(1, 0) >= 0 { ... } // the color of a pixel, or -1 where it has none
}
```

- **The palette** has 16 colors: 0 black, 1 dark gray, 2 gray, 3 white, 4 brown, 5 red, 6 orange, 7 yellow, 8 dark
  green, 9 green, a dark blue, b blue, c sky blue, d purple, e pink and f peach. A sprite can have its own instead:
  a list of up to 16 colors after the pixels, or the name of a `let` array of them.
- **A sprite is a constant.** `Sprite` is a struct in the prelude, `Sprite(w, h, at)`: its size, and where its colors
  start in an array that holds every sprite of the program, one int per pixel (`-1` for none). So `FOX.w` and
  `FOX.h` are its size, sprites can go in variables, arrays and fields (`let frames = [WALK_1, WALK_2];`), and the
  same picture written twice is kept once. Drawing clips at the edges of the screen.
- **Mistakes point at the pixel:** `'x' isn't a pixel`, `row 3 of this sprite is 7 pixels wide, but row 1 is 8`, or
  `'4' is past the end of this sprite's palette, which has 2 colors`.

The [meadow](examples/meadow.kiln) example has a fox with two frames of walking, butterflies with two of flapping,
flowers and clouds, all written this way.

### Tunes

`tune(...)` turns music written in the code into a `Tune`, while compiling. Each line is a voice, and the voices play
together. Each word is a step of half a beat:

- **a note:** `C4` is middle C, `C#4` or `Db4` the black key above it, `A4` 440 Hz;
- **a rest:** `.`;
- **a hold:** `-` holds the note before one more step.

`|` marks a bar and is skipped. A line can start with the wave its voice plays: `square:` (the default), `triangle:`,
`saw:`, `sine:` or `noise:`, where a note is how bright the noise is (`G3` thumps, `C8` hisses). The second argument
is the tempo in beats a minute (120 if left out), so 8 steps make a bar of 4/4.

```rust
let VERSE = tune(`
  square:   A4 C5 E5 C5 | F4 A4 C5 A4 | G4 C5 E5 D5 | B4 -  G4 -
  triangle: A2 -  -  -  | F2 -  -  -  | C3 -  -  -  | G2 -  D3 -
  noise:    G3 C8 G6 C8 | G3 C8 G6 C8 | G3 C8 G6 C8 | G3 C8 G6 G6
`, 132);
let WIN = tune(`C5 E5 G5 C6 -  -`, 240);

var won_at = -1.0;

fn frame(t: float) {
  VERSE.loop(0.0, 0.35);            // over and over from time 0, at volume 0.35
  if won_at >= 0.0 { WIN.play(won_at, 0.5); }   // once, from when you won
  let s = VERSE.step_at(0.0, t);    // the step playing now: 0 to 15
  let m = VERSE.note_at(1, s);      // the MIDI note voice 1 sounds there (held ones too), or -1
}
```

- **A tune plays a frame at a time.** Call `loop` or `play` every frame while it should be heard: each frame starts
  the notes due before the next frame, with `sound_at`. So the music stops when the calls do, it pauses with the
  program, and a live edit to the tune is heard at once. Parts follow each other without a gap: play this part and
  the next one's first notes, as the [music box](examples/musicbox.kiln) does with a verse and a bridge.
- **A tune is a constant**, like a sprite: `Tune(steps, voices, at, count, step)`, where its notes start in an array
  holding the notes of every tune, how many there are, and how many seconds a step lasts. `VERSE.seconds()` is its
  length.
- **Mistakes point at the word:** `'Q2' isn't a note`, `the note 'E' needs an octave`, or `voice 2 of this tune is 14
  steps long, but voice 1 is 16`.

### Tilemaps

`tilemap(...)` turns a level drawn in the code into a `Tilemap`, while compiling. Each character is a cell: `0` is
the first of its tiles, `1` the next, up to `z` for the 36th, and `.` is an empty cell. The tiles are sprites, all
one size: a list of them, or the name of a `let` array.

```rust
let TILES = [FLOOR, WALL, COIN];    // sprites, 8×8 each
let CAVE = tilemap(`
  1111111111
  1000020001
  1011110101
  1200000021
  1111111111
`, TILES);

fn frame(t: float) {
  CAVE.draw(0, 16);                 // its top-left corner at (0, 16): only the cells on the screen are drawn
  if CAVE.tile(cx, cy) == 2 {       // the tile in a cell: -1 where it's empty, or off the map
    CAVE.set(cx, cy, 0);            // change a cell: the coin is picked up
  }
  let under = CAVE.tile_at(px, py); // the tile under a point, in pixels from the map's corner
  if CAVE.count(2) == 0 { ... }     // how many cells hold tile 2
  CAVE.reset();                     // every cell back as the code has it: the level starts over
}
```

- **A map's cells can change; its size can't.** `Tilemap(w, h, tw, th, at, first_tile, tile_count)` is a constant
  like a sprite: its size in cells and its tiles' size in pixels, where its cells start in an array holding the cells
  of every map, and where its tiles start in another. The cells array is a `var`, so `set` changes the level while the
  program runs, and a copy of it as written lets `reset` put it back. A literal is one map wherever it's used, so a
  function that returns `tilemap(...)` returns the same one each time.
- **Mistakes point at the cell:** `'#' isn't a cell`, `'5' is past the end of this map's tiles, which has 3`,
  `row 4 of this map is 9 cells wide, but row 1 is 10`, or `a map's tiles are all one size, but tile 2 is 8×16 and
  tile 0 is 8×8`.

The [maze](examples/maze.kiln) example is a 39×27 maze with coins to pick up and a door that opens when they're all
gone, and a slime that finds its own way through it when the keys are left alone.

### Sound

```rust
beep(440.0, 0.2);                               // frequency in Hz, seconds
sound(WAVE_SQUARE, 988.0, 1976.0, 0.1, 0.3);    // wave, from Hz, to Hz, seconds, volume
sound(WAVE_NOISE, 2500.0, 70.0, 0.9, 1.0);      // noise sweeping down: an explosion
sound_at(t + 0.5, WAVE_TRIANGLE, note(60), note(60), 0.3, 0.5);   // middle C, half a second from now
```

Five waves (square, triangle, saw, sine and filtered noise), each with an exponential pitch slide and a short
attack-hold-fade envelope. That's enough for chiptune music and arcade effects. `note(n)` converts MIDI note
numbers to Hz.

Programs run in a Web Worker, which can't use Web Audio, so a sound call just records an *event* on the program's
clock (the same clock as `t` and `now()`). Events ride along with each frame's pixels, and the page schedules them on
the audio clock with a small fixed latency. Because events carry exact times, `sound_at` can schedule notes between
frames: the [sequencer](examples/sequencer.kiln) uses the classic look-ahead pattern, so its beat stays sample-steady
even when frames jitter.

Every event follows one small spec ([`src/sound.js`](src/sound.js)), implemented twice: with Web Audio nodes in the
playground, and by a software synth ([`src/synth.js`](src/synth.js)) that `kiln audio` uses to record WAV files. The
software synth is also what the tests listen to: they measure pitch, slides, timing and the envelope from the samples.

#### Programmable audio

For sounds the five waves can't make, a program can compute the audio itself. Define `audio(t)` and it is called
for every sample, `sample_rate()` times a second, with the time in seconds. It returns the sample, from -1 to 1:

```rust
fn audio(t: float) -> float {
  return 0.3 * sin(TAU * 440.0 * t);   // a pure A
}
```

`audio(t)` runs in the same WebAssembly instance as `frame(t)`, so they share globals. `frame()` can read the
keyboard and set a pitch, and `audio()` can play it and record the waveform for `frame()` to draw. The
[synth](examples/synth.kiln) example works like this. It keeps four voices in one `f32x4`, so each `+` and `*`
advances all four sawtooths, envelopes included. It mixes them through a low-pass filter you sweep with the mouse,
and draws an oscilloscope of its own output. You play it with the keys A–K.

How it plays:

- **In the worker:** the worker computes each frame's audio up to 120 ms ahead of the program clock, at the audio
  device's sample rate, and sends the samples along with the pixels.
- **On the page:** the page schedules each chunk on the same clock as sound events, so chunks play back to back.
  In a headless Chromium check, every chunk started exactly where the previous one ended.
- **Latency:** a key press takes up to about 120 ms to be heard. If frames fall behind, the audio skips ahead
  rather than playing stale sound.
- **Safety:** samples are clamped to -1..1 and NaN becomes silence, so a bug can't blast anyone's speakers.

`kiln audio` mixes the same stream into its WAV, at the playground's master volume. `audio()` runs between frames
there too, so it sees what `frame()` changed. `sound()` events and `audio(t)` mix together, and a program can have
`audio(t)` and nothing else.

### Friendly errors

The checker reports every type error it finds, with a span, and offers suggestions where it can:

```
error: can't apply '+' to int and float
 --> demo.kiln:4:13
  |
4 |   let c = a + b;
  |             ^
  = help: Kiln never converts silently; write 'x as float' or 'x as int'
```

It also suggests close matches for misspelled names (`unknown function 'pixl'` gets "did you mean 'pixel'?"), catches
functions that don't return on every path, and rejects assignments to immutable values, among other things. Runtime
traps come back with line numbers too: `index 4 is out of bounds for 'grid', which has 4 elements (line 12)`.

Where the mistake has one likely mend, the error carries it as an edit, and the playground's Problems panel shows it
as a button (**Ctrl+.** with the caret on the error does the same; hovering the squiggle shows the error and the fix):

| The error | The fix |
| --- | --- |
| a misspelled name, type, field, method, function or variant | change it to the one suggested |
| a variant without its enum (`Left`, `Some(3)`) | `Dir.Left`, `Option.Some(3)` |
| assigning to a `let` (a local, a global, an array, parts of them) | declare it with `var` |
| a method changing `self` | declare it with `var self` |
| an `int` where a `float` goes, or the other way round | `n as float`, `(a + b) as int` |
| `n * 1.5` with an `int` `n` | `n as float * 1.5` |
| an `int` as a condition | `n != 0`, `(n & 1) != 0` |
| a missing `;` | add it |
| an arm written `Up -> ...` or `Up = ...` | `Up => ...` |
| a match statement that misses cases | an empty arm for each, written the way the others are: `Dir.Down => {}` |

`kiln check --fix` makes the same changes to a file, one at a time and checking again after each, since one fix can
settle or uncover others, and says what it changed.

## How it works

```
source ──lex──▶ tokens ──parse──▶ AST ──check──▶ typed AST ──codegen──▶ .wasm bytes + WAT listing
                                      (prelude AST joins here)    │
                                                                  └─ reachable functions only
```

| File | What it does |
|---|---|
| [`src/lexer.js`](src/lexer.js) | Tokens with spans; hex/binary/underscored literals, escapes, block comments |
| [`src/parser.js`](src/parser.js) | Recursive descent for statements, precedence climbing for expressions |
| [`src/checker.js`](src/checker.js) | Name resolution, type inference and checking, constant folding, definite-return analysis, call graph |
| [`src/types.js`](src/types.js) | Struct flattening and memory layout |
| [`src/codegen.js`](src/codegen.js) | Emits wasm instructions and a matching WAT listing side by side; strips dead code |
| [`src/wasm.js`](src/wasm.js) | LEB128, section encoding, the opcode table |
| [`src/prelude.js`](src/prelude.js) | The standard library, in Kiln |
| [`src/sprites.js`](src/sprites.js) | Sprite literals: the default palette, reading the rows, and writing them back for the pixel editor |
| [`src/tunes.js`](src/tunes.js) | Tune literals: note names, reading the voices, and writing them back for the piano roll |
| [`src/maps.js`](src/maps.js) | Tilemap literals: reading the cells, and writing them back for the map editor |
| [`src/runtime.js`](src/runtime.js) | Host imports, readable trap messages, framebuffer to RGBA, sound events, carrying state over to a new version, saves |
| [`src/debug.js`](src/debug.js) | Running a frame up to a stop and reading the variables there, for the debugger (the exported player leaves it out) |
| [`src/sound.js`](src/sound.js), [`src/synth.js`](src/synth.js) | The sound spec, and an offline synth with a WAV encoder |
| [`src/png.js`](src/png.js), [`src/gif.js`](src/gif.js) | PNG screenshots, and animated GIFs for the CLI and the playground's GIF button |
| [`web/`](web) | The playground: editor, worker runner with a watchdog, live edits, audio, inspector tabs (console, state, profile, WebAssembly, bytes), the guided tour, pause and rewind, stepping through a frame, GIF recording, touch controls and gamepads, and the standalone player that Export writes |
| [`scripts/build.js`](scripts/build.js) | A 40-line bundler, then inlines everything into one HTML file |

A few details I enjoyed:

- **Two outputs, one pass.** Every `emit()` writes bytes *and* a line of WAT, so the WebAssembly tab in the playground
  is exactly what runs, interleaved with the source lines that produced it.
- **Dead code elimination falls out of the checker.** Each function records what it calls and which globals, arrays
  and imports it touches. Codegen walks that graph from `main`/`frame`/exports, so the plasma example ships 5 functions
  and strips the other 25 (3 once small ones are inlined), and imports only the 3 host functions it uses (`sin`, `cos`,
  and the trap hook).
- **Fields are places, not values.** Codegen resolves `a.b.c` and `arr[i].pos.x` to a *place* (a run of locals, a run of
  globals, or a base address plus a constant offset) and loads or stores only the leaves it needs.
- **Arrays use the memarg offset.** `grid[i]` compiles to `i32.load offset=<grid's address>` with the scaled index on the
  stack, after a single unsigned compare for the bounds check (which also catches negative indices).
- **Variables share wasm locals.** A variable gets its locals when its `let` runs and gives them back after the last
  statement in its block that mentions it, so later variables and temporaries reuse them. That's safe with loops: a
  variable used inside a loop is mentioned by the loop as a whole. A slot that held several variables is named after
  all of them, like `(local $c|row i32)`. Across the examples this cuts locals by 30% (729 to 509) and module size by
  3%; the largest function in `dodge` went from 39 locals to 17. Speed is unchanged, since engines allocate registers
  themselves.
- **Function values are table positions.** A function named as a value gets a slot in the module's one `funcref`
  table, which the element section fills from position 1. Calls through a value check for 0 and then use
  `call_indirect`, whose type the checker has already guaranteed, so the engine's signature check never fails.
- **A function written as a value is lifted out.** The parser moves `fn(...) { ... }` to the top level, right after
  the item it's written in, under a name with a `#` in it, which no name you write can have. From there on it's an
  ordinary function. The checker checks it after the code it's written in, so it knows which locals were around it
  and can name the one a closure tried to use. Tips show it as `fn(t: float) -> float`, never by its made-up name.
- **Most bounds checks prove themselves away.** Codegen tracks a range for every `int` it can: loop variables, `let`s,
  `x & 63`, `n % W`, `y * W + x`, `min`/`max`/`clamp`/`abs`, the result of a small function, and whatever an `if`, a
  `&&` or an early `return` has ruled out. When an index's range fits the array, or stays below `len(xs)` for a slice
  that nothing reassigns in between, the check is left out and the WebAssembly tab says why
  (`;; always in bounds: the index is in 0..=63`). A divisor whose range leaves out zero loses its check too. Anything
  that could overflow counts as unknown, so the analysis never has to reason about wrap-around. Across the examples
  this removes 149 of 214 checks and 5% of the bytes, and frames run 3-30% faster (sort, the sequencer and the synth
  gain most; pixel-bound ones like `landscape` barely move). `compile(src, { elideChecks: false })` keeps every check;
  the tests run each example both ways and compare pixels and output, and do the same for 120 random programs full of
  masked, guarded and out-of-range indices.
- **GIFs store only what changed.** Each frame is cropped to the rectangle that changed since the last one, and
  unchanged pixels inside it are transparent (index 0 of every color table), so the viewer keeps what was there. A frame
  that changed nothing makes the one before it last longer. New colors go into the global color table while it has
  room; a frame whose new colors don't fit gets its own table, reduced to 255 colors by median cut if it has more:
  the box with the largest squared error is split where that error drops most, and each color maps to its nearest
  entry. Full-screen gradients like `plasma` come out within 1 level per channel on average, but cost about 1 MB a
  second at 320×240. The tests decode every GIF with a separate decoder, and Chromium's own decoder agrees with it frame for
  frame.
- **An exported page is its own worker.** The page's script ([`web/player.js`](web/player.js), bundled) checks
  whether it is running in a window. If so, it starts a Web Worker from its own text
  (`document.currentScript.textContent`), so the runtime ships once and a stuck program can still be stopped. In the
  worker, the same script runs the program.
- **Rewinding runs frames again.** A frame depends only on the state before it, its time, the input, and any values
  set in the State tab, so the worker logs those for every frame and saves the state every 30 frames: memory in 4 KB
  pages (a page that didn't change since the last save is shared with it, not copied), the plain globals, the vector
  globals (which JavaScript can't read, so the module gets two exported functions that store and load them), and
  `rand()`'s state, now a seeded generator rather than `Math.random`. To show a frame, the worker loads the save
  before it and runs the frames in between again with output turned off; the runs leave saves behind, so stepping
  back through them costs one load each, and only the first step into each stretch of 30 runs frames. Twenty seconds
  of an example take up to 24 MB, most of it the screen, which changes every frame. The tests seek every example to
  many frames, forwards and backwards, and compare the pixels with a straight run.
- **Stepping is rewinding with a stop.** With `compile(src, { debug: true })`, codegen puts a call to an imported
  `__step(id)` before every statement of your functions (and before each test of a loop), and `__enter(fn)` and
  `__leave()` around their bodies, so the host knows the call stack. `__step` answers 0 to go on, or an address to
  stop: the function then writes each variable in scope to that address, leaf by leaf, and calls `__stop`, which
  throws out of the frame. The result's `debug.steps[id]` says the line and where each variable went, so
  `debugFrame()` in [`src/debug.js`](src/debug.js) can read them back. To step, the worker loads the save of the
  frame before into a debug build of the same program (after checking that both keep their state in the same places)
  and runs the frame again up to a goal: step into stops at the next statement, step over at the next one no deeper
  in the call stack, step out at the next one less deep, continue only at a breakpoint. Stepping back runs the frame
  up to the current step to find the last one that would have stopped going forwards, then again up to that one. Each
  variable also says where it's declared, which is where the editor's hovers lead, so a hover can show the value of
  that variable and not of another one with the same name. A debug build inlines nothing
  and keeps each variable's wasm local until its scope ends, so every function can be stopped in and every variable
  read; the build that runs normally is the same as before, byte for byte. A frame of `raymarch.kiln` is ten
  million steps and runs again in about a quarter of a second.
- **Breakpoints in a running program cost only their lines.** With `compile(src, { breaks: lines })`, statements on
  those lines call an imported `__break(line)` first; nothing else changes, except that a one-line function with a
  breakpoint is called instead of inlined, so it can say it ran. The worker notes the first line a live frame
  reaches (not `main()`, not `audio()`, not frames run again while rewinding), and the runner pauses after that
  frame, so the playground can step through it up to the breakpoint. Setting or clearing one swaps in a new build of
  the same program: it carries on from a save of the old one, so the saves of earlier frames still fit it and the
  history to rewind through stays.
- **Sprites cost nothing to load.** The checker reads each `sprite(...)` literal, appends its colors to the prelude's
  `__sprite_pixels` (a `let` array, so they're in the module's data) and makes the call a constant `Sprite(w, h, at)`.
  Drawing is a loop in Kiln over the visible rows and columns. A live edit that resizes a sprite moves the pixels of
  the ones after it, so the state manifest lists every sprite's `[w, h, at]`, and a global that held the third sprite
  of the old version holds the third of the new one. The pixel editor parses and writes the literal with the same
  code as the compiler ([`src/sprites.js`](src/sprites.js)).
- **Tunes are scheduled the way a game is drawn: a frame at a time.** The notes of every tune go into one `let`
  array, five ints a note (step, length, MIDI note, wave, voice), sorted by step. Three prelude globals hold this
  frame's stretch of the clock: from where the last frame's stopped to 0.1 s past now. Every `play` or `loop` in the
  frame starts the notes of its tune that fall in that stretch, so a tune played twice in a row, or two at once,
  needs nothing remembered per tune. A frame that comes after a gap starts from now rather than playing what it
  missed, and the stretch travels with the program's state through live edits and rewinding. Programs without tunes
  don't get any of this: like the sprite helpers, it's dead code they never call.
- **A live edit keeps what the program did to a map, unless the map itself changed.** Each map's place in the cells
  array, and a hash of its cells as written, go in the state manifest. The new version's maps are paired with the
  old ones by that hash first and by their order second, so adding a map above another still finds it. A pair whose
  cells are written the same keeps the running program's cells, coins picked up and all, and a `Tilemap` held in a
  global or an array follows its map to its new place. An edited map starts as the code now has it.
- **Watching a global needs no new build.** The worker reads the exported globals that hold the watched ones before
  and after each live frame, so watching costs a frame a few reads. When a frame changed one, stepping through it
  compares them again at every step, call and return, and stops at the first step after a change, naming the global,
  its value before and after, and the line and function that were running when it changed.
- **Exhaustiveness is the usefulness algorithm.** The checker turns patterns into trees of constructors (variants,
  structs, int intervals) and asks, arm by arm, whether an arm is *useful*: whether it matches some value no arm
  above it does (Maranget, *Warnings for pattern matching*, 2007). It specializes the rows by each constructor and
  recurses into the fields. Ints and bools are cut into the intervals no pattern in the column splits, so
  `0 | 5..=9` leaves `..=-1`, `1..=4` and `10..` to check, and missing intervals with the same remainder merge into one
  pattern like `(..=-1 | 1..)`. The values it finds unhandled are the error message. A budget of 200,000 steps turns
  a pathological match into an error instead of a frozen editor. The tests generate 400 random matches over nested
  enums, structs, ints and bools and compare with brute force: the arms that can never run, whether values are
  missed, the arm the compiled code picks for every value, and that adding the suggested arms completes the match.
  Matches that don't look inside fields keep the simpler interval check and their messages.
- **Generics are copies, made on demand.** A generic struct, enum or function is kept as a template. When the checker
  meets `Box<int>`, or a call it can infer types for, it makes an instance: a struct, enum or function with a name
  like `Box<int>` and a table from `T` to `int` that type annotations consult. A function instance gets its own deep
  copy of the template's syntax tree, since checking writes types and folded constants into it. The checker's passes
  run in order (types, impls, signatures, operators, bodies), so an instance made late catches up on the passes it
  missed. Types are inferred by matching each parameter's annotation against its argument's type, then the annotation
  of the result against the type the context wants, which the checker passes down from `let x: T`, `return`,
  assignments, arguments and `==`. In expressions, `name<` starts type arguments only if what follows reads as types
  (built-in or capitalized names) and ends in `>` followed by `(` or `.`, so `a < b` and `x as int < y` stay
  comparisons, and a `>>` closing two lists at once is split in two.
- **Tuples are structs without names.** A tuple type like `(int, float)` is made once per list of element types: a
  struct whose fields are named `0`, `1` and so on, which `print`, the State tab and patterns show without a name. So
  layout, locals, memory, `==`, patterns and printing all come from structs. The parser turns `let (a, b) = v;` into
  `let tuple#1 = v; let a = tuple#1.0; let b = tuple#1.1;` (no name you write can contain `#`, so the temporary can't
  clash with yours), and codegen lets `a` and `b` take over the temporary's locals, since each element is read once.
  `(a, b) = (b, a)` becomes a temporary and two assignments, so the right side is worked out first.
- **`if let`, `while let` and `let ... else` are matches.** The parser rewrites them, so they need nothing new in
  the checker or codegen beyond their own error messages. `let P = v else { E }; rest` becomes
  `match v { P => { rest }, _ => { E } }`: the rest of the block moves inside the arm, which is how the pattern's names
  stay in scope until the block ends. The checker marks the `_` arm the rewrite adds, so when it can never run the
  error says the pattern always matches instead of pointing at an arm nobody wrote. A match with one arm and no guard
  (`let Vec2(x, y) = v;`) binds the names to the value's locals and runs the arm, with no block around it.
- **Hovers are recorded while checking.** With `compile(src, { hovers: true })`, the checker notes each name it
  resolves in your code: its span, the copy of a generic it was checking, a function that writes the tip, and where
  the name was declared. The tips are written once checking is over, when every type is final, and spans seen in
  several copies get one line per copy. Names the parser made up, and anything whose type is an error, are left out.
  A declaration is a span too, so the copies of a generic all lead back to the one template, and the editor finds a
  name's uses by looking for every tip that leads to the same place.
- **Completion maps the last check through your typing.** With hovers on, the checker also lists every local with the
  range of source where it can be used (from its declaration to the brace that ends its block), every top-level name,
  and each type's fields, methods, variants or lanes; tips carry the type of the value they name. The editor keeps the
  last of these that it got. Since the code is checked 250 ms after each edit, what has changed since is one stretch
  of text, so positions before it stay put and those after it shift by its length. The type before a dot is worked out
  from the right: a name's tip, a call's result, an element of an array, a field of a field. Signature help reads the
  same data: it walks back from the caret to the `(` that's still open, counts the commas at that depth (skipping
  strings and nested brackets), and takes the signature from the callee's tip, or its entry in the list.
- **Fixes are edits that say what they replace.** The checker knows spans, not text, so each fix it makes carries
  the text it expects to find (`let`, `self`, the misspelled name), and `compile()` checks that against the source;
  one that doesn't match is dropped rather than risk a wrong edit. Missing match arms are laid out there too, since
  that needs the source: one per line at the arms' indent when the `}` is on its own line, with a comma added after a
  last arm that needs one.
- **The formatter works on tokens.** [`src/format.js`](src/format.js) runs the lexer and the parser. The parser only
  refuses a program that doesn't parse and marks which `<` and `>` are type brackets (`Box<Box<int>>`, not `a >> 1`).
  Then the formatter lays the tokens out again, with the comments and line breaks it finds between them. The space
  between two tokens depends on just those two: `-` after a value is subtraction, and `(` after a name is a call.
  Indentation comes from a stack of open brackets. Since nothing goes through the syntax tree, nothing can be lost on
  the way.
- **Renaming checks itself.** [`src/rename.js`](src/rename.js) replaces the tips that lead to the name's declaration,
  compiles the result, and checks that every tip is still there and leads where it did, shifted by the rename. A
  generic nothing uses isn't checked, so it has no tips; if the old name appears in one, the rename is refused rather
  than risk missing a use. It's off by default, so `kiln`
  and exported pages don't pay for it; in the playground it adds a millisecond or two to compiling snake.
- **Traps know where they came from.** Bounds and division checks call an imported `__trap(site, value)`; the site
  indexes a table the compiler emits, so the runtime can say *which* array, *what* index and *which line*.
- **Source maps.** Codegen records the Kiln statement behind every instruction. Inlined code keeps the line of the
  function it came from, and a loop's bookkeeping stays on the loop's own line. The result is a standard version-3
  source map whose "columns" are byte offsets in the module, with the program and the prelude embedded. `kiln build`
  writes it next to the binary as `out.wasm.map`, and the playground attaches it to the module it runs as a `data:`
  URL. Browsers that support WebAssembly source maps, like Chrome, can then show the Kiln source in their devtools.
  The same table explains engine errors: a stack overflow now names the call that recursed, as in
  `stack overflow in 'down' (line 3)`, and the playground marks that line.
- **The playground can't be frozen.** Programs run in a Web Worker built from a blob. The main thread only requests the
  next frame when the previous one is done, and a watchdog terminates a worker that stops answering.
- **Live edits keep the clock and the state.** A new version of a running program inherits its globals and arrays
  (see [Live edits keep their state](#live-edits-keep-their-state)), and `t` keeps counting, so you can tweak a
  shader's constants and watch it change smoothly.

Here's `fib` as the compiler emits it (from the playground's WebAssembly tab):

```wasm
(func $fib (param $n i32) (result i32)
  ;; 3: if n < 2 { return n; }
  local.get $n
  i32.const 2
  i32.lt_s
  if
    local.get $n
    return
  end
  ;; 4: return fib(n - 1) + fib(n - 2);
  local.get $n
  i32.const 1
  i32.sub
  call $fib
  local.get $n
  i32.const 2
  i32.sub
  call $fib
  i32.add
  return
)
```

## Development

```sh
npm test           # 456 tests: language semantics, labeled loops, structs, enums and match, nested patterns, if let, let chains and let-else, generics, tuples, hovers, go to definition, rename, completion, signature help, quick fixes, formatting, slices, function values, functions written as values, methods, operators, inlining, bounds-check removal, SIMD, locals, source maps, sound, live edits and the State tab, the profiler, rewinding, the debugger, breakpoints and watched globals, sprites, tunes, tilemaps, GIF recording, exported pages, touch controls, the tour's lessons, errors, runtime traps, examples, the build
npm run build      # dist/index.html
npm run serve      # build + serve on :8000
```

CI runs the tests and the build on every push. The `Pages` workflow publishes the playground to GitHub Pages
from the default branch (enable it under *Settings → Pages → Source: GitHub Actions*).

## Limits and ideas

Kiln is deliberately small. There are no closures (a function written as a value can't use the locals around it),
traits or interfaces (generics can't say what their types must support), heap allocation, string concatenation or
modules; arrays are global and fixed-size (slices can point into them, but there's nothing like a growable list). The
inliner only handles single-expression bodies, and SIMD has no 64-bit integer lanes, so `f64x2` has no bit-casts.
Floats can't be matched (`Circle(_, 0.0)`); bind them and use a guard instead. A generic function's body is only
checked once something uses it. Tuples have no methods or operator methods of their own (write a struct for that), and
`+=` can't assign to a tuple of places. Locals are reused at statement granularity, not per instruction, and source
maps are per statement too, not per expression. Live edits match state by name, so renaming a global resets it. The
formatter keeps your line breaks: it doesn't wrap long lines or join short ones. The debugger steps through
`frame()`; it can't stop `main()` or `audio()`, stop a frame while it runs (it pauses after it, then runs it again up
to the breakpoint), or change a local. Only globals can be watched, not arrays or the lanes of a vector, and a frame
pauses the program only if it leaves a watched global changed: one that changes it and puts it back runs on. Sprites
can't be rotated or given another palette while the program runs (`draw_color` is the one recoloring), and the pixel
editor waits for a sprite whose palette is a name until the code compiles. A tune's voices share one volume, its notes
can't slide or have their own loudness, and a step is always half a beat (write twice the tempo for sixteenths).
A map's tiles are drawn at their own size, and a map can't grow while the program runs; between them, a program's
maps hold at most 65,536 cells. The map editor needs a compile to know a map's tiles, so a map whose tiles have never
compiled shows as plain text.

## License

MIT
