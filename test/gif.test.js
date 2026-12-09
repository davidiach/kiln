// The GIF encoder (src/gif.js), checked with an independent decoder
// (test/gifdecode.js), and the `kiln gif` command.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GifEncoder } from '../src/gif.js';
import { compile } from '../src/compiler.js';
import { instantiate } from '../src/runtime.js';
import { decodeGif } from './gifdecode.js';

const W = 32;
const H = 24;

/** An RGBA frame from a function (x, y) -> 0xRRGGBB. */
function frame(f, w = W, h = H) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = f(x, y);
      const o = (y * w + x) * 4;
      px[o] = c >> 16;
      px[o + 1] = (c >> 8) & 0xff;
      px[o + 2] = c & 0xff;
      px[o + 3] = 255;
    }
  }
  return px;
}

/** The largest per-channel difference between two RGBA frames (the second scaled up by `scale`). */
function maxDiff(a, b, w, h, scale = 1) {
  let worst = 0;
  for (let y = 0; y < h * scale; y++) {
    for (let x = 0; x < w * scale; x++) {
      const i = (Math.floor(y / scale) * w + Math.floor(x / scale)) * 4;
      const j = (y * w * scale + x) * 4;
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(a[i + c] - b[j + c]));
    }
  }
  return worst;
}

const rng = (seed) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

test('frames with few colors come back exactly, cropped to what changed', () => {
  const enc = new GifEncoder(W, H);
  const a = frame((x, y) => ((x + y) & 4 ? 0x102030 : 0xffcc00));
  const b = frame((x, y) => (x >= 5 && x < 9 && y >= 3 && y < 7 ? 0xff0000 : (x + y) & 4 ? 0x102030 : 0xffcc00));
  assert.equal(enc.addFrame(a, 0), true);
  assert.equal(enc.addFrame(b, 0.1), true);
  assert.equal(enc.addFrame(b, 0.2), false, 'an unchanged frame is not stored');
  assert.equal(enc.addFrame(a, 0.5), true);
  const d = decodeGif(enc.finish(0.75));
  assert.equal(d.width, W);
  assert.equal(d.height, H);
  assert.equal(d.loop, 0, 'loops forever');
  assert.equal(d.frames.length, 3);
  assert.deepEqual(d.frames.map((f) => f.delay), [10, 40, 25], 'the unchanged frame lengthens the one before');
  assert.deepEqual(d.frames[0].rect, [0, 0, W, H]);
  assert.deepEqual(d.frames[1].rect, [5, 3, 4, 4], 'only the changed rectangle is stored');
  assert.deepEqual(d.frames[2].rect, [5, 3, 4, 4]);
  assert.equal(d.frames.some((f) => f.local), false, 'three colors fit the global table');
  assert.equal(maxDiff(a, d.frames[0].rgba, W, H), 0);
  assert.equal(maxDiff(b, d.frames[1].rgba, W, H), 0);
  assert.equal(maxDiff(a, d.frames[2].rgba, W, H), 0);
});

test('unchanged pixels inside the rectangle are transparent', () => {
  const enc = new GifEncoder(W, H);
  enc.addFrame(frame(() => 0x000000), 0);
  // two dots far apart: the rectangle spans both, everything between is unchanged
  enc.addFrame(frame((x, y) => ((x === 1 && y === 1) || (x === 30 && y === 22) ? 0xffffff : 0)), 0.1);
  const bytes = enc.finish(0.2);
  const d = decodeGif(bytes);
  assert.deepEqual(d.frames[1].rect, [1, 1, 30, 22]);
  assert.equal(d.frames[1].transparent, 0, 'index 0 is transparent');
  assert.ok(bytes.length < 200, `${bytes.length} bytes`);
});

test('the global table grows with new colors; a frame whose colors do not fit gets its own', () => {
  const enc = new GifEncoder(W, H);
  enc.addFrame(frame(() => 0x111111), 0);
  enc.addFrame(frame((x) => (x < 16 ? 0x111111 : 0x222222)), 0.1);
  enc.addFrame(frame((x, y) => (x < 8 ? 0x333333 : x < 16 ? 0x111111 : 0x222222)), 0.2);
  // 600 colors: more than the table can ever hold
  const many = frame((x, y) => (x * 25) << 16 | (y * 10) << 8 | ((x + y) & 1) * 255);
  enc.addFrame(many, 0.3);
  const after = frame((x, y) => (x < 8 && y < 8 ? 0x444444 : (x * 25) << 16 | (y * 10) << 8 | ((x + y) & 1) * 255));
  enc.addFrame(after, 0.4);
  const d = decodeGif(enc.finish(0.5));
  assert.deepEqual(d.frames.map((f) => f.local), [false, false, false, true, false]);
  assert.equal(d.globalTable.length, 8, 'slot 0 plus four grays, rounded up to a power of two');
  assert.ok(maxDiff(many, d.frames[3].rgba, W, H) <= 24, 'median cut stays close');
  assert.equal(maxDiff(after, d.frames[4].rgba, W, H) <= 24, true);
});

test('more than 255 colors: median cut keeps a smooth gradient close', () => {
  const w = 256;
  const h = 64;
  const grad = frame((x, y) => (x << 16) | ((y * 4) << 8) | (255 - x), w, h);
  const enc = new GifEncoder(w, h);
  enc.addFrame(grad, 0);
  const d = decodeGif(enc.finish(0.1));
  assert.equal(d.frames.length, 1);
  assert.equal(d.loop, null, 'a single frame has no loop extension');
  let sum = 0;
  for (let i = 0; i < grad.length; i += 4) for (let c = 0; c < 3; c++) sum += Math.abs(grad[i + c] - d.frames[0].rgba[i + c]);
  // 16384 colors in 255: about 4 per channel on average is what 5-bit bins allow
  const mean = sum / (w * h * 3);
  assert.ok(mean < 4.5, `mean error ${mean.toFixed(2)}`);
  assert.ok(maxDiff(grad, d.frames[0].rgba, w, h) <= 16);
});

test('noise in 255 colors fills the LZW table again and again, and still comes back exactly', () => {
  const r = rng(7);
  const colors = Array.from({ length: 255 }, (_, i) => i * 0x010101 ^ 0x5a3c00);
  const w = 320;
  const h = 240;
  const enc = new GifEncoder(w, h);
  const frames = [];
  for (let k = 0; k < 3; k++) {
    const f = frame(() => colors[Math.floor(r() * 255)], w, h);
    frames.push(f);
    enc.addFrame(f, k / 10);
  }
  const d = decodeGif(enc.finish(0.3));
  frames.forEach((f, k) => assert.equal(maxDiff(f, d.frames[k].rgba, w, h), 0, `frame ${k}`));
});

test('scale makes square pixels; fps drops frames that come too soon', () => {
  const enc = new GifEncoder(W, H, { scale: 3, fps: 20 });
  const kept = [];
  for (let i = 0; i < 60; i++) {
    const f = frame((x, y) => ((x + i) % 8 < 4 ? 0x2040ff : 0xffffff) ^ (y & 1));
    if (enc.addFrame(f, i / 60)) kept.push(f);
  }
  const d = decodeGif(enc.finish(1));
  assert.equal(d.width, W * 3);
  assert.equal(d.height, H * 3);
  assert.equal(d.frames.length, 20, 'one second at 20 fps');
  assert.equal(d.frames.reduce((t, f) => t + f.delay, 0), 100);
  kept.forEach((f, k) => assert.equal(maxDiff(f, d.frames[k].rgba, W, H, 3), 0, `frame ${k}`));
});

test('every example records: frames decode to what the program drew', async () => {
  const dir = new URL('../examples/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.kiln'))) {
    const r = compile(readFileSync(new URL(file, dir), 'utf8'));
    assert.ok(r.ok, file);
    const inst = await instantiate(r, { print: () => {}, sound: () => {}, random: rng(3) });
    inst.main();
    const enc = new GifEncoder(inst.width, inst.height);
    const kept = [];
    for (let i = 0; i < 12; i++) {
      if (inst.hasFrame) inst.frame(i / 60);
      const px = inst.pixels(new Uint8ClampedArray(inst.width * inst.height * 4));
      if (enc.addFrame(px, i / 60)) kept.push(px);
    }
    const d = decodeGif(enc.finish(0.2));
    assert.equal(d.frames.length, kept.length, file);
    kept.forEach((px, k) => {
      const exact = !d.frames[k].local || new Set(Array.from({ length: px.length / 4 }, (_, i) => px[i * 4] << 16 | px[i * 4 + 1] << 8 | px[i * 4 + 2])).size <= 255;
      const err = maxDiff(px, d.frames[k].rgba, inst.width, inst.height);
      if (exact) assert.equal(err, 0, `${file} frame ${k}`);
      else assert.ok(err <= 24, `${file} frame ${k}: off by ${err}`);
    });
  }
});

test('kiln gif writes an animated GIF, or a still one for a program without frame()', () => {
  const cli = new URL('../bin/kiln.js', import.meta.url).pathname;
  const ex = (name) => new URL(`../examples/${name}.kiln`, import.meta.url).pathname;
  const tmp = mkdtempSync(join(tmpdir(), 'kiln-gif-'));
  try {
    const out = join(tmp, 'fire.gif');
    const res = spawnSync(process.execPath, [cli, 'gif', ex('fire'), '-t', '0.5', '--from', '0.5', '--scale', '1', '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /wrote .*fire\.gif \(15 frames, 320×240, \d+ KB\)/);
    const d = decodeGif(readFileSync(out));
    assert.equal(d.frames.length, 15);
    assert.equal(d.frames.reduce((t, f) => t + f.delay, 0), 50);

    const still = join(tmp, 'hello.gif');
    const res2 = spawnSync(process.execPath, [cli, 'gif', ex('hello'), '-o', still], { encoding: 'utf8' });
    assert.equal(res2.status, 0, res2.stderr);
    assert.match(res2.stdout, /\(1 frame, 640×480/);
    assert.equal(decodeGif(readFileSync(still)).frames.length, 1);

    const bad = spawnSync(process.execPath, [cli, 'gif', ex('hello'), '--scale', '0'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--scale a whole number from 1 to 8/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
