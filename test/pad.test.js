// Touch controls and gamepads: the keys a program reads, and how buttons,
// d-pad touches and gamepads turn into them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../src/compiler.js';
import { gamepadKeys, dpadKeys, keyLabel, padLayout, ARROWS, PAD_CSS } from '../web/pad.js';
import { playerHTML } from '../web/export.js';

const keysOf = (src) => {
  const r = compile(src);
  assert.ok(r.ok, r.errors?.map((e) => e.message).join('\n'));
  return { keys: r.keys, anyKey: r.anyKey };
};

test('the compiler reports the keys a program reads with constants', () => {
  assert.deepEqual(keysOf(readFileSync(new URL('../examples/dodge.kiln', import.meta.url), 'utf8')), { keys: [32, 37, 39], anyKey: false });
  // a key read in a function that gets inlined still counts; one in a function nothing calls doesn't
  assert.deepEqual(keysOf(`
    fn jumping() -> bool { return key_down(KEY_UP) || key_down(90); }
    fn unused() -> bool { return key_down(88); }
    fn frame(t: float) { if jumping() { print(1); } }`), { keys: [38, 90], anyKey: false });
  // a computed key: the page can't know which, so it says so
  assert.deepEqual(keysOf('fn frame(t: float) { for k in 0..3 { if key_down(49 + k) { print(k); } } }'), { keys: [], anyKey: true });
  assert.deepEqual(keysOf('fn main() { print(1); }'), { keys: [], anyKey: false });
});

test('exported pages carry the keys for their buttons', () => {
  const compiled = compile('fn frame(t: float) { if key_down(KEY_LEFT) || key_down(KEY_SPACE) { print(1); } }');
  assert.ok(compiled.ok);
  const html = playerHTML({ name: 'keys', compiled, player: '/* player */' });
  assert.match(html, /"keys":\[32,37\]/);
  assert.match(html, /<div class="pad" id="pad" hidden><\/div>/);
});

test('arrows go on the d-pad, other keys get buttons with readable labels', () => {
  assert.deepEqual(padLayout([13, 32, 37, 39, 90]), { arrows: [37, 39], actions: [13, 32, 90] });
  assert.deepEqual([32, 13, 90, 52, 27, 200].map(keyLabel), ['Space', 'Enter', 'Z', '4', 'Esc', '#200']);
});

test('a touch on the d-pad presses the arrow it points at, or two on a diagonal', () => {
  const all = [37, 38, 39, 40];
  assert.deepEqual(dpadKeys(0, 0, 60, all), []);
  assert.deepEqual(dpadKeys(50, 0, 60, all), [39]);
  assert.deepEqual(dpadKeys(-50, 3, 60, all), [37]);
  assert.deepEqual(dpadKeys(0, -50, 60, all), [38]);
  assert.deepEqual(dpadKeys(35, 35, 60, all), [39, 40]);
  assert.deepEqual(dpadKeys(-30, -35, 60, all), [37, 38]);
  // with only left and right, a touch above the middle still picks a side
  assert.deepEqual(dpadKeys(20, -50, 60, [37, 39]), [39]);
  assert.deepEqual(dpadKeys(-5, 50, 60, [37, 39]), [37]);
});

test("a gamepad's d-pad and stick press the arrows; its buttons press the program's other keys", () => {
  const pad = (pressed = [], axes = [0, 0]) => ({ buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i) })), axes });
  const sorted = (s) => [...s].sort((a, b) => a - b);
  assert.deepEqual(sorted(gamepadKeys(pad(), [32])), []);
  assert.deepEqual(sorted(gamepadKeys(pad([14, 12]), [32])), [37, 38]);
  assert.deepEqual(sorted(gamepadKeys(pad([], [0.9, 0.1]), [32])), [39]);
  assert.deepEqual(sorted(gamepadKeys(pad([], [-0.2, 0.8]), [32])), [40]);
  assert.deepEqual(sorted(gamepadKeys(pad([0]), [32, 90])), [32]);
  assert.deepEqual(sorted(gamepadKeys(pad([1]), [32, 90])), [90]);
  assert.deepEqual(sorted(gamepadKeys(pad([3]), [32, 90])), [], 'Y has no key here');
  assert.deepEqual(sorted(gamepadKeys(pad([9]), [32, 13])), [13], 'Start is Enter when the program reads it');
  assert.deepEqual(sorted(gamepadKeys(pad([9]), [82])), [82]);
  assert.deepEqual(sorted(gamepadKeys({ buttons: [], axes: [] }, [32])), []);
});

test("a held button is marked 'held', which no arrow is named", () => {
  // the down arrow's class is 'down', so a pressed state called 'down' lit it up for good
  assert.ok(!Object.values(ARROWS).includes('held'));
  assert.match(PAD_CSS, /\.dpad \.arrow\.held, \.pad-btn\.held \{/);
  for (const dir of Object.values(ARROWS)) assert.doesNotMatch(PAD_CSS, new RegExp(`\\.arrow\\.${dir}\\b`));
});
