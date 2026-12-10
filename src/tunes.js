// Tunes: music written in the code.
//
//   let SONG = tune(`
//     square:   E5 -  D5 -  C5 -  D5 -  | E5 E5 E5 -  .  .  .  .
//     triangle: C3 .  G3 .  C3 .  G3 .  | C3 .  G3 .  C3 .  G3 .
//   `, 132);
//
// Each line is a voice, and each word in it is a step: a note (C4 is middle
// C; C#4 and Db4 are the black key above it), '.' for a rest, or '-' to hold
// the note before it one more step. '|' marks a bar and is skipped. A line can
// start with the wave its voice plays (square, triangle, saw, sine or noise,
// then ':'); without one it's a square wave. Every voice has the same number
// of steps, and they play together. The second argument is the tempo in beats
// a minute, and a step is half a beat, so 8 steps make a bar of 4/4.
//
// The checker turns the literal into a Tune: where its notes start in the
// prelude's __tune_notes (5 ints a note: step, length in steps, MIDI note,
// wave, voice), how many there are, and how long a step lasts. The
// playground's piano roll reads and writes the same text with parseTune and
// tuneText.

export const WAVE_NAMES = ['square', 'triangle', 'saw', 'sine', 'noise'];
export const MAX_STEPS = 256;
export const MAX_VOICES = 8;
export const DEFAULT_BPM = 120;
export const REST = -1;
export const HOLD = -2;

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const LETTERS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** The MIDI number of a note name like C4, F#3 or Bb2, or -1. */
export function noteNumber(name) {
  const m = /^([A-Ga-g])([#b]?)(\d)$/.exec(name);
  if (!m) return -1;
  const n = 12 * (Number(m[3]) + 1) + LETTERS[m[1].toLowerCase()] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  return n >= 0 && n <= 127 ? n : -1;
}

/** The name of a MIDI note: 60 is C4, 61 is C#4. */
export function noteName(n) {
  return NAMES[n % 12] + (Math.floor(n / 12) - 1);
}

/** The seconds a step lasts at a tempo: half a beat. */
export const stepSeconds = (bpm) => 30 / bpm;

/**
 * The words of a tune's text, with where they are:
 * { start, end, kind, line } where kind is 'wave' (with `wave`), 'note' (with
 * `midi`), 'rest', 'hold', 'bar' or 'bad'. `line` counts the lines that have
 * words, from 0.
 */
export function tuneWords(text) {
  const out = [];
  let line = -1;
  let start = 0;
  for (const raw of text.split('\n')) {
    const re = /\S+/g;
    let m;
    let first = true;
    while ((m = re.exec(raw))) {
      if (first) line++;
      const w = m[0];
      const word = { start: start + m.index, end: start + m.index + w.length, line, text: w };
      if (first && /^[a-z]+:$/i.test(w)) {
        word.kind = 'wave';
        word.wave = WAVE_NAMES.indexOf(w.slice(0, -1).toLowerCase());
      } else if (w === '.') word.kind = 'rest';
      else if (w === '-') word.kind = 'hold';
      else if (w === '|') word.kind = 'bar';
      else if (noteNumber(w) >= 0) {
        word.kind = 'note';
        word.midi = noteNumber(w);
      } else word.kind = 'bad';
      first = false;
      out.push(word);
    }
    start += raw.length + 1;
  }
  return out;
}

/**
 * Read a tune's text. Gives { voices, steps } where each voice is
 * { wave, cells, names, bars }: a cell per step (a MIDI note where one
 * starts, REST, or HOLD), the note names as written (so flats stay flats),
 * and the steps that have a '|' before them. Or { error, offset, length, hint }.
 */
export function parseTune(text) {
  const words = tuneWords(text);
  const voices = [];
  const at = (w, error, hint) => ({ error, offset: w.start, length: w.end - w.start, hint });
  for (const w of words) {
    let v = voices[w.line];
    if (!v) v = voices[w.line] = { wave: 0, cells: [], names: [], bars: [], last: w };
    v.last = w;
    if (w.kind === 'wave') {
      if (w.wave < 0) return at(w, `'${w.text.slice(0, -1)}' isn't a wave`, `a voice can start with ${WAVE_NAMES.map((n) => `${n}:`).join(', ').replace(/, (?=[^,]*$)/, ' or ')}`);
      v.wave = w.wave;
    } else if (w.kind === 'bar') {
      if (v.cells.length && !v.bars.includes(v.cells.length)) v.bars.push(v.cells.length);
    } else if (w.kind === 'hold') {
      if (!v.cells.length || v.cells.at(-1) === REST) return at(w, "a '-' holds the note before it, and there's no note before this one", "write '.' for a rest");
      v.cells.push(HOLD);
      v.names.push(null);
    } else if (w.kind === 'rest') {
      v.cells.push(REST);
      v.names.push(null);
    } else if (w.kind === 'note') {
      v.cells.push(w.midi);
      v.names.push(w.text);
    } else {
      const hint = "a step is a note like C4, F#3 or Bb2 (C4 is middle C), '.' for a rest, or '-' to hold the note before it";
      if (/^[A-Ga-g][#b]?$/.test(w.text)) return at(w, `the note '${w.text}' needs an octave`, `like ${w.text}4 (C4 is middle C)`);
      return at(w, `'${w.text}' isn't a note`, hint);
    }
    if (v.cells.length > MAX_STEPS) return at(w, `a tune can be ${MAX_STEPS} steps long, and this voice is longer`, 'split it into two tunes and play one after the other');
  }
  const real = voices.filter((v) => v.cells.length);
  if (!real.length) {
    const w = words[0];
    return w ? at(w, 'this voice has no steps', 'write notes after the wave, like square: C4 E4 G4')
      : { error: 'this tune has no notes', offset: 0, length: 0, hint: 'write them in backticks, a voice per line, like tune(`C4 E4 G4 C5`)' };
  }
  const empty = voices.find((v) => !v.cells.length);
  if (empty) return at(empty.last, 'this voice has no steps', 'write notes after the wave, like square: C4 E4 G4');
  if (voices.length > MAX_VOICES) return at(voices[MAX_VOICES].last, `a tune has up to ${MAX_VOICES} voices, and this one has ${voices.length}`, 'play two tunes at once instead');
  const steps = voices[0].cells.length;
  for (let i = 1; i < voices.length; i++) {
    const n = voices[i].cells.length;
    if (n !== steps) {
      return at(voices[i].last, `voice ${i + 1} of this tune is ${n} step${n === 1 ? '' : 's'} long, but voice 1 is ${steps}`,
        "every voice plays at once, so they need the same number of steps: fill the gaps with '.' rests");
    }
  }
  for (const v of voices) delete v.last;
  return { voices, steps };
}

/**
 * The notes of a parsed tune, in the order they start:
 * [step, length, midi, wave, voice] each.
 */
export function tuneNotes(voices) {
  const out = [];
  voices.forEach((v, k) => {
    v.cells.forEach((c, i) => {
      if (c < 0) return;
      let len = 1;
      while (v.cells[i + len] === HOLD) len++;
      out.push([i, len, c, v.wave, k]);
    });
  });
  return out.sort((a, b) => a[0] - b[0] || a[4] - b[4]);
}

/**
 * The text for voices (as parseTune gives them, cells changed or not), laid
 * out like `old`: its indent, and its closing line. Every step is padded to
 * the same width so the voices line up, waves are written when any voice
 * isn't a square wave (or `old` wrote them), and bars go where the first
 * voice had them, carried on at the same spacing when the tune grows.
 */
export function tuneText(voices, old = '\n') {
  const steps = Math.max(...voices.map((v) => v.cells.length));
  const words = voices.map((v) => v.cells.map((c, i) => {
    if (c === REST) return '.';
    if (c === HOLD) return '-';
    const name = v.names?.[i];
    return name && noteNumber(name) === c ? name : noteName(c);
  }));
  const width = Math.max(2, ...words.flat().map((w) => w.length));
  const bars = barsFor(voices.find((v) => v.bars?.length)?.bars ?? [], steps);
  const named = voices.some((v) => v.wave !== 0) || /^\s*[a-z]+:/im.test(old);
  const waveWidth = Math.max(...voices.map((v) => WAVE_NAMES[v.wave].length)) + 2;
  const lines = words.map((ws, k) => {
    let s = named ? `${WAVE_NAMES[voices[k].wave]}:`.padEnd(waveWidth) : '';
    ws.forEach((w, i) => {
      if (bars.includes(i)) s += '| ';
      s += w.padEnd(width + 1);
    });
    return s.trimEnd();
  });
  if (!old.includes('\n') && lines.length === 1) return lines[0];
  const parts = old.split('\n');
  const indent = parts.slice(1).find((l) => l.trim())?.match(/^\s*/)[0] ?? (old.includes('\n') ? '  ' : '');
  const closing = parts.length > 1 && !parts.at(-1).trim() ? parts.at(-1) : '';
  return `\n${lines.map((l) => indent + l).join('\n')}\n${closing}`;
}

/** Bars kept where they were, and repeated at the same spacing past the old end. */
function barsFor(bars, steps) {
  if (!bars.length) return [];
  const every = bars[0];
  const regular = bars.every((b, i) => b === every * (i + 1));
  if (!regular) return bars.filter((b) => b < steps);
  const out = [];
  for (let b = every; b < steps; b += every) out.push(b);
  return out;
}
