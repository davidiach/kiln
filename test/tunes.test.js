// Tunes: tune(`...`) turns music written in the code into a Tune while
// compiling, and the prelude's Tune methods play it a frame at a time. The
// playground colors the notes in the code and edits them in a piano roll.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile, formatError } from '../src/compiler.js';
import { instantiate, transferState } from '../src/runtime.js';
import { format } from '../src/format.js';
import { renderSounds } from '../src/synth.js';
import { parseTune, tuneText, tuneNotes, noteNumber, noteName, REST, HOLD } from '../src/tunes.js';
import { findTunes, highlightKiln } from '../web/highlight.js';

function build(src, options = {}) {
  const r = compile(src, options);
  if (!r.ok) throw new Error(r.errors.map((e) => formatError(e, src)).join('\n'));
  return r;
}

const errorOf = (src) => {
  const r = compile(src);
  assert.equal(r.ok, false, 'should not compile');
  const e = r.errors[0];
  return { message: e.message, at: `${e.span.line}:${e.span.col}`, text: src.slice(e.span.start, e.span.end), hint: e.hint };
};

/** The sound events of `frames` frames at 60 a second: [at, wave, note name, steps long] (at a step of 0.25 s). */
async function played(src, frames, { from = 0, step = 0.25 } = {}) {
  const events = [];
  const inst = await instantiate(build(src), { print: () => {}, sound: (e) => events.push(e) });
  inst.main?.();
  for (let i = 0; i < frames; i++) inst.frame(from + i / 60);
  return events.map((e) => [Math.round(e.at * 1000) / 1000, e.wave, noteName(Math.round(69 + 12 * Math.log2(e.freq / 440))), Math.round(e.dur / step * 100) / 100]);
}

test('note names: C4 is middle C, sharps and flats, and back', () => {
  assert.equal(noteNumber('C4'), 60);
  assert.equal(noteNumber('A4'), 69);
  assert.equal(noteNumber('C#4'), 61);
  assert.equal(noteNumber('Db4'), 61);
  assert.equal(noteNumber('bb3'), 58, 'a lowercase b is the note, a second one a flat');
  assert.equal(noteNumber('B8'), 119);
  assert.equal(noteNumber('C'), -1);
  assert.equal(noteNumber('H4'), -1);
  assert.deepEqual([60, 61, 70, 23].map(noteName), ['C4', 'C#4', 'A#4', 'B0']);
});

test('the voices of a tune: notes, rests, holds, waves and bars', () => {
  const p = parseTune('\n  square: C4 - E4 . | G4 Bb4\n\n  noise:  C8 . C8 - | .  .\n');
  assert.deepEqual(p, {
    steps: 6,
    voices: [
      { wave: 0, cells: [60, HOLD, 64, REST, 67, 70], names: ['C4', null, 'E4', null, 'G4', 'Bb4'], bars: [4] },
      { wave: 4, cells: [108, REST, 108, HOLD, REST, REST], names: ['C8', null, 'C8', null, null, null], bars: [4] },
    ],
  });
  assert.deepEqual(tuneNotes(p.voices), [[0, 2, 60, 0, 0], [0, 1, 108, 4, 1], [2, 1, 64, 0, 0], [2, 2, 108, 4, 1], [4, 1, 67, 0, 0], [5, 1, 70, 0, 0]]);
  assert.deepEqual(parseTune('C4').voices[0].cells, [60], 'no wave: a square');
});

test('mistakes in a tune point at the word', () => {
  const at = (text) => {
    const e = parseTune(text);
    return [e.error, text.slice(e.offset, e.offset + e.length)];
  };
  assert.deepEqual(at('C4 X9 E4'), ["'X9' isn't a note", 'X9']);
  assert.deepEqual(at('C4 E G4'), ["the note 'E' needs an octave", 'E']);
  assert.deepEqual(at('C4 . - E4'), ["a '-' holds the note before it, and there's no note before this one", '-']);
  assert.deepEqual(at('piano: C4'), ["'piano' isn't a wave", 'piano:']);
  assert.deepEqual(at('C4 D4 E4\nC3 D3'), ['voice 2 of this tune is 2 steps long, but voice 1 is 3', 'D3']);
  assert.deepEqual(at('square:'), ['this voice has no steps', 'square:']);
  assert.equal(parseTune('  \n ').error, 'this tune has no notes');
  assert.match(parseTune(Array(9).fill('C4').join('\n')).error, /up to 8 voices/);
  assert.match(parseTune(Array(257).fill('.').join(' ')).error, /256 steps/);
  // and the compiler points at the same word, in the code
  const src = 'let T = tune(`\n  C4 E4 G4\n  C3 . . Q2\n`);';
  assert.deepEqual(errorOf(src), { message: "'Q2' isn't a note", at: '3:10', text: 'Q2', hint: "a step is a note like C4, F#3 or Bb2 (C4 is middle C), '.' for a rest, or '-' to hold the note before it" });
  assert.equal(errorOf('let T = tune(`C4`, 5000);').message, "a tune's tempo is 20 to 960 beats a minute, not 5000");
  assert.equal(errorOf('fn main() { let b = 90; tune(`C4`, b); }').message, "a tune's tempo must be known while compiling");
  assert.equal(errorOf('let T = tune(`C4`, "fast");').message, "a tune's tempo is a number of beats a minute, not a str");
  assert.equal(errorOf('fn f(s: str) { tune(s); }').message, "a tune's notes must be known while compiling");
  assert.equal(errorOf('let T = tune();').message, "'tune' takes 1 or 2 arguments but 0 were given");
});

test('tune() makes a Tune while compiling: its size, its notes, and where it is in time', async () => {
  const src = `
    let T = tune(\`
      square:   C4 - E4 .
      triangle: C3 . . G2
    \`, 120);
    let SQUARES = tune(\`C4 - E4 .\nC3 . . G2\`, 120);
    fn main() {
      print(T.steps, T.voices, T.count, T.step, T.seconds(), SQUARES.at == T.at);
      print(T.note_at(0, 0), T.note_at(0, 1), T.note_at(0, 2), T.note_at(0, 3), T.note_at(1, 3), T.note_at(2, 0));
      print(T.step_at(1.0, 0.5), T.step_at(1.0, 1.0), T.step_at(1.0, 1.3), T.step_at(1.0, 2.0), T.step_at(1.0, 3.75));
    }`;
  const lines = [];
  const inst = await instantiate(build(src), { print: (l) => lines.push(l) });
  inst.main();
  assert.deepEqual(lines, ['4 2 4 0.25 1.0 false', '60 60 64 -1 43 -1', '-1 0 1 0 3']);
  // the same notes (and waves) at the same tempo are stored once
  const twice = build('let A = tune(`C4 E4`, 90);\nlet B = tune(`\n  C4 E4\n`, 90);\nlet C = tune(`C4 E4`, 91);\nfn main() { print(A.at, B.at, C.at); }', { exportState: true });
  assert.deepEqual(twice.state.tunes, [[2, 1, 0, 2, 30 / 90], [2, 1, 10, 2, 30 / 91]]);
});

test('loop() plays it over and over, each note just before it is due', async () => {
  const src = 'let T = tune(`\n  square: C4 - E4 .\n  sine:   C3 . . G2\n`, 120);\nfn frame(t: float) { T.loop(0.5, 0.3); }';
  const ev = await played(src, 2.6 * 60);
  assert.deepEqual(ev, [
    [0.5, 0, 'C4', 2], [0.5, 3, 'C3', 1], [1, 0, 'E4', 1], [1.25, 3, 'G2', 1],
    [1.5, 0, 'C4', 2], [1.5, 3, 'C3', 1], [2, 0, 'E4', 1], [2.25, 3, 'G2', 1],
    [2.5, 0, 'C4', 2], [2.5, 3, 'C3', 1],
  ]);
  // each was sent in the frame just before it: none early, none late
  const events = [];
  const inst = await instantiate(build(src), { print: () => {}, sound: (e) => events.push({ ...e, sent: inst.clock.now }) });
  for (let i = 0; i < 120; i++) inst.frame(i / 60);
  for (const e of events) assert.ok(e.at - e.sent > 0 && e.at - e.sent <= 0.1 + 1e-9, `${e.at} sent at ${e.sent}`);
});

test('play() plays it once, and parts played one after another meet without a gap', async () => {
  const once = await played('let T = tune(`C4 D4`, 120);\nfn frame(t: float) { T.play(0.0, 0.3); }', 120);
  assert.deepEqual(once, [[0, 0, 'C4', 1], [0.25, 0, 'D4', 1]]);
  // A A B, over and over: each frame plays this part and the next one's first notes
  const song = `
    let A = tune(\`C4 E4\`, 120);
    let B = tune(\`D4 F4\`, 120);
    fn part(n: int) -> Tune { if n % 3 == 2 { return B; } return A; }
    fn frame(t: float) {
      let len = A.seconds();
      let k = floor(t / len) as int;
      part(k).play(k as float * len, 0.3);
      part(k + 1).play((k + 1) as float * len, 0.3);
    }`;
  const ev = await played(song, 3.4 * 60);
  assert.deepEqual(ev.map((e) => `${e[0]} ${e[2]}`), ['0 C4', '0.25 E4', '0.5 C4', '0.75 E4', '1 D4', '1.25 F4', '1.5 C4', '1.75 E4', '2 C4', '2.25 E4', '2.5 D4', '2.75 F4', '3 C4', '3.25 E4']);
  // stopping the calls stops the music; starting them again doesn't play what was missed
  const gap = await played('let T = tune(`C4 D4 E4 F4`, 120);\nfn frame(t: float) { if t < 0.3 || t > 0.8 { T.loop(0.0, 0.3); } }', 60);
  assert.deepEqual(gap.map((e) => `${e[0]} ${e[2]}`), ['0 C4', '0.25 D4', '1 C4']);
});

test('the notes reach the speakers: the synth plays them at their pitch', async () => {
  const events = [];
  const inst = await instantiate(build('let T = tune(`sine: A4 - A5 -`, 120);\nfn frame(t: float) { T.loop(0.0, 0.5); }'), { print: () => {}, sound: (e) => events.push(e) });
  for (let i = 0; i < 60; i++) inst.frame(i / 60);
  const rate = 8000;
  const samples = renderSounds(events, 1, rate);
  const pitch = (a, b) => {
    let n = 0;
    for (let i = Math.round(a * rate) + 1; i < Math.round(b * rate); i++) if (samples[i - 1] < 0 && samples[i] >= 0) n++;
    return n / (b - a);
  };
  assert.ok(Math.abs(pitch(0.05, 0.2) - 440) < 15, `${pitch(0.05, 0.2)}`);
  assert.ok(Math.abs(pitch(0.55, 0.7) - 880) < 20, `${pitch(0.55, 0.7)}`);
});

test('a global holding a tune keeps holding it when an edit moves the notes, and the music carries on', async () => {
  const v1 = 'let A = tune(`C4`);\nlet B = tune(`E4 G4`);\nvar cur: Tune;\nvar parts: [Tune; 2];\nfn main() { cur = B; parts[1] = B; }\nfn frame(t: float) { print(cur.steps, cur.at, cur.note_at(0, 1), parts[1].at); cur.loop(0.0, 0.3); }';
  const v2 = v1.replace('tune(`C4`)', 'tune(`C4 D4 E4`)'); // A grows, so B's notes move along
  const events = [];
  const a = await instantiate(build(v1, { exportState: true }), { print: () => {}, sound: (e) => events.push(e.at) });
  a.main();
  // the edit lands after the note at 0.5 was sent but before it plays
  for (let i = 0; i < 27; i++) a.frame(i / 60);
  const lines = [];
  const b = await instantiate(build(v2, { exportState: true }), { print: (l) => lines.push(l), sound: (e) => events.push(e.at) });
  transferState(a, b);
  for (let i = 27; i < 40; i++) b.frame(i / 60);
  assert.equal(lines[0], '2 15 67 15', 'in a global, and in an array');
  assert.deepEqual(events, [0, 0.25, 0.5], 'no note twice, none missed');
});

test('the playground learns where the tunes are, and rewrites one in the same layout', () => {
  const src = 'let A = tune(`\n  C4 E4\n`, 140);\nconst BPM = 90;\nfn main() { tune(`G4`, BPM).loop(0.0, 1.0); }';
  const r = build(src);
  assert.deepEqual(r.tunes.map((t) => [src.slice(t.start, t.end), t.steps, t.voices, t.bpm]), [['`\n  C4 E4\n`', 2, 1, 140], ['`G4`', 1, 1, 90]]);
  assert.equal(compile(`${src}\nfn oops() { nope(); }`).tunes.length, 2, 'also when something else is wrong');
  assert.ok(!build('fn main() { clear(1); }').wat.includes('__tune'), 'a program without tunes is as before');
  // the piano roll's text: steps line up, waves when any voice needs one, flats kept, bars carried on
  const old = '\n    C4 Eb4 | G4 -\n  ';
  const p = parseTune(old);
  assert.equal(tuneText(p.voices, old), '\n    C4  Eb4 | G4  -\n  ');
  p.voices[0].cells.push(60, REST, 62, HOLD, 64);
  p.voices.push({ wave: 1, cells: [48, HOLD, HOLD, HOLD, 43, HOLD, HOLD, HOLD, 48], names: [], bars: [] });
  assert.equal(tuneText(p.voices, old), '\n    square:   C4  Eb4 | G4  -   | C4  .   | D4  -   | E4\n    triangle: C3  -   | -   -   | G2  -   | -   -   | C3\n  ');
  assert.equal(tuneText(parseTune('C4 D4').voices, 'C4 D4'), 'C4 D4', 'one line stays one line');
  assert.deepEqual(parseTune(tuneText(p.voices, old)).voices.map((v) => v.cells), p.voices.map((v) => v.cells));
});

test('the editor finds the literals and colors each note, and the formatter leaves them alone', () => {
  const src = 'let A = tune(`\n  saw: C4 - . E4\n`, 132);\n// tune(`C4`)\nlet B = tune(`D4`, BPM);\nlet C = tune(`E4`);\nlet D = tune(`F4';
  const found = findTunes(src);
  assert.deepEqual(found.map((t) => [src.slice(t.start, t.end), t.closed, t.bpm]), [['\n  saw: C4 - . E4\n', true, 132], ['D4', true, null], ['E4', true, undefined], ['F4', false, undefined]]);
  const html = highlightKiln(src, [], [], found.slice(0, 1));
  assert.match(html, /<span class="tn-wave">saw:<\/span><span class="s"> <\/span><span class="tn" style="--h:0">C4<\/span><span class="s"> <\/span><span class="tn hold" style="--h:0">-<\/span><span class="s"> <\/span><span class="tn-rest">\.<\/span><span class="s"> <\/span><span class="tn" style="--h:120">E4<\/span>/);
  const messy = 'fn main() {\n      let T = tune(`\n   C4   E4\n      G4 .\n  `);\n  T.loop(0.0,1.0);\n}\n';
  const out = format(messy);
  assert.ok(out.ok);
  assert.ok(out.text.includes('let T = tune(`\n   C4   E4\n      G4 .\n  `);'), out.text);
  assert.ok(out.text.includes('T.loop(0.0, 1.0);'));
  const box = readFileSync(new URL('../examples/musicbox.kiln', import.meta.url), 'utf8');
  assert.deepEqual(build(box).tunes.map((t) => [t.steps, t.voices, t.bpm]), [[16, 3, 132], [16, 3, 132]]);
  assert.equal(format(box).text, box);
});
