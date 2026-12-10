// Drives a running program: owns the worker, the frame loop, the canvas,
// input forwarding, and a watchdog that kills programs that hang.

import { createHost } from './host.js';
import { withSourceMapURL, sourceMapDataURL } from '../src/wasm.js';
import { gamepadKeys } from './pad.js';

const KEYMAP = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32, Enter: 13, Escape: 27, Shift: 16 };
const START_LIMIT_MS = 10000;
const FRAME_LIMIT_MS = 3000;

export class Runner {
  constructor({ canvas, width, height, workerSource, audio, onPrint, onError, onState, onSwap, onSnapshot, onProfile, onTimeline, onDebug, onBreak, hostOptions }) {
    this.audio = audio;
    this.canvas = canvas;
    this.width = width;
    this.height = height;
    this.ctx = canvas.getContext('2d');
    this.image = this.ctx.createImageData(width, height);
    this.workerSource = workerSource;
    this.onPrint = onPrint;
    this.onError = onError;
    this.onState = onState;
    this.onSwap = onSwap;
    // The State tab: snapshots of the program's globals and arrays, taken
    // after a frame while `wantSnapshots` is on, and values to set.
    this.onSnapshot = onSnapshot;
    this.wantSnapshots = false;
    this.lastSnapshot = 0;
    this.pokes = [];
    // The Profile tab: statement counts of a program compiled with
    // { profile: true }, collected every half second while `wantProfile` is on.
    this.onProfile = onProfile;
    this.wantProfile = false;
    // Called with the RGBA pixels of every frame shown, while set (the GIF recorder).
    this.onPixels = null;
    // Pausing and rewinding: while paused no frames run, and the worker can
    // show any frame of its history. `timeline` is { first, cur, last, t, tLast }.
    this.onTimeline = onTimeline;
    // Stepping through the frame shown, while paused: where each step stopped.
    this.onDebug = onDebug;
    // A frame of a build with breakpoints ran one of their lines ({ line }), or a frame
    // changed a global in `watched` ({ watch: name }): it pauses after that frame.
    this.onBreak = onBreak;
    this.watched = [];
    this.hostOptions = hostOptions; // for createHost(), when the program runs on this thread
    this.paused = false;
    this.timeline = null;
    this.queue = []; // pause, seek and resume messages waiting for the worker
    this.lastT = 0; // the time of the last frame that ran
    this.lastProfile = 0;
    // `clicked` and `tapped` latch presses until a frame has seen them, so a
    // click or key tap shorter than one frame still reaches the program.
    this.input = { mouseX: width / 2, mouseY: height / 2, mouseDown: false, clicked: false, keys: new Set(), tapped: new Set() };
    // Keys held by on-screen buttons (hold()) and by gamepads, next to the keyboard's.
    // A gamepad's face buttons press `actionKeys`: the program's keys other than arrows.
    this.held = new Set();
    this.padHeld = new Set();
    this.actionKeys = [32, 13];
    this.t0 = performance.now();
    this.worker = null;
    this.useWorker = !!workerSource && typeof Worker !== 'undefined';
    this.state = 'idle';
    this.frames = 0;
    this.fpsSince = performance.now();
    this.clear();
    this.bindInput();
    requestAnimationFrame((now) => this.loop(now));
    setInterval(() => this.watchdog(), 250);
  }

  clear() {
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, this.width, this.height);
  }

  setState(state, extra = {}) {
    this.state = state;
    this.onState?.({ state, ...extra });
  }

  /** Start a compiled program. Live edits keep the clock running so animations don't jump. */
  start(compiled, { resetTime = true } = {}) {
    this.kill();
    this.audio?.reset();
    this.stats = { startedAt: performance.now(), sounds: 0, maxSounds: 0, notes: new Set() };
    if (resetTime) this.t0 = performance.now();
    this.unpause();
    this.program = this.programOf(compiled);
    this.hasFrame = false;
    this.ready = false;
    this.worker = this.spawn();
    this.setState('starting');
    this.hasAudio = false;
    this.sampleRate = this.audio?.sampleRate ?? 48000;
    this.send({ type: 'start', t: this.now(), program: this.program, input: this.inputMessage(), sampleRate: this.sampleRate }, START_LIMIT_MS);
  }

  /**
   * Live reload: hand a new version of the program to the one that is
   * running, which keeps its state (see transferState in runtime.js) and
   * goes on with the next frame instead of starting over. Returns false when
   * there is nothing running to take it over: start() it instead.
   * With `keep`, `compiled` is the same program, only with other breakpoints:
   * the worker keeps the history to rewind through, if the state fits.
   */
  swap(compiled, { keep = false } = {}) {
    if (!this.worker || !this.ready || (this.state !== 'running' && this.state !== 'paused') || !compiled.state || !this.program.state) return false;
    this.pendingSwap = this.programOf(compiled);
    this.pendingKeep = keep && (this.pendingKeep ?? true); // an edit waiting to go in starts the history again anyway
    return true;
  }

  /** What the worker needs of a compile() result. */
  programOf(compiled) {
    // The running binary carries its source map, so devtools can show and
    // step through the Kiln source; positions let runtime errors name a line.
    const binary = compiled.sourceMap ? withSourceMapURL(compiled.binary, sourceMapDataURL(compiled.sourceMap)) : compiled.binary;
    return { binary, traps: compiled.traps, positions: compiled.positions, state: compiled.state, profile: compiled.profile, width: compiled.width, height: compiled.height };
  }

  /** Set a global (int, float or bool) of the running program before its next frame. */
  poke(name, value) {
    this.pokes.push({ name, value });
  }

  stop() {
    this.kill();
    this.unpause();
    this.audio?.reset();
    this.setState('stopped');
  }

  /** Stop running frames; the worker keeps the history to rewind through. */
  pause() {
    if (this.state !== 'running' || !this.worker || !this.ready || !(this.hasFrame || this.hasAudio)) return false;
    this.paused = true;
    this.audio?.reset();
    this.queue.push({ type: 'pause' });
    this.setState('paused');
    return true;
  }

  /** Show frame `frame` of the history (while paused). */
  seek(frame) {
    if (!this.paused) return;
    this.queue = this.queue.filter((m) => m.type !== 'seek'); // only the latest matters
    this.queue.push({ type: 'seek', frame });
  }

  /**
   * While paused, run the frame shown again up to the statement `goal` picks
   * (see debugFrame in src/debug.js), with `compiled`, a { debug: true } build
   * of the program, given the first time. onDebug gets where it stopped.
   */
  debug(compiled, goal) {
    if (!this.paused) return false;
    const msg = { type: 'debug', goal };
    if (compiled) msg.program = { ...this.programOf(compiled), debug: compiled.debug };
    this.queue.push(msg);
    return true;
  }

  /** Stop stepping: the frame shown is drawn whole again. */
  endDebug() {
    if (this.paused) this.queue.push({ type: 'debug-end' });
  }

  /** Go on from the frame shown; the clock picks up at its time. */
  resume() {
    if (!this.paused) return;
    this.queue = this.queue.filter((m) => m.type !== 'seek');
    this.queue.push({ type: 'resume' });
    this.paused = false;
    this.timeline = null;
    this.onTimeline?.(null);
    this.setState('running', { fps: this.fps });
  }

  unpause() {
    const was = this.paused || this.timeline;
    this.paused = false;
    this.timeline = null;
    this.queue = [];
    if (was) this.onTimeline?.(null);
  }

  /** Wall-clock seconds since the current program was (re)started. */
  elapsed() {
    return this.stats ? (performance.now() - this.stats.startedAt) / 1000 : 0;
  }

  /** The program's clock, in seconds. */
  now() {
    return (performance.now() - this.t0) / 1000;
  }

  kill() {
    this.worker?.terminate();
    this.worker = null;
    this.busy = false;
    this.pendingSwap = null;
    this.pendingKeep = null;
  }

  spawn() {
    if (this.useWorker) {
      try {
        const url = URL.createObjectURL(new Blob([this.workerSource], { type: 'text/javascript' }));
        const w = new Worker(url);
        URL.revokeObjectURL(url);
        let heard = false;
        w.onmessage = (e) => {
          heard = true;
          if (w === this.worker) this.receive(e.data);
        };
        w.onerror = (e) => {
          e.preventDefault?.();
          if (w !== this.worker) return;
          if (!heard) {
            // Workers are unavailable here (e.g. a strict sandbox): run inline instead.
            this.useWorker = false;
            this.start({ ...this.program, binary: this.program.binary }, { resetTime: false });
          } else {
            this.fail({ message: e.message || 'worker crashed' });
          }
        };
        return w;
      } catch {
        this.useWorker = false;
      }
    }
    const handle = { dead: false };
    const host = createHost((msg) => queueMicrotask(() => !handle.dead && handle === this.worker && this.receive(msg)), this.hostOptions);
    handle.postMessage = (m) => host.handle(m);
    handle.terminate = () => (handle.dead = true);
    return handle;
  }

  send(msg, limit) {
    this.busy = true;
    this.sentAt = performance.now();
    this.limit = limit;
    const transfer = msg.type === 'start' && this.useWorker ? [] : undefined;
    this.worker.postMessage(msg, transfer);
  }

  receive(msg) {
    this.busy = false;
    if (msg.lines?.length || msg.dropped) this.onPrint?.(msg.lines, msg.dropped);
    if (msg.state) this.onSnapshot?.(msg.state, msg.pokeErrors ?? []);
    if (msg.profile) this.onProfile?.(msg.profile, this.program);
    if (msg.sounds?.length) {
      this.stats.sounds += msg.sounds.length;
      this.stats.maxSounds = Math.max(this.stats.maxSounds, msg.sounds.length);
      // the notes heard (as MIDI numbers), for the tour's checks
      for (const s of msg.sounds) if (s.wave !== 4) this.stats.notes.add(Math.round(69 + 12 * Math.log2(s.freq / 440)));
      this.audio?.play(msg.sounds, msg.t);
    }
    if (msg.audio) this.audio?.stream(msg.audio, msg.t);
    if (msg.pixels) {
      this.image.data.set(msg.pixels);
      this.ctx.putImageData(this.image, 0, 0);
      this.onPixels?.(this.image.data);
    }
    if (msg.type === 'ready') {
      this.ready = true;
      this.hasFrame = msg.hasFrame;
      this.hasAudio = msg.hasAudio; // audio(t) keeps a program running even without frame()
      if (!msg.hasScreen && !msg.hasFrame) this.clear();
      this.setState(msg.hasFrame || msg.hasAudio ? 'running' : 'done');
      if (!msg.hasFrame && !msg.hasAudio) this.kill();
    } else if (msg.type === 'swapped') {
      this.hasFrame = msg.hasFrame;
      this.hasAudio = msg.hasAudio;
      this.onSwap?.(msg.report);
      if (this.paused && msg.at) {
        this.timeline = msg.at;
        this.onTimeline?.(msg.at);
      }
      if (!msg.hasFrame && !msg.hasAudio) {
        this.kill();
        this.setState('done');
      }
    } else if (msg.type === 'frame') {
      this.frames++;
      this.lastT = msg.t;
      if (msg.hit && this.pause()) this.onBreak?.(msg.hit);
    } else if (msg.type === 'paused' || msg.type === 'seeked') {
      if (this.paused) {
        this.timeline = msg.at;
        this.onTimeline?.(msg.at);
      }
    } else if (msg.type === 'debugged') {
      this.onDebug?.(msg.stop, msg.frame);
    } else if (msg.type === 'resumed') {
      // the next frame comes one frame after the one shown, wherever the clock was
      const t = msg.at?.t ?? this.lastT;
      this.t0 = performance.now() - t * 1000 - 1000 / 60;
      this.audio?.reset();
    } else if (msg.type === 'error') {
      this.fail(msg);
    }
  }

  fail(err) {
    this.kill();
    this.unpause();
    this.audio?.reset();
    this.onError?.(err);
    this.setState('error');
  }

  watchdog() {
    if (!this.busy || !this.worker) return;
    const waited = performance.now() - this.sentAt;
    if (waited > this.limit) {
      this.fail({
        message: this.ready
          ? `frame() ran for over ${FRAME_LIMIT_MS / 1000} s and was stopped. Is there a loop that never ends?`
          : `main() ran for over ${START_LIMIT_MS / 1000} s and was stopped. Is there a loop that never ends?`,
      });
    } else if (waited > 700 && !this.ready) {
      this.setState('busy');
    }
  }

  loop(now) {
    requestAnimationFrame((n) => this.loop(n));
    if (now - this.fpsSince >= 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsSince));
      this.frames = 0;
      this.fpsSince = now;
      if (this.state === 'running') this.onState?.({ state: 'running', fps: this.fps });
    }
    if (this.worker && this.ready && this.hasAudio) {
      // Sound was enabled after the start: from now on compute audio at the device's rate.
      const rate = this.audio?.sampleRate;
      if (rate && rate !== this.sampleRate) {
        this.sampleRate = rate;
        this.worker.postMessage({ type: 'rate', rate });
      }
    }
    if (this.worker && this.ready && this.queue.length && !this.busy) {
      this.send(this.queue.shift(), FRAME_LIMIT_MS);
    }
    if (this.worker && this.ready && this.pendingSwap && !this.busy) {
      this.program = this.pendingSwap;
      const keep = this.pendingKeep;
      this.pendingSwap = null;
      this.pendingKeep = null;
      this.send({ type: 'swap', t: this.now(), program: this.program, input: this.inputMessage(), paused: this.paused, keep }, FRAME_LIMIT_MS);
    }
    if (this.worker && this.ready && !this.paused && (this.hasFrame || this.hasAudio) && !this.busy) {
      this.pollGamepads();
      const peek = (this.wantSnapshots && now - this.lastSnapshot > 200) || this.pokes.length > 0;
      if (peek) this.lastSnapshot = now;
      const profile = this.wantProfile && now - this.lastProfile > 500;
      if (profile) this.lastProfile = now;
      this.send({ type: 'frame', t: this.now(), input: this.inputMessage(), peek, pokes: this.pokes.splice(0), profile, watch: this.watched }, FRAME_LIMIT_MS);
    }
  }

  inputMessage() {
    const i = this.input;
    const msg = { mouseX: i.mouseX, mouseY: i.mouseY, mouseDown: i.mouseDown || i.clicked, keys: [...new Set([...i.keys, ...i.tapped, ...this.held, ...this.padHeld])] };
    i.clicked = false;
    i.tapped.clear();
    return msg;
  }

  /** Press (down) or release a key from an on-screen button. */
  hold(code, down) {
    if (down) {
      this.held.add(code);
      this.input.tapped.add(code);
    } else {
      this.held.delete(code);
    }
  }

  /** Read the gamepads, if any are connected: called once per animation frame. */
  pollGamepads() {
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
    const now = new Set();
    for (const gp of pads) if (gp) for (const k of gamepadKeys(gp, this.actionKeys)) now.add(k);
    for (const k of now) if (!this.padHeld.has(k)) this.input.tapped.add(k);
    this.padHeld = now;
  }

  bindInput() {
    const c = this.canvas;
    const move = (e) => {
      const r = c.getBoundingClientRect();
      this.input.mouseX = Math.floor(((e.clientX - r.left) / r.width) * this.width);
      this.input.mouseY = Math.floor(((e.clientY - r.top) / r.height) * this.height);
    };
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerdown', (e) => {
      move(e);
      this.input.mouseDown = true;
      this.input.clicked = true;
      c.focus({ preventScroll: true });
      c.setPointerCapture?.(e.pointerId);
    });
    const up = () => (this.input.mouseDown = false);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('keydown', (e) => {
      const code = KEYMAP[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase().charCodeAt(0) : null);
      if (code === null || e.ctrlKey || e.metaKey) return;
      this.input.keys.add(code);
      this.input.tapped.add(code);
      e.preventDefault();
    });
    c.addEventListener('keyup', (e) => {
      const code = KEYMAP[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase().charCodeAt(0) : null);
      if (code !== null) this.input.keys.delete(code);
    });
    c.addEventListener('blur', () => this.input.keys.clear());
  }
}
