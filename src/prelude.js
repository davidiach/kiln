// The Kiln standard prelude. It is ordinary Kiln code compiled together with
// every program; anything a program doesn't use is stripped from the output.

import { packedFont } from './font.js';

export const WIDTH = 320;
export const HEIGHT = 240;

const font = packedFont();
const fontRows = [];
for (let i = 0; i < font.length; i += 8) fontRows.push('  ' + font.slice(i, i + 8).map((v) => '0x' + v.toString(16).padStart(4, '0')).join(', ') + ',');

export const PRELUDE = `// ---- Kiln prelude: written in Kiln ----

const WIDTH = ${WIDTH};
const HEIGHT = ${HEIGHT};
const PI = 3.141592653589793;
const TAU = 6.283185307179586;

const KEY_LEFT = 37;
const KEY_UP = 38;
const KEY_RIGHT = 39;
const KEY_DOWN = 40;
const KEY_SPACE = 32;
const KEY_ENTER = 13;

const WAVE_SQUARE = 0;
const WAVE_TRIANGLE = 1;
const WAVE_SAW = 2;
const WAVE_SINE = 3;
const WAVE_NOISE = 4;

// The framebuffer. Colors are 0xRRGGBB.
var screen: [int; WIDTH * HEIGHT];

// ---- color

fn rgb(r: int, g: int, b: int) -> int {
  return (clamp(r, 0, 255) << 16) | (clamp(g, 0, 255) << 8) | clamp(b, 0, 255);
}

// Channels as floats in 0..1.
fn rgbf(r: float, g: float, b: float) -> int {
  return rgb((r * 255.99) as int, (g * 255.99) as int, (b * 255.99) as int);
}

// Hue, saturation, value, all in 0..1 (hue wraps around).
fn hsv(h: float, s: float, v: float) -> int {
  let hh = fract(h) * 6.0;
  let i = hh as int;
  let f = hh - i as float;
  let p = v * (1.0 - s);
  let q = v * (1.0 - s * f);
  let u = v * (1.0 - s * (1.0 - f));
  if i == 0 { return rgbf(v, u, p); }
  if i == 1 { return rgbf(q, v, p); }
  if i == 2 { return rgbf(p, v, u); }
  if i == 3 { return rgbf(p, q, v); }
  if i == 4 { return rgbf(u, p, v); }
  return rgbf(v, p, q);
}

// Blend two colors; t = 0 gives a, t = 1 gives b.
fn blend(a: int, b: int, t: float) -> int {
  let r = mix(((a >> 16) & 255) as float, ((b >> 16) & 255) as float, t);
  let g = mix(((a >> 8) & 255) as float, ((b >> 8) & 255) as float, t);
  let bl = mix((a & 255) as float, (b & 255) as float, t);
  return rgb(r as int, g as int, bl as int);
}

// ---- drawing

fn pixel(x: int, y: int, color: int) {
  if x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT {
    screen[y * WIDTH + x] = color;
  }
}

fn get_pixel(x: int, y: int) -> int {
  if x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT {
    return screen[y * WIDTH + x];
  }
  return 0;
}

fn clear(color: int) {
  for i in 0..WIDTH * HEIGHT {
    screen[i] = color;
  }
}

fn rect(x: int, y: int, w: int, h: int, color: int) {
  let x0 = max(x, 0);
  let x1 = min(x + w, WIDTH);
  for yy in max(y, 0)..min(y + h, HEIGHT) {
    for xx in x0..x1 {
      screen[yy * WIDTH + xx] = color;
    }
  }
}

fn circle(cx: int, cy: int, r: int, color: int) {
  for dy in -r..=r {
    for dx in -r..=r {
      if dx * dx + dy * dy <= r * r + r {
        pixel(cx + dx, cy + dy, color);
      }
    }
  }
}

// Bresenham's line algorithm.
fn line(x0: int, y0: int, x1: int, y1: int, color: int) {
  let dx = abs(x1 - x0);
  let dy = -abs(y1 - y0);
  let sx = x0 < x1 ? 1 : -1;
  let sy = y0 < y1 ? 1 : -1;
  var err = dx + dy;
  var x = x0;
  var y = y0;
  var steps = 0;
  while steps < 4096 {
    pixel(x, y, color);
    if x == x1 && y == y1 { break; }
    let e2 = 2 * err;
    if e2 >= dy { err += dy; x += sx; }
    if e2 <= dx { err += dx; y += sy; }
    steps += 1;
  }
}

// ---- text (3x5 pixel font, 4 pixels per character)

let FONT = [
${fontRows.join('\n')}
];

fn glyph(x: int, y: int, ch: int, color: int) {
  var c = ch;
  if c >= 97 && c <= 122 { c -= 32; }
  if c < 32 || c > 95 { return; }
  let bits = FONT[c - 32];
  for row in 0..5 {
    for col in 0..3 {
      if (bits >> (14 - row * 3 - col)) & 1 == 1 {
        pixel(x + col, y + row, color);
      }
    }
  }
}

fn text(x: int, y: int, s: str, color: int) {
  for i in 0..len(s) {
    glyph(x + i * 4, y, s[i], color);
  }
}

fn text_width(s: str) -> int {
  return len(s) * 4 - 1;
}

// Text drawn with size x size blocks per font pixel.
fn text_big(x: int, y: int, s: str, size: int, color: int) {
  for i in 0..len(s) {
    var c = s[i];
    if c >= 97 && c <= 122 { c -= 32; }
    if c < 32 || c > 95 { continue; }
    let bits = FONT[c - 32];
    for row in 0..5 {
      for col in 0..3 {
        if (bits >> (14 - row * 3 - col)) & 1 == 1 {
          rect(x + (i * 4 + col) * size, y + row * size, size, size, color);
        }
      }
    }
  }
}

fn number(x: int, y: int, n: int, color: int) {
  var v = n;
  var cx = x;
  if v < 0 {
    glyph(cx, y, 45, color);
    cx += 4;
    v = -v;
  }
  var digits = 1;
  var t = v;
  while t >= 10 {
    t /= 10;
    digits += 1;
  }
  for i in 0..digits {
    glyph(cx + (digits - 1 - i) * 4, y, 48 + v % 10, color);
    v /= 10;
  }
}

// ---- sound

// Play a sound now. The pitch slides from freq to to_freq (in Hz) over its
// length; pass the same value twice for a steady tone. For WAVE_NOISE the
// "pitch" is how bright the noise is. Volume is 0..1.
fn sound(wave: int, freq: float, to_freq: float, seconds: float, volume: float) {
  __sound(now(), wave, freq, to_freq, seconds, volume);
}

// Schedule a sound at an exact time, on the same clock as frame(t) and now().
// Scheduling slightly ahead keeps music in time even when a frame runs late.
fn sound_at(time: float, wave: int, freq: float, to_freq: float, seconds: float, volume: float) {
  __sound(time, wave, freq, to_freq, seconds, volume);
}

fn beep(freq: float, seconds: float) {
  sound(WAVE_SQUARE, freq, freq, seconds, 0.3);
}

// The frequency of a MIDI note number: 60 is middle C, 69 is A (440 Hz).
fn note(n: int) -> float {
  return 440.0 * pow(2.0, (n - 69) as float / 12.0);
}

// ---- math

fn fract(x: float) -> float {
  return x - floor(x);
}

fn mix(a: float, b: float, t: float) -> float {
  return a + (b - a) * t;
}

fn smoothstep(e0: float, e1: float, x: float) -> float {
  let t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

fn sign(x: float) -> float {
  return x > 0.0 ? 1.0 : (x < 0.0 ? -1.0 : 0.0);
}

// ---- deterministic randomness

fn hash(n: int) -> int {
  var x = n * 0x27d4eb2d;
  x = (x ^ (x >>> 15)) * 0x2c1b3c6d;
  x = (x ^ (x >>> 12)) * 0x297a2d39;
  return x ^ (x >>> 15);
}

fn hash2(x: int, y: int) -> int {
  return hash(x * 374761393 + y * 668265263);
}

// A float in 0..1 determined by an int.
fn hashf(n: int) -> float {
  return (hash(n) >>> 8) as float / 16777216.0;
}

// Smooth 2D value noise in 0..1.
fn noise(x: float, y: float) -> float {
  let ix = floor(x) as int;
  let iy = floor(y) as int;
  let fx = x - floor(x);
  let fy = y - floor(y);
  let ux = fx * fx * (3.0 - 2.0 * fx);
  let uy = fy * fy * (3.0 - 2.0 * fy);
  let a = (hash2(ix, iy) >>> 8) as float / 16777216.0;
  let b = (hash2(ix + 1, iy) >>> 8) as float / 16777216.0;
  let c = (hash2(ix, iy + 1) >>> 8) as float / 16777216.0;
  let d = (hash2(ix + 1, iy + 1) >>> 8) as float / 16777216.0;
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

// Fractal noise: several octaves of noise() added together.
fn fbm(x: float, y: float, octaves: int) -> float {
  var sum = 0.0;
  var amp = 0.5;
  var px = x;
  var py = y;
  for i in 0..octaves {
    sum += amp * noise(px, py);
    px = px * 2.0 + 17.0;
    py = py * 2.0 + 31.0;
    amp *= 0.5;
  }
  return sum;
}

// ---- sprites: pixel art written in the code with sprite(\`...\`)

// The colors of every sprite in the program, one int per pixel (-1 for
// none). The compiler fills it in.
let __sprite_pixels = [-1];

// w by h pixels, whose colors start at __sprite_pixels[at].
struct Sprite { w: int, h: int, at: int }

impl Sprite {
  // Draw it with its top-left corner at (x, y).
  fn draw(self, x: int, y: int) {
    for j in max(-y, 0)..min(self.h, HEIGHT - y) {
      let from = self.at + j * self.w;
      let to = (y + j) * WIDTH + x;
      for i in max(-x, 0)..min(self.w, WIDTH - x) {
        let c = __sprite_pixels[from + i];
        if c >= 0 { screen[to + i] = c; }
      }
    }
  }

  // Mirrored left to right: the same character facing the other way.
  fn draw_flipped(self, x: int, y: int) {
    for j in max(-y, 0)..min(self.h, HEIGHT - y) {
      let from = self.at + j * self.w + self.w - 1;
      let to = (y + j) * WIDTH + x;
      for i in max(-x, 0)..min(self.w, WIDTH - x) {
        let c = __sprite_pixels[from - i];
        if c >= 0 { screen[to + i] = c; }
      }
    }
  }

  // Each pixel drawn as a size by size square.
  fn draw_scaled(self, x: int, y: int, size: int) {
    for j in 0..self.h {
      for i in 0..self.w {
        let c = __sprite_pixels[self.at + j * self.w + i];
        if c >= 0 { rect(x + i * size, y + j * size, size, size, c); }
      }
    }
  }

  // Scaled, and mirrored left to right.
  fn draw_scaled_flipped(self, x: int, y: int, size: int) {
    for j in 0..self.h {
      for i in 0..self.w {
        let c = __sprite_pixels[self.at + j * self.w + self.w - 1 - i];
        if c >= 0 { rect(x + i * size, y + j * size, size, size, c); }
      }
    }
  }

  // Its shape in one color: a flash when something is hit, or a shadow.
  fn draw_color(self, x: int, y: int, color: int) {
    for j in max(-y, 0)..min(self.h, HEIGHT - y) {
      let from = self.at + j * self.w;
      let to = (y + j) * WIDTH + x;
      for i in max(-x, 0)..min(self.w, WIDTH - x) {
        if __sprite_pixels[from + i] >= 0 { screen[to + i] = color; }
      }
    }
  }

  // The color of its pixel (i, j), or -1 where it has none (or outside it).
  fn pixel(self, i: int, j: int) -> int {
    if i < 0 || i >= self.w || j < 0 || j >= self.h { return -1; }
    return __sprite_pixels[self.at + j * self.w + i];
  }
}

// ---- tunes: music written in the code with tune(\`...\`)

// The notes of every tune in the program, 5 ints a note: the step it starts
// on, how many steps it lasts, its MIDI note, its wave and its voice, in the
// order they start. The compiler fills it in.
let __tune_notes = [0];

// The stretch of the program's clock that tunes start notes in during this
// frame: from where the last frame's stopped to a moment from now.
var __tune_now = -1.0;
var __tune_from = 0.0;
var __tune_to = 0.0;

// steps long, in voices that play together. Its notes are the count of them
// starting at __tune_notes[at], and a step lasts step seconds.
struct Tune { steps: int, voices: int, at: int, count: int, step: float }

impl Tune {
  // Play it once, starting at time start. Call it every frame while it should
  // be heard: each frame starts the notes due before the next one, so the
  // music stops when the calls do, and an edit to the tune is heard at once.
  fn play(self, start: float, volume: float) {
    self.__play(start, volume, false);
  }

  // Play it over and over from time start. Call it every frame too.
  fn loop(self, start: float, volume: float) {
    self.__play(start, volume, true);
  }

  // Start its notes that fall in this frame's stretch of time.
  fn __play(self, start: float, volume: float, again: bool) {
    let t = now();
    if t != __tune_now {
      // a new frame carries on where the last one stopped, unless that has
      // passed (frames without music) or is ahead (the clock went back)
      if __tune_to >= t && __tune_to <= t + 0.1 { __tune_from = __tune_to; } else { __tune_from = t; }
      __tune_to = t + 0.1;
      __tune_now = t;
    }
    let from = max(__tune_from, start);
    let to = __tune_to;
    if from >= to { return; }
    let length = self.steps as float * self.step;
    var k = 0;
    if again { k = max(floor((from - start) / length) as int, 0); }
    while start + k as float * length < to && (again || k == 0) {
      let base = start + k as float * length;
      for n in 0..self.count {
        let i = self.at + n * 5;
        let at = base + __tune_notes[i] as float * self.step;
        if at >= to { break; }
        if at >= from {
          let f = note(__tune_notes[i + 2]);
          sound_at(at, __tune_notes[i + 3], f, f, __tune_notes[i + 1] as float * self.step, volume);
        }
      }
      k += 1;
    }
  }

  // How long it lasts, in seconds.
  fn seconds(self) -> float {
    return self.steps as float * self.step;
  }

  // The step it's on at time t, playing over and over since start (-1
  // before start). Move things in time with the music with it.
  fn step_at(self, start: float, t: float) -> int {
    if t < start { return -1; }
    return ((t - start) / self.step) as int % self.steps;
  }

  // The MIDI note sounding in a voice (0 is the first) at a step, held ones
  // too, or -1 for none.
  fn note_at(self, voice: int, step: int) -> int {
    for n in 0..self.count {
      let i = self.at + n * 5;
      if __tune_notes[i] > step { break; }
      if __tune_notes[i + 4] == voice && step < __tune_notes[i] + __tune_notes[i + 1] { return __tune_notes[i + 2]; }
    }
    return -1;
  }
}

// ---- tilemaps: levels drawn in the code with tilemap(\`...\`, tiles)

// The cells of every map in the program, one int per cell: its tile (0 is
// the first), or -1 for none. The program can change them, and __map_start
// keeps them as the code has them. The compiler fills both in.
var __map_cells = [-1];
let __map_start = [-1];

// The tiles of every map, one list after another.
let __map_tiles = [Sprite(0, 0, 0)];

// w by h cells, each tw by th pixels. Its cells start at __map_cells[at], and
// its tile_count tiles at __map_tiles[first_tile].
struct Tilemap { w: int, h: int, tw: int, th: int, at: int, first_tile: int, tile_count: int }

impl Tilemap {
  // Draw it with its top-left corner at (x, y). Only the cells on the screen
  // are drawn, so a map can be much bigger than the screen and scroll.
  fn draw(self, x: int, y: int) {
    for j in max(-y / self.th, 0)..min(self.h, (HEIGHT - y + self.th - 1) / self.th) {
      for i in max(-x / self.tw, 0)..min(self.w, (WIDTH - x + self.tw - 1) / self.tw) {
        let v = __map_cells[self.at + j * self.w + i];
        if v >= 0 && v < self.tile_count {
          __map_tiles[self.first_tile + v].draw(x + i * self.tw, y + j * self.th);
        }
      }
    }
  }

  // The tile in cell (i, j), or -1 where it's empty (or outside the map).
  fn tile(self, i: int, j: int) -> int {
    if i < 0 || i >= self.w || j < 0 || j >= self.h { return -1; }
    return __map_cells[self.at + j * self.w + i];
  }

  // Put tile v in cell (i, j), or -1 to empty it. Outside the map, nothing happens.
  fn set(self, i: int, j: int, v: int) {
    if i < 0 || i >= self.w || j < 0 || j >= self.h { return; }
    __map_cells[self.at + j * self.w + i] = v;
  }

  // The tile under the point (x, y), counted in pixels from the map's
  // top-left corner: what's under a player, say.
  fn tile_at(self, x: int, y: int) -> int {
    if x < 0 || y < 0 { return -1; }
    return self.tile(x / self.tw, y / self.th);
  }

  // How many cells hold tile v (-1 counts the empty ones).
  fn count(self, v: int) -> int {
    var n = 0;
    for k in self.at..self.at + self.w * self.h {
      if __map_cells[k] == v { n += 1; }
    }
    return n;
  }

  // Put every cell back as the code has it: start the level again.
  fn reset(self) {
    for k in self.at..self.at + self.w * self.h {
      __map_cells[k] = __map_start[k];
    }
  }
}
`;
