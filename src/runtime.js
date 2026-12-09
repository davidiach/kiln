// Host runtime: provides the imports a compiled Kiln module needs, turns traps
// into readable errors, and converts the framebuffer to RGBA pixels.
// Works the same in browsers, Web Workers and Node.

import { sanitizeSound } from './sound.js';

export class KilnRuntimeError extends Error {
  constructor(message, site) {
    super(message);
    this.name = 'KilnRuntimeError';
    this.line = site?.origin === 'user' ? site.line : undefined;
    this.col = site?.origin === 'user' ? site.col : undefined;
  }
}

export function formatFloat(v) {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return 'inf';
  if (v === -Infinity) return '-inf';
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return v.toFixed(1);
  return String(v);
}

/** A float that came from an f32 lane: the shortest decimal that reads back as the same f32. */
export function formatF32(v) {
  if (!Number.isFinite(v)) return formatFloat(v);
  for (let p = 1; p < 10; p++) {
    const d = Number(v.toPrecision(p));
    if (Math.fround(d) === v) return formatFloat(d);
  }
  return formatFloat(v);
}

function trapMessage(site, value) {
  const where = site.origin === 'user' ? ` (line ${site.line})` : ` (in prelude function '${site.fn}')`;
  switch (site.kind) {
    case 'index':
      return `index ${value} is out of bounds for '${site.name}', which has ${site.size} elements${where}`;
    case 'strindex':
      return `string index ${value} is out of bounds${where}`;
    case 'divzero':
      return `division by zero${where}`;
  }
  return `trap${where}`;
}

/**
 * The Kiln position of a byte offset in the module, from the compiler's
 * position table ([offset, origin, line, col, function], sorted by offset;
 * for inlined code, the function is the one it was inlined from), or null
 * where nothing maps (origin null: a function's start, before its first
 * instruction).
 */
export function positionAt(positions, offset) {
  let lo = 0;
  let hi = positions.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (positions[mid][0] <= offset) {
      found = positions[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found && found[1] !== null ? { origin: found[1], line: found[2], col: found[3], fn: found[4] } : null;
}

/** The wasm frames of an engine error's stack, innermost first: { fn, offset }. */
function wasmFrames(e) {
  return [...String(e?.stack ?? '').matchAll(/at (\S+) \(wasm:\/\/[^)]*:0x([0-9a-f]+)\)/g)].map((m) => ({ fn: m[1], offset: parseInt(m[2], 16) }));
}

/**
 * Translate engine errors (stack overflow, wasm traps) into friendlier
 * messages. With the compiler's `positions`, the error also gets the line of
 * the innermost frame in the user's program. A stack overflow is reported at
 * a function's entry, which maps to nothing, so its line is the call that
 * recursed, one frame out (also for mutual recursion).
 */
export function explainError(e, positions = null) {
  if (e instanceof KilnRuntimeError) return e;
  const msg = String(e?.message ?? e);
  const overflow = e instanceof RangeError && /call stack/i.test(msg);
  const frames = wasmFrames(e);
  const at = positions && frames.map((f) => ({ ...f, pos: positionAt(positions, f.offset) })).find((f) => f.pos?.origin === 'user');
  const fn = at?.pos.fn ?? at?.fn ?? frames[0]?.fn; // the Kiln function, even if it was inlined
  const where = `${fn ? ` in '${fn}'` : ''}${at ? ` (line ${at.pos.line})` : ''}`;
  const site = at ? { origin: 'user', line: at.pos.line, col: at.pos.col } : undefined;
  if (overflow) return new KilnRuntimeError(`stack overflow${where}: is there a recursion that never stops?`, site);
  if (/integer overflow/i.test(msg)) return new KilnRuntimeError(`integer overflow in division${where}`, site);
  if (/unreachable/i.test(msg)) return new KilnRuntimeError(`reached unreachable code${where}`, site);
  if (/divide by zero/i.test(msg)) return new KilnRuntimeError(`division by zero${where}`, site);
  return new KilnRuntimeError(`${msg}${where}`, site);
}

const decoder = new TextDecoder();

/**
 * Instantiate a compile() result.
 * @param {object} compiled  { binary, traps, hasScreen, width, height }
 * @param {object} opts      {
 *   print(line),                          console output
 *   input: { mouseX, mouseY, mouseDown, keys: Set },
 *   sound(event),                         sound events (see sound.js); ignored if absent
 *   startTime,                            program clock when main() runs (default 0)
 *   random,                               replacement for Math.random
 * }
 */
export async function instantiate(compiled, opts = {}) {
  const print = opts.print ?? ((line) => console.log(line));
  const input = opts.input ?? { mouseX: compiled.width / 2, mouseY: compiled.height / 2, mouseDown: false, keys: new Set() };
  const clock = { now: opts.startTime ?? 0 };
  const audioRate = { value: opts.sampleRate ?? 44100 }; // what sample_rate() returns
  const onSound = opts.sound ?? null;
  let memory = null;
  let parts = [];

  const readStr = (ptr) => {
    const view = new DataView(memory.buffer);
    const n = view.getInt32(ptr, true);
    return decoder.decode(new Uint8Array(memory.buffer, ptr + 4, n));
  };

  const env = {
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    exp: Math.exp,
    log: Math.log,
    atan2: Math.atan2,
    pow: Math.pow,
    rand: opts.random ?? Math.random,
    mouse_x: () => input.mouseX | 0,
    mouse_y: () => input.mouseY | 0,
    mouse_down: () => (input.mouseDown ? 1 : 0),
    key_down: (k) => (input.keys.has(k) ? 1 : 0),
    now: () => clock.now,
    sample_rate: () => audioRate.value,
    __sound: (at, wave, freq, to, dur, vol) => {
      if (!onSound) return;
      // Sounds can't start in the past: late ones play right away.
      const ev = sanitizeSound(Math.max(at, clock.now), wave, freq, to, dur, vol);
      if (ev) onSound(ev);
    },
    __print_i: (v) => parts.push(String(v)),
    __print_f: (v) => parts.push(formatFloat(v)),
    __print_f32: (v) => parts.push(formatF32(v)),
    __print_b: (v) => parts.push(v ? 'true' : 'false'),
    __print_s: (p) => parts.push(readStr(p)),
    __print_end: () => {
      const line = parts.join('');
      parts = [];
      print(line);
    },
    __trap: (site, value) => {
      const info = compiled.traps[site];
      throw new KilnRuntimeError(trapMessage(info, value), info);
    },
  };

  const { instance } = await WebAssembly.instantiate(compiled.binary, { env });
  memory = instance.exports.memory;
  return new KilnInstance(instance, compiled, input, clock, audioRate);
}

export class KilnInstance {
  constructor(instance, compiled, input, clock, audioRate = { value: 44100 }) {
    this.audioRate = audioRate;
    this.clock = clock;
    this.exports = instance.exports;
    this.compiled = compiled;
    this.input = input;
    this.width = compiled.width;
    this.height = compiled.height;
    this.positions = compiled.positions ?? null;
    this.hasMain = typeof this.exports.main === 'function';
    this.hasFrame = typeof this.exports.frame === 'function';
    this.hasAudio = typeof this.exports.audio === 'function';
    this.hasScreen = this.exports.__screen !== undefined;
    // Where the data in memory ends: string literals, and any strings a live
    // edit carried over (see transferState). Memory after it is free.
    this.dataEnd = compiled.state?.dataEnd ?? 0;
  }

  guard(f) {
    try {
      return f();
    } catch (e) {
      throw explainError(e, this.positions);
    }
  }

  main() {
    if (this.hasMain) this.guard(() => this.exports.main());
  }

  frame(t) {
    this.clock.now = t;
    if (this.hasFrame) this.guard(() => this.exports.frame(t));
  }

  /**
   * `n` samples of the program's audio(t), starting at time `t0`, at `rate`
   * samples per second (which sample_rate() reports). Each is clamped to
   * -1..1 and NaN becomes 0, so a mistake can't blast anyone's speakers.
   * While a sample is computed, the program clock (now(), and the time of
   * sound() events) reads that sample's time; afterwards it's restored.
   */
  audio(t0, n, rate = this.audioRate.value) {
    const out = new Float32Array(n);
    if (!this.hasAudio) return out;
    this.audioRate.value = rate;
    const f = this.exports.audio;
    const frameTime = this.clock.now;
    try {
      this.guard(() => {
        for (let i = 0; i < n; i++) {
          const t = t0 + i / rate;
          this.clock.now = t;
          const v = f(t);
          out[i] = v > 1 ? 1 : v < -1 ? -1 : v === v ? v : 0;
        }
      });
    } finally {
      this.clock.now = frameTime;
    }
    return out;
  }

  /** Copy the 0xRRGGBB framebuffer into an RGBA byte array (e.g. ImageData.data). */
  pixels(out = new Uint8ClampedArray(this.width * this.height * 4)) {
    if (!this.hasScreen) return out;
    const n = this.width * this.height;
    const src = new Uint32Array(this.exports.memory.buffer, this.exports.__screen.value, n);
    const dst = new Uint32Array(out.buffer, out.byteOffset, n);
    for (let i = 0; i < n; i++) {
      const c = src[i];
      dst[i] = 0xff000000 | ((c & 0xff) << 16) | (c & 0xff00) | ((c >>> 16) & 0xff);
    }
    return out;
  }
}

// ------------------------------------------------------------- live reload

const isVectorType = (t) => /x[24]$/.test(t);
const zeroLeaf = (t) => (t === 'str' ? '' : isVectorType(t) ? new Uint8Array(16) : 0);
const leavesOf = (d) => (typeof d === 'string' ? [d] : d.leaves);

/** A value from its leaves (`get(i)`): scalars as is, structs as arrays of fields, enums as { v: tag, f: fields }. */
function decode(d, get) {
  if (typeof d === 'string') return get(0);
  if (d.struct) return d.fields.map(([, fd, idx]) => decode(fd, (i) => get(idx[i])));
  const tag = get(0);
  const v = d.variants[tag];
  return { v: tag, f: v ? v[1].map(([, fd, idx]) => decode(fd, (i) => get(idx[i]))) : [] };
}

/** Write a decoded value's leaves with `set(i, x)`. Leaves it doesn't set must already be zero. */
function encode(d, val, set) {
  if (typeof d === 'string') return set(0, val);
  if (d.struct) return d.fields.forEach(([, fd, idx], j) => encode(fd, val[j], (i, x) => set(idx[i], x)));
  set(0, val.v);
  d.variants[val.v][1].forEach(([, fd, idx], j) => encode(fd, val.f[j], (i, x) => set(idx[i], x)));
}

const zeroValue = (d) => decode(d, (i) => zeroLeaf(leavesOf(d)[i]));

/**
 * The old value `ov` (of type `od`) carried over to type `nd`: struct fields
 * and enum variants match by name, scalars only if their type is the same.
 * Whatever doesn't carry over comes from `bv`, the new program's initial
 * value. `count` tallies scalars kept and reset.
 */
function merge(od, nd, ov, bv, count) {
  if (typeof nd === 'string') {
    const ok = od === nd && ov !== undefined;
    count[ok ? 'kept' : 'reset']++;
    return ok ? ov : bv;
  }
  if (nd.struct) {
    if (!od.struct) return reset(nd, bv, count);
    return nd.fields.map(([name, fd], j) => {
      const k = od.fields.findIndex((f) => f[0] === name);
      return k < 0 ? reset(fd, bv[j], count) : merge(od.fields[k][1], fd, ov[k], bv[j], count);
    });
  }
  const old = od.enum ? od.variants[ov.v] : null;
  const v = old ? nd.variants.findIndex((x) => x[0] === old[0]) : -1;
  if (v < 0) return reset(nd, bv, count);
  const fields = nd.variants[v][1];
  const base = bv.v === v ? bv.f : fields.map(([, fd]) => zeroValue(fd));
  count.kept++; // the variant itself
  return {
    v,
    f: fields.map(([name, fd], j) => {
      const k = old[1].findIndex((f) => f[0] === name);
      return k < 0 ? reset(fd, base[j], count) : merge(old[1][k][1], fd, ov.f[k], base[j], count);
    }),
  };
}

function reset(d, bv, count) {
  count.reset++;
  return bv;
}

/**
 * Carry the state of a running program over to a new version of it: every
 * global and mutable array the new version still has, by name, keeps its
 * value as far as the types allow (see merge). Both programs must be
 * compiled with { exportState: true }. Returns which of the program's own
 * globals and arrays were kept, partly kept, reset or are new.
 */
export function transferState(from, to) {
  const a = from.compiled.state;
  const b = to.compiled.state;
  const report = { kept: [], partly: [], reset: [], added: [] };
  if (!a || !b) return report;
  const oldMem = from.exports.memory;
  const newMem = to.exports.memory;

  // JS can't read a v128 global: vector globals travel through free memory
  // after the data, by way of the functions the compiler adds for this.
  const ensure = (mem, end) => {
    if (end > mem.buffer.byteLength) mem.grow(Math.ceil((end - mem.buffer.byteLength) / 65536));
  };
  const align16 = (x) => Math.ceil(x / 16) * 16;
  const saveVectors = (inst, state) => {
    if (!state.vectors) return [];
    const mem = inst.exports.memory;
    const at = align16(inst.dataEnd);
    ensure(mem, at + 16 * state.vectors);
    inst.exports.__save_v128(at);
    return Array.from({ length: state.vectors }, (_, k) => new Uint8Array(mem.buffer.slice(at + 16 * k, at + 16 * k + 16)));
  };
  const oldVectors = saveVectors(from, a);
  const newVectors = saveVectors(to, b); // their initial values, for whatever doesn't carry over

  const ov = new DataView(oldMem.buffer);
  let nv = new DataView(newMem.buffer);
  const text = (ptr) => decoder.decode(new Uint8Array(oldMem.buffer, ptr + 4, ov.getInt32(ptr, true)));
  const newText = (ptr) => decoder.decode(new Uint8Array(newMem.buffer, ptr + 4, nv.getInt32(ptr, true)));

  // A str is the address of a string literal. One the new program doesn't
  // have (its literal was edited) is copied into free memory after the data.
  const strings = new Map(b.strings);
  let free = to.dataEnd;
  const addrOf = (s) => {
    let addr = strings.get(s);
    if (addr !== undefined) return addr;
    const bytes = new TextEncoder().encode(s);
    addr = Math.ceil(free / 4) * 4;
    free = addr + 4 + bytes.length;
    if (free > newMem.buffer.byteLength) {
      newMem.grow(Math.ceil((free - newMem.buffer.byteLength) / 65536));
      nv = new DataView(newMem.buffer);
    }
    nv.setInt32(addr, bytes.length, true);
    new Uint8Array(newMem.buffer, addr + 4, bytes.length).set(bytes);
    strings.set(s, addr);
    return addr;
  };
  const note = (entry, count) => {
    if (entry.origin !== 'user') return;
    const list = count.reset === 0 ? report.kept : count.kept === 0 ? report.reset : report.partly;
    list.push(entry.name);
  };

  const readMem = (view, readStr) => (addr, t) =>
    t === 'float' ? view().getFloat64(addr, true)
    : t === 'str' ? readStr(view().getInt32(addr, true))
    : isVectorType(t) ? new Uint8Array(view().buffer.slice(addr, addr + 16))
    : view().getInt32(addr, true);
  const readOld = readMem(() => ov, text);
  const readNew = readMem(() => nv, newText);
  const writeNew = (addr, t, x) => {
    if (t === 'str') x = addrOf(x); // first: it may grow the memory
    if (t === 'float') nv.setFloat64(addr, x, true);
    else if (t === 'str') nv.setInt32(addr, x, true);
    else if (isVectorType(t)) new Uint8Array(newMem.buffer, addr, 16).set(x);
    else nv.setInt32(addr, x, true);
  };

  for (const g of b.globals) {
    const old = a.globals.find((x) => x.name === g.name);
    if (!old) {
      if (g.origin === 'user') report.added.push(g.name);
      continue;
    }
    const oldLeaves = leavesOf(old.type);
    const newLeaves = leavesOf(g.type);
    const getOld = (i) => {
      if (old.v128[i] !== null) return oldVectors[old.v128[i]];
      const e = old.exports[i] && from.exports[old.exports[i]];
      if (!e) return undefined;
      return oldLeaves[i] === 'str' ? text(e.value) : e.value;
    };
    const getNew = (i) => {
      if (g.v128[i] !== null) return newVectors[g.v128[i]];
      const e = g.exports[i] && to.exports[g.exports[i]];
      if (!e) return zeroLeaf(newLeaves[i]);
      return newLeaves[i] === 'str' ? newText(e.value) : e.value;
    };
    const count = { kept: 0, reset: 0 };
    const val = merge(old.type, g.type, decode(old.type, getOld), decode(g.type, getNew), count);
    const out = newLeaves.map(zeroLeaf);
    encode(g.type, val, (i, x) => (out[i] = x));
    out.forEach((x, i) => {
      const e = g.exports[i] && to.exports[g.exports[i]];
      if (g.v128[i] !== null) newVectors[g.v128[i]] = x;
      else if (e) e.value = newLeaves[i] === 'str' ? addrOf(x) : x;
    });
    note(g, count);
  }

  for (const arr of b.arrays) {
    const old = a.arrays.find((x) => x.name === arr.name);
    if (!old) {
      if (arr.origin === 'user') report.added.push(arr.name);
      continue;
    }
    const n = Math.min(old.length, arr.length);
    const count = { kept: 0, reset: 0 };
    const oldLeaves = leavesOf(old.type);
    const newLeaves = leavesOf(arr.type);
    if (JSON.stringify(old.type) === JSON.stringify(arr.type) && !newLeaves.includes('str')) {
      // Same element type: copy the bytes.
      new Uint8Array(newMem.buffer, arr.addr, n * arr.stride).set(new Uint8Array(oldMem.buffer, old.addr, n * old.stride));
      count.kept = 1;
    } else {
      for (let k = 0; k < n; k++) {
        const o = old.addr + k * old.stride;
        const p = arr.addr + k * arr.stride;
        const ov2 = decode(old.type, (i) => readOld(o + old.offsets[i], oldLeaves[i]));
        const bv = decode(arr.type, (i) => readNew(p + arr.offsets[i], newLeaves[i]));
        const val = merge(old.type, arr.type, ov2, bv, count);
        new Uint8Array(newMem.buffer, p, arr.stride).fill(0);
        encode(arr.type, val, (i, x) => writeNew(p + arr.offsets[i], newLeaves[i], x));
      }
    }
    // A shorter array loses its tail, and a longer one's extra elements start as declared.
    if (old.length !== arr.length && count.kept) count.reset++;
    note(arr, count);
  }

  to.dataEnd = free;
  if (b.vectors) {
    const at = align16(free); // after any strings copied over
    ensure(newMem, at + 16 * b.vectors);
    newVectors.forEach((bytes, k) => new Uint8Array(newMem.buffer, at + 16 * k, 16).set(bytes));
    to.exports.__load_v128(at);
  }
  return report;
}
