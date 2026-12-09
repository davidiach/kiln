// Runs a compiled Kiln program and reports back through `post`.
// Used inside a Web Worker, or directly on the main thread as a fallback.

import { instantiate, explainError, transferState, inspectState, pokeState, takeProfile } from '../src/runtime.js';
import { MAX_SOUNDS_PER_FRAME } from '../src/sound.js';

const MAX_LINES = 400;

// A program's audio(t) is computed in this worker, a little ahead of the
// program clock, and sent with each frame for the page to schedule.
export const AUDIO_LEAD = 0.12; // seconds computed ahead of the frame's time
const MAX_AUDIO_CHUNK = 0.25; // seconds in one message, at most

export function createHost(post) {
  let inst = null;
  let lines = [];
  let dropped = 0;
  let sounds = [];
  const sound = (ev) => {
    if (sounds.length < MAX_SOUNDS_PER_FRAME) sounds.push(ev);
  };
  const input = { mouseX: 160, mouseY: 120, mouseDown: false, keys: new Set() };
  let audioRate = 48000;
  let audioEnd = 0; // program time up to which audio has been computed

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
  };

  return {
    async handle(msg) {
      if (msg.type === 'start') {
        try {
          setInput(msg.input);
          if (msg.sampleRate) audioRate = msg.sampleRate;
          audioEnd = msg.t;
          inst = await instantiate(msg.program, { print, input, sound, startTime: msg.t, sampleRate: audioRate });
          inst.main();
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
          const pokeErrors = (msg.pokes ?? []).map((p) => pokeState(inst, p.name, p.value)).filter(Boolean);
          inst.frame(msg.t);
          const px = pixels();
          const audio = audioChunk(msg.t);
          addProfile(); // the frame and the audio computed for it
          const transfer = [px?.buffer, audio?.samples.buffer].filter(Boolean);
          const state = msg.peek ? snapshot() : undefined;
          const profiled = msg.profile ? takeFrames() : undefined;
          post({ type: 'frame', t: msg.t, pixels: px, audio, state, pokeErrors, profile: profiled, ...flush() }, transfer);
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'swap' && inst) {
        // Live reload: the new version takes over the running program's state
        // instead of starting again from main().
        try {
          setInput(msg.input);
          const next = await instantiate(msg.program, { print, input, sound, startTime: msg.t, sampleRate: audioRate });
          const report = transferState(inst, next);
          inst = next;
          resetProfile();
          post({ type: 'swapped', t: msg.t, report, state: snapshot(), hasFrame: inst.hasFrame, hasAudio: inst.hasAudio, hasScreen: inst.hasScreen, ...flush() });
        } catch (e) {
          fail(e);
        }
      } else if (msg.type === 'rate') {
        audioRate = msg.rate; // the audio device's rate, known once sound is enabled
      }
    },
  };
}
