import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../src/compiler.js';
import { instantiate } from '../src/runtime.js';
import { LESSONS, makeScreen } from '../web/lessons.js';

// Scripted input for lessons that need the user to do something.
const CLICKING = (f, input) => {
  input.mouseX = 200;
  input.mouseY = 120;
  input.mouseDown = f % 60 < 30;
};
const SCRIPTS = { input: CLICKING, sound: CLICKING };

/** Run `code` like the playground would and report whether the lesson's check ever passes. */
async function passes(lesson, code, { seconds = 8, tabsSeen = new Set() } = {}) {
  const r = compile(code);
  assert.ok(r.ok, `${lesson.id}: ${r.ok ? '' : r.errors.map((e) => `${e.span.line}: ${e.message}`).join('; ')}`);
  const output = [];
  const input = { mouseX: 160, mouseY: 120, mouseDown: false, keys: new Set() };
  let sounds = 0;
  let frameSounds = 0;
  let maxSounds = 0;
  const notes = new Set(); // as the runner records them
  const inst = await instantiate(r, {
    input,
    print: (l) => output.push(l),
    sound: (e) => {
      sounds++;
      frameSounds++;
      if (e.wave !== 4) notes.add(Math.round(69 + 12 * Math.log2(e.freq / 440)));
    },
  });
  inst.main();
  const memo = {};
  for (let f = 0; f <= seconds * 60; f++) {
    SCRIPTS[lesson.id]?.(f, input);
    frameSounds = 0;
    inst.frame(f / 60);
    maxSounds = Math.max(maxSounds, frameSounds);
    if (f % 15 === 0) {
      const ctx = {
        source: code,
        output: [...output],
        screen: makeScreen(inst.pixels()),
        input: { ...input },
        elapsed: f / 60,
        sounds,
        maxSounds,
        notes,
        tabsSeen,
        memo,
      };
      if (lesson.check(ctx)) return true;
    }
  }
  return false;
}

test('there are lessons, with unique ids and the pieces the UI needs', () => {
  assert.ok(LESSONS.length >= 8);
  assert.equal(new Set(LESSONS.map((l) => l.id)).size, LESSONS.length);
  for (const l of LESSONS) {
    for (const key of ['title', 'body', 'task', 'code']) assert.ok(l[key], `${l.id} has ${key}`);
    assert.equal(typeof l.check, 'function');
  }
});

for (const lesson of LESSONS) {
  test(`lesson "${lesson.title}": the starter runs but doesn't pass; the solution does`, async () => {
    assert.equal(await passes(lesson, lesson.code), false, 'starter code should not already pass');
    if (lesson.solution) {
      assert.equal(await passes(lesson, lesson.solution), true, 'solution should pass');
    } else {
      // Lessons without a code change are about doing something in the UI.
      assert.equal(await passes(lesson, lesson.code, { tabsSeen: new Set(['wat']) }), true);
    }
  });
}

// Other reasonable answers must pass too: the checks look at behavior, not text.
const ALTERNATIVES = {
  hello: ['fn main() {\n  print("Hi, I am Sam");\n  print("my number is", 7);\n}\n'],
  types: ['fn main() {\n  let pizzas = 3;\n  let people = 4;\n  let share = (pizzas as float) / (people as float);\n  print(share);\n}\n'],
  drawing: [
    'fn main() {\n  clear(0x87c5f5);\n  rect(0, 165, WIDTH, 75, 0x3e8e41);\n  rect(60, 125, 50, 40, 0xcc2222);\n  line(60, 125, 85, 100, 0x000000);\n}\n',
  ],
  animation: ['fn frame(t: float) {\n  clear(0);\n  circle((160.0 + 90.0 * sin(t * 2.0)) as int, (120.0 + 60.0 * cos(t * 2.0)) as int, 8, 0xffffff);\n}\n'],
  input: [
    'fn frame(t: float) {\n  clear(0x1b1b2f);\n  var c = 0xffffff;\n  if mouse_down() { c = 0xff0000; }\n  circle(mouse_x(), mouse_y(), 6, c);\n}\n',
  ],
  structs: [
    LESSONS.find((l) => l.id === 'structs').code.replace(
      '  clear(0x101820);',
      '  if pos.x > 310.0 { vel.x = -abs(vel.x); }\n  if pos.x < 10.0 { vel.x = abs(vel.x); }\n  clear(0x101820);',
    ),
  ],
  tunes: [LESSONS.find((l) => l.id === 'tunes').code.replace('C5 D5 .  C5', 'C5 D5 E5 -')],
  maps: [
    // coins in a row, and the empty cells written over the walls' middle
    LESSONS.find((l) => l.id === 'maps').code.replace('0..1.......1..0', '0.11.1.1.1.1..0'),
    LESSONS.find((l) => l.id === 'maps').code.replace('0.....000.....0', '0..1111111111.0'),
  ],
  slices: [
    LESSONS.find((l) => l.id === 'slices').code.replace('  chart(scores, 20, 0x4da6ff);\n', '  chart(scores, 20, 0x4da6ff);\n  chart(scores[4..=7], 180, 0xffa500);\n'),
    LESSONS.find((l) => l.id === 'slices').code.replace('  chart(scores, 20, 0x4da6ff);\n', '  chart(scores[..4], 20, 0x4da6ff);\n  chart(scores[len(scores) - 4..len(scores)], 180, 0xff8800);\n'),
  ],
  fnvalues: [
    // a function stored in a variable first, and a curve that leaves the screen in places
    LESSONS.find((l) => l.id === 'fnvalues').code.replace(
      '  plot(ramp, 0x7ee787);\n',
      '  plot(ramp, 0x7ee787);\n  let mine = spike;\n  plot(mine, 0xffa500);\n',
    ) + 'fn spike(x: float) -> float { return 1.0 / (x * 8.0 + 0.5) - 0.4; }\n',
    // an existing function, plotted again in orange
    LESSONS.find((l) => l.id === 'fnvalues').code.replace('  plot(ramp, 0x7ee787);\n', '  plot(ramp, 0x7ee787);\n  plot(wave, 0xff9900);\n'),
  ],
  generics: [
    // another name for the function and its type parameter
    LESSONS.find((l) => l.id === 'generics').solution.replaceAll('largest', 'biggest').replaceAll('<T>', '<N>').replace('[T]) -> T', '[N]) -> N'),
  ],
  enums: [
    LESSONS.find((l) => l.id === 'enums').code.replace(
      '    Red => 0xff3030,\n    _ => 0x505050,',
      '    Red => 0xff3030,\n    Green => 0x00ff00,\n    _ => 0xffff00,',
    ),
  ],
};

for (const [id, variants] of Object.entries(ALTERNATIVES)) {
  test(`lesson "${id}" accepts other reasonable solutions`, async () => {
    const lesson = LESSONS.find((l) => l.id === id);
    for (const code of variants) assert.equal(await passes(lesson, code), true, code);
  });
}
