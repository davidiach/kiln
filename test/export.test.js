// Standalone pages: web/export.js builds them, web/player.js plays them (and
// doubles as their worker), `kiln html` writes them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compile } from '../src/compiler.js';
import { bundle, buildHTML } from '../scripts/build.js';
import { playerHTML } from '../web/export.js';

const player = bundle('web/player.js');
const example = (name) => compile(readFileSync(new URL(`../examples/${name}.kiln`, import.meta.url), 'utf8'));
const programOf = (html) => {
  const m = /<script>window\.KILN_PROGRAM = (.*?);<\/script>/.exec(html);
  assert.ok(m, 'the page carries the program');
  return JSON.parse(m[1]);
};

test('a page holds the module, its trap table and the player, in two inline scripts', () => {
  const r = example('dodge');
  const html = playerHTML({ name: 'dodge', compiled: r, player });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<title>dodge<\/title>/);
  assert.doesNotMatch(html, /<script[^>]+src=|<link /, 'nothing external');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  for (const s of scripts) new Function(s); // parses
  const p = programOf(html);
  assert.deepEqual(Uint8Array.from(atob(p.binary), (c) => c.charCodeAt(0)), r.binary);
  assert.deepEqual(p.traps, r.traps);
  assert.equal(p.width, 320);
  assert.equal(p.height, 240);
  assert.equal(p.sound, true, 'dodge makes sound');
});

test('only programs that make sound offer it', () => {
  const sound = (name) => programOf(playerHTML({ name, compiled: example(name), player })).sound;
  assert.equal(sound('plasma'), false);
  assert.equal(sound('sequencer'), true);
  assert.equal(sound('synth'), true, 'audio(t) counts');
});

test('the name is escaped, and so is anything in the data that could end the script', () => {
  const r = compile('fn main() { print("</script><b>"); }');
  const html = playerHTML({ name: '<b>"x" & y</b>', compiled: r, player });
  assert.match(html, /<title>&#60;b&#62;&#34;x&#34; &#38; y&#60;\/b&#62;<\/title>/);
  assert.equal(programOf(html).name, '<b>"x" & y</b>');
  assert.equal(html.match(/<\/script>/g).length, 2);
  assert.throws(() => playerHTML({ name: 'x', compiled: r, player: 'let s = "</script>";' }), /inline <script>/);
});

test('the player bundle is also the worker: started without a window, it runs the program', async () => {
  const posted = [];
  const self = { postMessage: (msg) => posted.push(msg) };
  new Function('self', player)(self);
  assert.equal(typeof self.onmessage, 'function');
  const r = compile('var n = 0;\nfn main() { print("hi"); }\nfn frame(t: float) { n += 1; pixel(1, 1, 0xff0000); }');
  const program = { binary: r.binary, traps: r.traps, positions: r.positions, width: r.width, height: r.height };
  const input = { mouseX: 0, mouseY: 0, mouseDown: false, keys: [] };
  await self.onmessage({ data: { type: 'start', t: 0, program, input, sampleRate: 48000 } });
  const ready = posted.find((m) => m.type === 'ready');
  assert.ok(ready, JSON.stringify(posted.map((m) => m.type)));
  assert.deepEqual(ready.lines, ['hi']);
  assert.equal(ready.hasFrame, true);
  await self.onmessage({ data: { type: 'frame', t: 1 / 60, input } });
  const frame = posted.find((m) => m.type === 'frame');
  assert.deepEqual([...frame.pixels.subarray((320 + 1) * 4, (320 + 1) * 4 + 4)], [255, 0, 0, 255]);
});

test('the playground carries the player for its Export button; kiln html writes a page', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kiln-html-'));
  try {
    const cli = new URL('../bin/kiln.js', import.meta.url).pathname;
    const out = join(tmp, 'game.html');
    const res = spawnSync(process.execPath, [cli, 'html', new URL('../examples/sand.kiln', import.meta.url).pathname, '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /wrote .*game\.html \(\d+ KB, with \d+ bytes of wasm\)/);
    const html = readFileSync(out, 'utf8');
    assert.match(html, /<title>sand<\/title>/);
    // the player is the runtime, the host, the runner, audio and the touch pad: no compiler, no debugger
    assert.ok(html.length < 128 * 1024, `${html.length} bytes`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.match(buildHTML(), /window\.KILN_PLAYER = "/);
});
