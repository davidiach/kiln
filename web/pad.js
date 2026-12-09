// On-screen buttons and gamepads, for programs that read the keyboard.
//
// The compiler reports the keys a program reads with key_down(CONSTANT)
// (compile(...).keys). On a touch screen the page shows buttons for just
// those: a d-pad with the arrows it reads, and a button for each other key.
// A gamepad's d-pad and left stick press the arrows, and its A, B, X and Y
// buttons press the program's other keys in order (Start presses Enter if
// the program reads it). Both feed the Runner's held keys, next to the
// keyboard's.

export const ARROWS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
const isArrow = (code) => code in ARROWS;

/** The label of a key's button. */
export function keyLabel(code) {
  if (code === 32) return 'Space';
  if (code === 13) return 'Enter';
  if (code === 27) return 'Esc';
  if (code === 8) return 'Back';
  if (code === 9) return 'Tab';
  if (code === 16) return 'Shift';
  if (code >= 48 && code <= 57) return String.fromCharCode(code);
  if (code >= 65 && code <= 90) return String.fromCharCode(code);
  return `#${code}`;
}

/** Split a program's keys into the arrows (for the d-pad) and the rest (buttons, in order). */
export function padLayout(keys) {
  return { arrows: keys.filter(isArrow), actions: keys.filter((k) => !isArrow(k)) };
}

/**
 * The keys a gamepad holds: d-pad (buttons 12-15) and left stick give the
 * arrows; A, B, X, Y (0-3) give `actions` in order; Start (9) gives Enter if
 * the program reads it, else the first action.
 */
export function gamepadKeys(gp, actions) {
  const out = new Set();
  const pressed = (i) => !!gp.buttons?.[i]?.pressed;
  const [ax = 0, ay = 0] = gp.axes ?? [];
  if (pressed(14) || ax < -0.5) out.add(37);
  if (pressed(15) || ax > 0.5) out.add(39);
  if (pressed(12) || ay < -0.5) out.add(38);
  if (pressed(13) || ay > 0.5) out.add(40);
  [0, 1, 2, 3].forEach((b, i) => pressed(b) && actions[i] !== undefined && out.add(actions[i]));
  if (pressed(9)) {
    const start = actions.includes(13) ? 13 : actions[0];
    if (start !== undefined) out.add(start);
  }
  return out;
}

/**
 * The arrows a touch at (dx, dy) from the d-pad's center presses: one, or
 * two on a diagonal, out of those the program reads. Nothing near the center.
 */
export function dpadKeys(dx, dy, radius, arrows) {
  const r = Math.hypot(dx, dy);
  if (r < radius * 0.2) return [];
  const has = (k) => arrows.includes(k);
  const out = [];
  // a diagonal counts when the touch is within 22.5 degrees of it
  const along = (v) => Math.abs(v) / r > Math.sin(Math.PI / 8);
  if (along(dx) && dx < 0 && has(37)) out.push(37);
  if (along(dx) && dx > 0 && has(39)) out.push(39);
  if (along(dy) && dy < 0 && has(38)) out.push(38);
  if (along(dy) && dy > 0 && has(40)) out.push(40);
  if (out.length) return out;
  // only left and right (or only up and down) read: any touch picks the nearer one
  if (dx < 0 && has(37)) return [37];
  if (dx > 0 && has(39)) return [39];
  if (dy < 0 && has(38)) return [38];
  if (dy > 0 && has(40)) return [40];
  return [];
}

const ARROW_SVG = {
  38: 'M12 5l6 8H6z',
  40: 'M12 19l6-8H6z',
  37: 'M5 12l8-6v12z',
  39: 'M19 12l-8-6v12z',
};

/** Keep a finger's moves and release on the element it pressed, even off it. */
function capture(el, e) {
  try {
    el.setPointerCapture(e.pointerId);
  } catch {
    /* a pointer that's already gone */
  }
}

/** The buttons under the screen. `hold(code, down)` presses and releases keys. */
export class TouchPad {
  constructor(el, hold) {
    this.el = el;
    this.hold = hold;
    this.keys = [];
    this.held = new Map(); // pointerId -> keys it holds
  }

  /** Show buttons for `keys` (an empty list hides the pad). */
  setKeys(keys) {
    const same = keys.length === this.keys.length && keys.every((k, i) => k === this.keys[i]);
    if (same) return;
    this.releaseAll();
    this.keys = keys;
    const { arrows, actions } = padLayout(keys);
    this.el.textContent = '';
    if (arrows.length) {
      const pad = document.createElement('div');
      pad.className = `dpad${arrows.some((k) => k === 38 || k === 40) ? '' : ' flat'}${arrows.some((k) => k === 37 || k === 39) ? '' : ' tall'}`;
      pad.setAttribute('aria-label', 'Arrow keys');
      for (const k of arrows) {
        const s = document.createElement('span');
        s.className = `arrow ${ARROWS[k]}`;
        s.dataset.key = k;
        s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ARROW_SVG[k]}"/></svg>`;
        pad.append(s);
      }
      this.bindDpad(pad, arrows);
      this.el.append(pad);
    }
    if (actions.length) {
      const group = document.createElement('div');
      group.className = 'pad-actions';
      for (const k of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `pad-btn${keyLabel(k).length > 2 ? ' wide' : ''}`;
        b.textContent = keyLabel(k);
        b.dataset.key = k;
        this.bindButton(b, k);
        group.append(b);
      }
      this.el.append(group);
    }
  }

  show(visible) {
    if (!visible) this.releaseAll();
    this.el.hidden = !visible || !this.keys.length;
  }

  press(id, keys) {
    const before = this.held.get(id) ?? [];
    for (const k of before) if (!keys.includes(k)) this.hold(k, false);
    for (const k of keys) if (!before.includes(k)) this.hold(k, true);
    if (keys.length) this.held.set(id, keys);
    else this.held.delete(id);
    for (const s of this.el.querySelectorAll('[data-key]')) {
      // 'held', not 'down': the down arrow's own class is 'down'
      s.classList.toggle('held', [...this.held.values()].some((ks) => ks.includes(Number(s.dataset.key))));
    }
  }

  releaseAll() {
    for (const id of [...this.held.keys()]) this.press(id, []);
  }

  bindDpad(pad, arrows) {
    const at = (e) => {
      const r = pad.getBoundingClientRect();
      return dpadKeys(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2), Math.min(r.width, r.height) / 2, arrows);
    };
    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      capture(pad, e);
      this.press(e.pointerId, at(e));
    });
    pad.addEventListener('pointermove', (e) => this.held.has(e.pointerId) && this.press(e.pointerId, at(e)));
    const end = (e) => this.press(e.pointerId, []);
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('lostpointercapture', end);
  }

  bindButton(b, k) {
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      capture(b, e);
      this.press(e.pointerId, [k]);
    });
    const end = (e) => this.press(e.pointerId, []);
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
    b.addEventListener('lostpointercapture', end);
    b.addEventListener('contextmenu', (e) => e.preventDefault());
  }
}

/** True on a device whose main pointer is a finger. */
export const touchFirst = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** Pad CSS, shared by the playground and exported pages. */
export const PAD_CSS = `
.pad { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 10px 16px;
  touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
.pad[hidden] { display: none; }
.dpad { position: relative; width: 132px; height: 132px; border-radius: 50%; background: var(--pad-bg, rgba(127,127,127,0.14)); touch-action: none; }
.dpad.flat { height: 64px; width: 150px; border-radius: 32px; }
.dpad.tall { width: 64px; border-radius: 32px; }
.dpad .arrow { position: absolute; width: 44px; height: 44px; display: grid; place-items: center; border-radius: 10px;
  background: var(--pad-key, rgba(127,127,127,0.22)); color: var(--pad-ink, currentColor); pointer-events: none; }
.dpad .arrow svg { width: 22px; height: 22px; fill: currentColor; }
.dpad .up { left: calc(50% - 22px); top: 6px; }
.dpad .down { left: calc(50% - 22px); bottom: 6px; }
.dpad .left { top: calc(50% - 22px); left: 6px; }
.dpad .right { top: calc(50% - 22px); right: 6px; }
.dpad .arrow.held, .pad-btn.held { background: var(--pad-down, #2453d9); color: #fff; }
.pad-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 12px; }
.pad-btn { min-width: 60px; height: 60px; padding: 0 12px; border-radius: 30px; border: 0; font: 600 15px/1 system-ui, sans-serif;
  background: var(--pad-key, rgba(127,127,127,0.22)); color: var(--pad-ink, currentColor); touch-action: none; cursor: pointer; }
.pad-btn.wide { min-width: 84px; }
`;
