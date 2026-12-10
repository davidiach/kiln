// Runs a compiled Kiln program and reports back through `post`.
// Used inside a Web Worker, or directly on the main thread as a fallback.

import { instantiate, explainError, transferState, inspectState, pokeState, takeProfile, seededRandom, saveState, loadState, globalWatcher } from '../src/runtime.js';
import { MAX_SOUNDS_PER_FRAME } from '../src/sound.js';

const MAX_LINES = 400;

// A program's audio(t) is computed in this worker, a little ahead of the
// program clock, and sent with each frame for the page to schedule.
export const AUDIO_LEAD = 0.12; // seconds computed ahead of the frame's time
const MAX_AUDIO_CHUNK = 0.25; // seconds in one message, at most

// Rewinding: the state is saved every KEY_EVERY frames, and every frame's
// time and input is logged, so any frame in the last HISTORY can be rebuilt
// by loading the save before it and running the frames in between again.
// rand() is seeded, and its state is saved too, so they come out the same.
export const KEY_EVERY = 30;
export const HISTORY = 20 * 60; // frames

/**
 * The worker's side of the runner. `debugFrame` (from src/debug.js) lets it
 * step through a paused frame; the standalone player leaves it out.
 */
export function createHost(post, { debugFrame = null } = {}) {
  let inst = null;
  let lines = [];
  let dropped = 0;
  let sounds = [];
  const sound = (ev) => {
    if (!replaying && sounds.length < MAX_SOUNDS_PER_FRAME) sounds.push(ev);
  };
  const input = { mouseX: 160, mouseY: 120, mouseDown: false, keys: new Set() };
  let audioRate = 48000;
  let audioEnd = 0; // program time up to which audio has been computed
  const random = seededRandom((Math.random() * 2 ** 32) | 0);
  let replaying = false; // frames run again while rewinding print and play nothing
  // Breakpoints, in a build with { breaks }: the first line with one that the
  // frame running live reached ({ line }), or else a watched global the frame
  // changed ({ watch: name }). The frame runs to its end, and the runner
  // pauses after it, so it can be stepped through up to there.
  let inFrame = false;
  let hit = null;
  const onBreak = (line) => {
    if (inFrame && !replaying) hit ??= { line };
  };
  let watching = null; // { inst, key, watcher }
  const watcherFor = (names) => {
    const key = names.join('\n');
    if (watching?.inst !== inst || watching.key !== key) watching = { inst, key, watcher: globalWatcher(inst, names) };
    return watching.watcher;
  };

  /** The next chunk of the program's audio: up to AUDIO_LEAD ahead of `t`. */
  const audioChunk = (t) => {
    if (!inst || !inst.hasAudio) return null;
    if (audioEnd < t) audioEnd = t; // frames fell behind: skip ahead rather than play stale audio
    const n = Math.min(Math.round((t + AUDIO_LEAD - audioEnd) * audioRate), Math.round(MAX_AUDIO_CHUNK * audioRate));
    if (n <= 0) return null;
    const t0 = audioEnd;
    const samples = inst.audio(t0, n, audioRate);
    audioEnd = t0 + n / audioRate;
    return { t0, rate: audioRate, samples };
  };

  const print = (line) => {
    if (replaying) return;
    lines.push(line);
    if (lines.length > MAX_LINES) {
      lines.shift();
      dropped++;
    }
  };
  const flush = () => {
    const out = { lines, dropped, sounds };
    lines = [];
    dropped = 0;
    sounds = [];
    return out;
  };
  const setInput = (i) => {
    if (!i) return;
    input.mouseX = i.mouseX;
    input.mouseY = i.mouseY;
    input.mouseDown = i.mouseDown;
    input.keys = new Set(i.keys);
  };
  const pixels = () => {
    if (!inst || !inst.hasScreen) return null;
    return inst.pixels(new Uint8ClampedArray(inst.width * inst.height * 4));
  };
  /** The program's globals and arrays for the State tab. Never lets an inspector problem stop the program. */
  const snapshot = () => {
    try {
      return inspectState(inst);
    } catch (e) {
      return [{ name: '(state unavailable)', kind: 'global', type: '', value: String(e?.message ?? e), editable: false }];
    }
  };
  // The Profile tab: a program compiled with { profile: true } counts its
  // statements' runs; they add up here over frames until the page asks.
  let profile = null;
  const resetProfile = () => {
    const sites = inst?.compiled.profile?.sites;
    profile = sites ? { counts: new Float64Array(sites.length), frames: 0 } : null;
  };
  const addProfile = () => {
    if (!profile) return;
    const counts = takeProfile(inst);
    for (let i = 0; i < counts.length; i++) profile.counts[i] += counts[i];
    profile.frames++;
  };
  const takeFrames = () => {
    if (!profile?.frames) return undefined;
    const out = profile;
    resetProfile();
    return out;
  };
  /** What main() counted: the whole profile of a program without frame(). */
  const mainProfile = () => {
    if (!inst.compiled.profile) return undefined;
    const counts = takeProfile(inst);
    resetProfile();
    return inst.hasFrame ? undefined : { counts, frames: 1, main: true };
  };

  const fail = (e) => {
    const err = explainError(e);
    post({ type: 'error', message: err.message, line: err.line, ...flush() });
    inst = null;
    history = null;
  };

  // ----------------------------------------------------------- history
  // Frame n is the state after n frames; frame `first` (0 right after main)
  // is the oldest one kept. log[n - first - 1] is what frame n ran with.
  // Only programs compiled with { exportState: true } can be rewound.
  // While paused, `between` holds saves of the frames a seek ran through after
  // a save (up to the next one), so stepping back through them re-runs one frame
  // each instead of up to KEY_EVERY.
  let history = null; // { first, cur, last, keys: [{ n, saved, random, audioEnd }], between, betweenFrom, log: [{ t, input, pokes, rate }], t0 }
  let replayed = 0; // frames run again, for the tests
  const snap = (n, prev) => ({ n, saved: saveState(inst, prev?.saved), random: random.state(), audioEnd });
  const keyframe = (n) => snap(n, history?.keys.at(-1));
  const startHistory = (n, t) => {
    history = null;
    if (!inst.compiled.state) return;
    history = { first: n, cur: n, last: n, keys: [], between: [], betweenFrom: n, log: [], t0: t };
    history.keys.push(keyframe(n));
  };
  const timeOf = (n) => (n === history.first ? history.t0 : history.log[n - history.first - 1].t);
  /** After a frame ran live: log it, save every KEY_EVERY frames, forget what's too old. */
  const recordFrame = (t, pokes) => {
    if (!history) return;
    const h = history;
    h.log.push({ t, input: { mouseX: input.mouseX, mouseY: input.mouseY, mouseDown: input.mouseDown, keys: [...input.keys] }, pokes, rate: audioRate });
    h.cur = ++h.last;
    if (h.last % KEY_EVERY === 0) h.keys.push(keyframe(h.last));
    // the oldest save goes once the next one is far enough back by itself
    while (h.keys.length > 1 && h.last - h.keys[1].n >= HISTORY) {
      const next = h.keys[1].n;
      h.t0 = h.log[next - h.first - 1].t;
      h.log.splice(0, next - h.first);
      h.keys.shift();
      h.first = next;
    }
  };
  /** Run logged frame n again, from frame n - 1. */
  const replay = (n) => {
    replayed++;
    const e = history.log[n - history.first - 1];
    setInput(e.input);
    for (const p of e.pokes) pokeState(inst, p.name, p.value);
    inst.frame(e.t);
    const live = audioRate;
    audioRate = e.rate;
    audioChunk(e.t);
    audioRate = live;
  };
  /** Rebuild frame n: from the frame shown now if it's on the way, else from the nearest save before it. */
  const seek = (n) => {
    const h = history;
    n = Math.max(h.first, Math.min(h.last, n));
    let key = null;
    for (const k of h.keys) if (k.n <= n) key = k;
    if (h.betweenFrom !== key.n) {
      h.between = []; // only the stretch after one save is kept
      h.betweenFrom = key.n;
    }
    const next = h.keys[h.keys.indexOf(key) + 1]?.n ?? Infinity;
    let from = key;
    for (const b of h.between) if (b.n <= n) from = b;
    const live = { ...input };
    replaying = true;
    try {
      if (!(h.cur <= n && h.cur >= from.n)) {
        loadState(inst, from.saved);
        random.setState(from.random);
        audioEnd = from.audioEnd;
        h.cur = from.n;
      }
      while (h.cur < n) {
        replay(++h.cur);
        const b = h.between;
        if (h.cur < next && h.cur > (b.at(-1)?.n ?? key.n)) b.push(snap(h.cur, b.at(-1) ?? key));
      }
    } finally {
      replaying = false;
      Object.assign(input, live);
    }
  };
  const where = () => (history ? { first: history.first, cur: history.cur, last: history.last, t: timeOf(history.cur), tLast: timeOf(history.last) } : null);

  // ----------------------------------------------------------- debugging
  // Stepping through the frame shown, n: a build of the same program with
  // { debug: true } runs frame n again, from a save of frame n - 1, up to the
  // statement asked for (see debugFrame). Every step starts over from that
  // save, so going on is the same as running further. The program itself
  // stays at frame n the whole time.
  let dbg = null; // { inst, n, start, random }
  /** Whether two builds keep their state in the same places, so one's save can be loaded into the other. */
  const sameLayout = (a, b) => {
    const pick = (st) => JSON.stringify([st.strings, st.functions, st.arrays.map((x) => [x.name, x.addr]), st.globals.map((g) => [g.name, g.exports])]);
    return !!a && !!b && pick(a) === pick(b);
  };
  const debugStep = async (msg) => {
    const h = history;
    if (!debugFrame) return { error: "this page can't step through frames" };
    if (!inst || !h) return { error: 'only a program that is paused can be stepped through' };
    const n = h.cur;
    if (n <= h.first) return { error: "this frame's start isn't kept: go a frame forward first" };
    if (msg.program) {
      if (!sameLayout(msg.program.state, inst.compiled.state)) return { error: 'run the program again to step through this version of it' };
      const di = await instantiate(msg.program, { print, input, sound, random, startTime: timeOf(n), sampleRate: audioRate });
      dbg = { inst: di, n: -1 };
    }
    if (!dbg) return { error: 'not stepping through a frame' };
    if (dbg.n !== n) {
      // the state frame n starts from
      const live = random.state();
      replaying = true;
      try {
        seek(n - 1);
        dbg.start = saveState(inst);
        dbg.random = random.state();
        seek(n);
      } finally {
        replaying = false;
        random.setState(live);
      }
      dbg.n = n;
    }
    const e = h.log[n - h.first - 1];
    const live = { input: { ...input }, random: random.state() };
    const run = (goal) => {
      loadState(dbg.inst, dbg.start);
      random.setState(dbg.random);
      setInput(e.input);
      for (const p of e.pokes) pokeState(dbg.inst, p.name, p.value);
      return debugFrame(dbg.inst, e.t, goal);
    };
    replaying = true;
    try {
      const stop = run(msg.goal);
      // stepping back: find the step, then run up to it (or to the first, if there's none before)
      return stop.back === undefined ? stop : run({ after: Math.max(stop.back - 1, 0), depth: Infinity, watch: msg.goal.watch });
    } finally {
      replaying = false;
      Object.assign(input, live.input);
      random.setState(live.random);
    }
  };

  return {
    /** What the history holds: its saves' bytes (pages that didn't change between saves are shared, so they
     * count once), and how many frames seeking has run again so far. */
    historyStats() {
      const saves = history ? [...history.keys, ...history.between] : [];
      let bytes = 0;
      for (const p of new Set(saves.flatMap((k) => k.saved.pages))) bytes += p.byteLength;
      return { bytes, saves: saves.length, replayed };
    },
    async handle(msg) {
      if (msg.type === 'start') {
        try {
          setInput(msg.input);
          if (msg.sampleRate) audioRate = msg.sampleRate;
          audioEnd = msg.t;
          random.setState(msg.seed ?? (Math.random() * 2 ** 32) | 0);
          inst = await instantiate(msg.program, { print, input, sound, random, onBreak, startTime: msg.t, sampleRate: audioRate });
          inst.main();
          startHistory(0, msg.t);
          const profiled = mainProfile();
          const px = pixels();
          const audio = audioChunk(msg.t);
          const transfer = [px?.buffer, audio?.samples.buffer].filter(Boolean);
          const state = snapshot(); // what main() left, also for programs that end there
          post({ type: 'ready', t: msg.t, hasFrame: inst.hasFrame, hasAudio: inst.hasAudio, hasScreen: inst.hasScreen, pixels: px, audio, state, profile: profiled, ...flush() }, transfer);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'frame' && inst) {
        try {
          setInput(msg.input);
          // Values typed into the State tab take effect before the frame.
          const pokes = msg.pokes ?? [];
          const pokeErrors = pokes.map((p) => pokeState(inst, p.name, p.value)).filter(Boolean);
          hit = null;
          const watcher = msg.watch?.length ? watcherFor(msg.watch) : null;
          const before = watcher?.sample();
          inFrame = true;
          try {
            inst.frame(msg.t);
          } finally {
            inFrame = false;
          }
          const changed = watcher ? watcher.changed(before, watcher.sample()) : -1;
          if (changed >= 0) hit ??= { watch: watcher.names[changed] };
          const px = pixels();
          const audio = audioChunk(msg.t);
          addProfile(); // the frame and the audio computed for it
          recordFrame(msg.t, pokes);
          const transfer = [px?.buffer, audio?.samples.buffer].filter(Boolean);
          const state = msg.peek ? snapshot() : undefined;
          const profiled = msg.profile ? takeFrames() : undefined;
          post({ type: 'frame', t: msg.t, pixels: px, audio, state, pokeErrors, profile: profiled, hit, ...flush() }, transfer);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'swap' && inst) {
        // Live reload: the new version takes over the running program's state
        // instead of starting again from main().
        // While paused, the frame on screen is drawn again by the new version,
        // from the frame before it, so an edit shows right away.
        try {
          if (msg.keep && history && sameLayout(msg.program.state, inst.compiled.state)) {
            // the same program, built with other breakpoints: it carries on exactly where
            // this one is, and the saves of the frames before still fit it
            const next = await instantiate(msg.program, { print, input, sound, random, onBreak, startTime: timeOf(history.cur), sampleRate: audioRate });
            loadState(next, saveState(inst));
            next.clock.now = inst.clock.now;
            inst = next;
            resetProfile();
            const report = { kept: [], partly: [], reset: [], added: [] };
            post({ type: 'swapped', t: msg.t, report, at: where(), hasFrame: inst.hasFrame, hasAudio: inst.hasAudio, hasScreen: inst.hasScreen, ...flush() });
            return;
          }
          const h = history;
          const n = h ? h.cur : 0;
          let redo = null;
          if (msg.paused && h && n > h.first) {
            seek(n - 1);
            redo = h.log[n - h.first - 1];
          }
          const t = h ? timeOf(redo ? n - 1 : n) : msg.t;
          if (!msg.paused) setInput(msg.input);
          const next = await instantiate(msg.program, { print, input, sound, random, onBreak, startTime: t, sampleRate: audioRate });
          const report = transferState(inst, next);
          inst = next;
          resetProfile();
          startHistory(redo ? n - 1 : n, t);
          let px;
          if (redo) {
            const live = { ...input };
            replaying = true;
            try {
              setInput(redo.input);
              for (const p of redo.pokes) pokeState(inst, p.name, p.value);
              inst.frame(redo.t);
              audioChunk(redo.t);
              recordFrame(redo.t, redo.pokes);
            } finally {
              replaying = false;
              Object.assign(input, live);
            }
          }
          if (msg.paused) px = pixels();
          post({ type: 'swapped', t: msg.t, report, state: snapshot(), at: where(), pixels: px, hasFrame: inst.hasFrame, hasAudio: inst.hasAudio, hasScreen: inst.hasScreen, ...flush() }, px ? [px.buffer] : []);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'pause') {
        post({ type: 'paused', at: where() });
      } else if (msg.type === 'seek') {
        try {
          if (inst && history) seek(msg.frame);
          const px = pixels();
          post({ type: 'seeked', at: where(), pixels: px, state: inst ? snapshot() : undefined, ...flush() }, px ? [px.buffer] : []);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'resume') {
        // Go on from the frame shown: what came after it is gone.
        const h = history;
        if (h) {
          h.log.length = h.cur - h.first;
          h.keys = h.keys.filter((k) => k.n <= h.cur);
          h.between = [];
          h.last = h.cur;
        }
        if (profile && inst) {
          takeProfile(inst);
          resetProfile();
        }
        post({ type: 'resumed', at: where() });
      } else if (msg.type === 'debug') {
        try {
          const stop = await debugStep(msg);
          const di = dbg?.inst;
          // the screen and the globals as they are at that point of the frame
          const px = di?.hasScreen ? di.pixels(new Uint8ClampedArray(di.width * di.height * 4)) : null;
          let state;
          try {
            state = di ? inspectState(di) : undefined;
          } catch {}
          post({ type: 'debugged', stop, frame: dbg?.n, pixels: px, state, ...flush() }, px ? [px.buffer] : []);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'debug-end') {
        dbg = null;
        const px = pixels();
        post({ type: 'seeked', at: where(), pixels: px, state: inst ? snapshot() : undefined, ...flush() }, px ? [px.buffer] : []);
      } else if (msg.type === 'rate') {
        audioRate = msg.rate; // the audio device's rate, known once sound is enabled
      }
    },
  };
}
