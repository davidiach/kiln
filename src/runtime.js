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

function trapMessage(site, value, extra = {}) {
  const where = site.origin === 'user' ? ` (line ${site.line})` : ` (in prelude function '${site.fn}')`;
  switch (site.kind) {
    case 'index':
      return `index ${value} is out of bounds for '${site.name}', which has ${site.size} elements${where}`;
    case 'strindex':
      return `string index ${value} is out of bounds${where}`;
    case 'divzero':
      return `division by zero${where}`;
    case 'sliceindex':
      return `index ${value} is out of bounds for ${site.name ? `'${site.name}'` : 'a slice'}, which has ${extra.len} element${extra.len === 1 ? '' : 's'}${where}`;
    case 'nullfn':
      return `called '${site.name}', which holds no function${where}`;
    case 'slicerange':
      return `can't slice ${extra.lo}${site.inclusive ? `..=${(extra.hi - 1) | 0}` : `..${extra.hi}`} out of ${site.name ? `'${site.name}'` : 'a slice'}, which has ${extra.len} element${extra.len === 1 ? '' : 's'}${where}`;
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
 *   onBreak(line),                        a program compiled with { breaks } ran one of those lines
 * }
 */
export async function instantiate(compiled, opts = {}) {
  const print = opts.print ?? ((line) => console.log(line));
  const input = opts.input ?? { mouseX: compiled.width / 2, mouseY: compiled.height / 2, mouseDown: false, keys: new Set() };
  const clock = { now: opts.startTime ?? 0 };
  const audioRate = { value: opts.sampleRate ?? 44100 }; // what sample_rate() returns
  const onSound = opts.sound ?? null;
  const onBreak = opts.onBreak ?? null;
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
    __trap_bounds: (site, lo, hi, len) => {
      const info = compiled.traps[site];
      throw new KilnRuntimeError(trapMessage(info, lo, { lo, hi, len }), info);
    },
    // a program compiled with { debug: true }: see debugFrame() in debug.js
    __step: (id) => hooks.step(id),
    __stop: () => hooks.stop(),
    __enter: (f) => hooks.enter(f),
    __leave: () => hooks.leave(),
    // a program compiled with { breaks }: it ran a line with a breakpoint
    __break: (line) => onBreak?.(line),
  };
  const hooks = idleHooks();

  const { instance } = await WebAssembly.instantiate(compiled.binary, { env });
  memory = instance.exports.memory;
  const inst = new KilnInstance(instance, compiled, input, clock, audioRate);
  inst.debugHooks = hooks;
  return inst;
}

/** What a debug build's calls to the host do when nothing is stepping through it: go on. */
const idleHooks = () => ({ step: () => 0, stop: () => {}, enter: () => {}, leave: () => {} });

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

const isVectorType = (t) => ['f32x4', 'i32x4', 'boolx4', 'f64x2', 'boolx2'].includes(t);
/** A function value's type, like 'fn(int) -> int': its value is a position in the module's table. */
const isFnTypeName = (t) => typeof t === 'string' && t.startsWith('fn(');
const zeroLeaf = (t) => (t === 'str' ? '' : isVectorType(t) ? new Uint8Array(16) : 0);
const leavesOf = (d) => (typeof d === 'string' ? [d] : d.leaves);

/**
 * A value from its leaves (`get(i)`): scalars as is, structs as arrays of
 * fields, enums as { v: tag, f: fields }, slices as { ptr, len }.
 */
function decode(d, get) {
  if (typeof d === 'string') return get(0);
  if (d.slice) return { ptr: get(0), len: get(1) };
  if (d.struct) return d.fields.map(([, fd, idx]) => decode(fd, (i) => get(idx[i])));
  const tag = get(0);
  const v = d.variants[tag];
  return { v: tag, f: v ? v[1].map(([, fd, idx]) => decode(fd, (i) => get(idx[i]))) : [] };
}

/** Write a decoded value's leaves with `set(i, x)`. Leaves it doesn't set must already be zero. */
function encode(d, val, set) {
  if (typeof d === 'string') return set(0, val);
  if (d.slice) return set(0, val.ptr), set(1, val.len);
  if (d.struct) return d.fields.forEach(([, fd, idx], j) => encode(fd, val[j], (i, x) => set(idx[i], x)));
  set(0, val.v);
  d.variants[val.v][1].forEach(([, fd, idx], j) => encode(fd, val.f[j], (i, x) => set(idx[i], x)));
}

const zeroValue = (d) => decode(d, (i) => zeroLeaf(leavesOf(d)[i]));

/** Whether two type descriptors (which can be cyclic) describe the same type. */
function sameType(a, b, seen = new Map()) {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  if (seen.get(a) === b) return true;
  seen.set(a, b);
  if (a.slice || b.slice) return !!(a.slice && b.slice) && sameType(a.slice, b.slice, seen);
  if (a.struct !== b.struct || a.enum !== b.enum) return false;
  const fields = (x, y) => x.length === y.length && x.every(([n, d, l], i) => n === y[i][0] && String(l) === String(y[i][2]) && sameType(d, y[i][1], seen));
  if (a.struct) return fields(a.fields, b.fields);
  return a.variants.length === b.variants.length && a.variants.every(([n, f], i) => n === b.variants[i][0] && fields(f, b.variants[i][1]));
}

/**
 * The old value `ov` (of type `od`) carried over to type `nd`: struct fields
 * and enum variants match by name, scalars only if their type is the same, a
 * slice if `count.slice` finds where it points in the new program (see
 * transferState). Whatever doesn't carry over comes from `bv`, the new
 * program's initial value. `count` tallies scalars kept and reset.
 */
function merge(od, nd, ov, bv, count) {
  if (typeof nd === 'string') {
    const ok = od === nd && ov !== undefined;
    count[ok ? 'kept' : 'reset']++;
    return ok ? ov : bv;
  }
  if (nd.slice) {
    const moved = od.slice && count.slice?.(ov, nd);
    if (!moved) return reset(nd, bv, count);
    count.kept++;
    return moved;
  }
  if (nd.struct) {
    if (!od.struct) return reset(nd, bv, count);
    const move = od.struct === nd.struct && count.data?.[nd.struct];
    if (move) {
      const moved = move(ov);
      if (moved === null) return reset(nd, bv, count);
      if (moved) {
        count.kept++;
        return moved;
      }
    }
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

/** The array a slice points into, and the index of its first element: { arr, k }. */
function sliceHome(arrays, ptr, len) {
  for (const arr of arrays) {
    const off = ptr - arr.addr;
    if (!arr.stride || off < 0 || off % arr.stride) continue;
    const k = off / arr.stride;
    if (k + len <= arr.length) return { arr, k };
  }
  return null;
}

const ensure = (mem, end) => {
  if (end > mem.buffer.byteLength) mem.grow(Math.ceil((end - mem.buffer.byteLength) / 65536));
};
const align16 = (x) => Math.ceil(x / 16) * 16;

/**
 * The values of a program's vector globals, 16 bytes each. JS can't read a
 * v128 global, so they travel through free memory after the data, by way of
 * the function the compiler adds for this.
 */
function saveVectors(inst) {
  const n = inst.compiled.state.vectors;
  if (!n) return [];
  const mem = inst.exports.memory;
  const at = align16(inst.dataEnd);
  ensure(mem, at + 16 * n);
  inst.exports.__save_v128(at);
  return Array.from({ length: n }, (_, k) => new Uint8Array(mem.buffer.slice(at + 16 * k, at + 16 * k + 16)));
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

  const oldVectors = saveVectors(from);
  const newVectors = saveVectors(to); // their initial values, for whatever doesn't carry over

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
  // A slice keeps pointing at the same elements of the array of that name,
  // if the new program's array still has them; an empty one stays empty.
  const moveSlice = ({ ptr, len }, nd) => {
    const home = sliceHome(a.arrays, ptr, len);
    const arr = home && b.arrays.find((x) => x.name === home.arr.name && sameType(x.type, nd.slice));
    if (arr && home.k + len <= arr.length) return { ptr: arr.addr + home.k * arr.stride, len };
    return len === 0 ? { ptr: 0, len: 0 } : null;
  };
  // A function value is a position in the table, which an edit can reorder:
  // it keeps naming the function of the same name, if the new program has
  // one of that type in its table, and none stays none. Otherwise undefined:
  // the leaf resets.
  const moveFn = (idx, t) => {
    if (idx === 0) return 0;
    const name = a.functions[idx - 1]?.[0];
    const k = b.functions.findIndex(([n, ty]) => n === name && ty === t);
    return k < 0 ? undefined : k + 1;
  };
  // A sprite is where its pixels are in the program's sprite data, which an
  // edit can move: it becomes the sprite in the same place in the new list,
  // or resets if there's none. One the program made itself stays as it is.
  const moveSprite = (v) => {
    const k = (a.sprites ?? []).findIndex((s) => s[0] === v[0] && s[1] === v[1] && s[2] === v[2]);
    if (k < 0) return undefined;
    return b.sprites?.[k] ? [...b.sprites[k]] : null;
  };
  // A tune likewise: the tune in the same place in the new list.
  const moveTune = (v) => {
    const k = (a.tunes ?? []).findIndex((s) => s.every((x, i) => x === v[i]));
    if (k < 0) return undefined;
    return b.tunes?.[k] ? [...b.tunes[k]] : null;
  };
  // And a map: each new map is paired with an old one written the same way
  // (so one added above another doesn't disturb it), or failing that with
  // the one in its place (the one being edited).
  const oldMaps = a.maps ?? [];
  const newMaps = b.maps ?? [];
  const mapPair = new Map(); // old index -> new index
  const taken = new Set();
  newMaps.forEach((m, j) => {
    const i = oldMaps.findIndex((o, i) => !mapPair.has(i) && o.key === m.key);
    if (i >= 0) {
      mapPair.set(i, j);
      taken.add(j);
    }
  });
  newMaps.forEach((m, j) => {
    if (!taken.has(j) && j < oldMaps.length && !mapPair.has(j)) mapPair.set(j, j);
  });
  const moveMap = (v) => {
    const i = oldMaps.findIndex((o) => o.value.every((x, k) => x === v[k]));
    if (i < 0) return undefined;
    return mapPair.has(i) ? [...newMaps[mapPair.get(i)].value] : null;
  };
  const data = { Sprite: moveSprite, Tune: moveTune, Tilemap: moveMap };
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
  const readOld = (addr, t) => (isFnTypeName(t) ? moveFn(ov.getInt32(addr, true), t) : readMem(() => ov, text)(addr, t));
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
      if (isFnTypeName(oldLeaves[i])) return moveFn(e.value, oldLeaves[i]);
      return oldLeaves[i] === 'str' ? text(e.value) : e.value;
    };
    const getNew = (i) => {
      if (g.v128[i] !== null) return newVectors[g.v128[i]];
      const e = g.exports[i] && to.exports[g.exports[i]];
      if (!e) return zeroLeaf(newLeaves[i]);
      return newLeaves[i] === 'str' ? newText(e.value) : e.value;
    };
    const count = { kept: 0, reset: 0, slice: moveSlice, data };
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
    if (arr.name === '__map_cells') {
      // The cells of a map the edit left as it was keep what the program did
      // to them (a coin taken stays taken); a map written differently starts
      // as it's written now, since that's the edit being made.
      for (const [i, j] of mapPair) {
        const o = oldMaps[i];
        const m = newMaps[j];
        if (o.key !== m.key) continue;
        const [w, h, , , at] = m.value;
        const from = old.addr + o.value[4] * old.stride;
        new Uint8Array(newMem.buffer, arr.addr + at * arr.stride, w * h * arr.stride).set(new Uint8Array(oldMem.buffer, from, w * h * old.stride));
      }
      continue;
    }
    const n = Math.min(old.length, arr.length);
    const count = { kept: 0, reset: 0, slice: moveSlice, data };
    const oldLeaves = leavesOf(old.type);
    const newLeaves = leavesOf(arr.type);
    if (sameType(old.type, arr.type) && !newLeaves.some((t) => t === 'str' || isFnTypeName(t)) && !holdsPointer(arr.type)) {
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

// ------------------------------------------------------------- rewinding

/**
 * A random() whose state can be saved and restored (mulberry32), so a replay
 * of the same frames draws the same numbers.
 */
export function seededRandom(seed = 1) {
  let s = seed | 0;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.state = () => s;
  next.setState = (v) => (s = v);
  return next;
}

const PAGE = 4096;

/** The exported globals JS can read and write: the mutable ones that aren't vectors. */
function plainGlobals(inst) {
  if (!inst.plainGlobals) {
    inst.plainGlobals = Object.values(inst.exports).filter((e) => {
      if (!(e instanceof WebAssembly.Global)) return false;
      try {
        e.value = e.value; // throws for constants, and for v128, which JS can't read
        return true;
      } catch {
        return false;
      }
    });
  }
  return inst.plainGlobals;
}

const samePage = (a, b) => {
  const x = new Uint32Array(a.buffer, a.byteOffset, PAGE / 4);
  const y = new Uint32Array(b.buffer, b.byteOffset, PAGE / 4);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
};

/**
 * Everything a frame can change, so it can be put back: the memory in 4 KB
 * pages, and the globals (vectors go through memory first). A page that hasn't
 * changed since `prev` is shared with it, so keeping many of these is cheap.
 * The program needs { exportState: true }, so that its globals are exported.
 */
export function saveState(inst, prev = null) {
  if (inst.compiled.state?.vectors) {
    const at = align16(inst.dataEnd);
    ensure(inst.exports.memory, at + 16 * inst.compiled.state.vectors);
    inst.exports.__save_v128(at);
  }
  const bytes = new Uint8Array(inst.exports.memory.buffer);
  const pages = [];
  for (let o = 0, i = 0; o < bytes.length; o += PAGE, i++) {
    const page = bytes.subarray(o, o + PAGE);
    const old = prev?.pages[i];
    pages.push(old && samePage(old, page) ? old : page.slice());
  }
  return { pages, size: bytes.length, dataEnd: inst.dataEnd, globals: plainGlobals(inst).map((g) => g.value) };
}

/** Put back what saveState() saved, into the same instance. */
export function loadState(inst, saved) {
  const mem = inst.exports.memory;
  ensure(mem, saved.size);
  const bytes = new Uint8Array(mem.buffer);
  saved.pages.forEach((page, i) => bytes.set(page, i * PAGE));
  if (bytes.length > saved.size) bytes.fill(0, saved.size); // memory can grow, but not shrink
  plainGlobals(inst).forEach((g, i) => (g.value = saved.globals[i]));
  inst.dataEnd = saved.dataEnd;
  if (inst.compiled.state?.vectors) inst.exports.__load_v128(align16(inst.dataEnd));
}

// ------------------------------------------------------------- profiling

/**
 * What a program compiled with { profile: true } counted since the last
 * call, and resets the counters: how many times each statement ran (a loop
 * counts each test of its condition), indexed like compiled.profile.sites.
 */
export function takeProfile(inst) {
  const p = inst.compiled.profile;
  if (!p) return null;
  const counters = new Uint32Array(inst.exports.memory.buffer, p.addr, p.sites.length);
  const counts = Float64Array.from(counters);
  counters.fill(0);
  return counts;
}

/**
 * Counts summed up by line and by function, hottest first, divided by
 * `frames`. A line's `runs` is the most any statement on it ran, and its
 * `cost` estimates the wasm instructions it executed: each statement's own
 * instructions (not those of statements nested in it, or of the functions
 * it calls) times its runs. `total` is the cost of everything.
 */
export function profileLines(profile, counts, frames = 1) {
  const lines = new Map();
  const fns = new Map();
  let total = 0;
  profile.sites.forEach((s, i) => {
    const n = counts[i] / frames;
    if (!n) return;
    const cost = n * s.size;
    total += cost;
    const key = `${s.origin}:${s.line}`;
    let line = lines.get(key);
    if (!line) lines.set(key, (line = { origin: s.origin, line: s.line, fn: s.fn, runs: 0, cost: 0 }));
    line.runs = Math.max(line.runs, n);
    line.cost += cost;
    const fkey = `${s.origin}:${s.fn}`;
    let fn = fns.get(fkey);
    if (!fn) fns.set(fkey, (fn = { origin: s.origin, fn: s.fn, cost: 0 }));
    fn.cost += cost;
  });
  const hottest = (a, b) => b.cost - a.cost;
  return { lines: [...lines.values()].sort(hottest), fns: [...fns.values()].sort(hottest), total };
}

// ------------------------------------------------------------- inspecting state

const typeName = (d) => (typeof d === 'string' ? d : d.slice ? `[${typeName(d.slice)}]` : d.struct ?? d.enum);

/**
 * Whether a value of this type points into the program's memory, so it has
 * to move when it's copied to another program: a slice, or a sprite or tune
 * (where its data starts).
 */
function holdsPointer(d, seen = new Set()) {
  if (typeof d === 'string') return false;
  if (d.slice || d.struct === 'Sprite' || d.struct === 'Tune' || d.struct === 'Tilemap') return true;
  if (seen.has(d)) return false;
  seen.add(d);
  const fields = d.fields ?? d.variants.flatMap((v) => v[1]);
  return fields.some(([, fd]) => holdsPointer(fd, seen));
}

/** A vector's 16 bytes as Kiln prints it: f32x4(1.0, 2.0, 3.0, 4.0). */
function showVector(t, bytes) {
  const b = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 16);
  const lanes =
    t === 'f32x4' ? [...new Float32Array(b)].map(formatF32)
    : t === 'f64x2' ? [...new Float64Array(b)].map(formatFloat)
    : t === 'i32x4' ? [...new Int32Array(b)].map(String)
    : t === 'boolx4' ? [...new Int32Array(b)].map((x) => String(x !== 0))
    : [0, 2].map((i) => String(new Int32Array(b)[i] !== 0)); // boolx2: two 64-bit lanes
  return `${t}(${lanes.join(', ')})`;
}

/**
 * A decoded value as text, the way print shows it, except that strings are
 * quoted and a slice shows which elements of which array it holds.
 */
function show(d, v, arrays) {
  if (typeof d === 'string') {
    if (d === 'int') return String(v);
    if (d === 'float') return formatFloat(Number(v.toPrecision(7))); // short enough to scan
    if (d === 'bool') return v ? 'true' : 'false';
    if (d === 'str') return JSON.stringify(v);
    if (isFnTypeName(d)) return v ?? 'none';
    return v === undefined ? `${d}(?)` : showVector(d, v);
  }
  if (d.slice) {
    if (v.len === 0 && v.ptr === 0) return '[]';
    const home = sliceHome(arrays, v.ptr, v.len);
    return home ? `${home.arr.name}[${home.k}..${home.k + v.len}]` : `[${v.len} at ${v.ptr}]`;
  }
  // a tuple's name is its types, (int, float): it shows as (1, 2.0)
  if (d.struct) return `${d.struct.startsWith('(') ? '' : d.struct}(${d.fields.map(([, fd], j) => show(fd, v[j], arrays)).join(', ')})`;
  const variant = d.variants[v.v];
  if (!variant) return `${d.enum}.? (tag ${v.v})`;
  const fields = variant[1].map(([, fd], j) => show(fd, v.f[j], arrays));
  return `${d.enum}.${variant[0]}${fields.length ? `(${fields.join(', ')})` : ''}`;
}

/** Reading values of each leaf type out of a program's memory: str and function values by what they point to. */
function memoryReader(inst) {
  const st = inst.compiled.state;
  const mem = inst.exports.memory;
  const view = new DataView(mem.buffer);
  const text = (ptr) => decoder.decode(new Uint8Array(mem.buffer, ptr + 4, view.getInt32(ptr, true)));
  const fnName = (idx) => (idx === 0 ? null : st?.functions[idx - 1]?.[0] ?? `#${idx}`);
  const read = (addr, t) =>
    t === 'float' ? view.getFloat64(addr, true)
    : t === 'str' ? text(view.getInt32(addr, true))
    : isVectorType(t) ? new Uint8Array(mem.buffer.slice(addr, addr + 16))
    : isFnTypeName(t) ? fnName(view.getInt32(addr, true))
    : view.getInt32(addr, true);
  return { view, text, fnName, read };
}

/**
 * Watching some of a program's own globals for changes (needs { exportState: true }).
 * sample() reads their plain values, cheaply enough to call between any two
 * statements; changed(a, b) is the first global whose values differ between
 * two samples (-1: none); text(i, sample) shows global i as it was then.
 * Vector parts aren't compared.
 */
export function globalWatcher(inst, names) {
  const st = inst.compiled.state;
  const gs = (st?.globals ?? []).filter((g) => g.origin === 'user' && names.includes(g.name));
  const leaves = gs.map((g) => g.exports.map((e) => (e === null ? null : inst.exports[e])));
  const sample = () => leaves.map((ls) => ls.map((e) => e?.value));
  const changed = (a, b) => a.findIndex((vs, i) => vs.some((v, k) => !Object.is(v, b[i][k])));
  const text = (i, values) => {
    const g = gs[i];
    const { text: str, fnName } = memoryReader(inst);
    const ls = leavesOf(g.type);
    const value = decode(g.type, (k) => (g.v128[k] !== null ? new Uint8Array(16) : ls[k] === 'str' ? str(values[i][k]) : isFnTypeName(ls[k]) ? fnName(values[i][k]) : values[i][k]));
    return show(g.type, value, st.arrays);
  };
  return { names: gs.map((g) => g.name), sample, changed, text };
}

/**
 * A snapshot of a program's own globals and arrays, for display: each with
 * its name, type and value as text. An array of enums is summed up by how
 * many elements hold each variant; any other array shows its first elements.
 * Needs a program compiled with { exportState: true }.
 */
export function inspectState(inst, { items = 8 } = {}) {
  const st = inst.compiled.state;
  if (!st) return [];
  const vectors = saveVectors(inst);
  const { view, text, fnName, read } = memoryReader(inst);
  const out = [];
  for (const g of st.globals) {
    if (g.origin !== 'user') continue;
    const leaves = leavesOf(g.type);
    const get = (i) => {
      if (g.v128[i] !== null) return vectors[g.v128[i]];
      const e = inst.exports[g.exports[i]];
      return leaves[i] === 'str' ? text(e.value) : isFnTypeName(leaves[i]) ? fnName(e.value) : e.value;
    };
    const value = decode(g.type, get);
    // watchable: globalWatcher can see it change (it can't read vector lanes)
    const entry = { name: g.name, kind: 'global', type: typeName(g.type), value: show(g.type, value, st.arrays), editable: false, watchable: g.v128.some((s) => s === null) };
    if (['int', 'float', 'bool'].includes(g.type)) {
      entry.editable = true;
      entry.exact = g.type === 'bool' ? (value ? 'true' : 'false') : formatFloat(value).replace(/\.0$/, g.type === 'int' ? '' : '.0');
    } else if (isFnTypeName(g.type)) {
      // any function of its type that the program uses as a value
      entry.editable = true;
      entry.exact = value ?? 'none';
      entry.choices = ['none', ...st.functions.filter(([, t]) => t === g.type).map(([n]) => n)];
    }
    out.push(entry);
  }
  for (const a of st.arrays) {
    if (a.origin !== 'user') continue;
    const leaves = leavesOf(a.type);
    const at = (k) => (i) => read(a.addr + k * a.stride + a.offsets[i], leaves[i]);
    let value;
    if (a.type.enum) {
      const counts = new Map();
      for (let k = 0; k < a.length; k++) {
        const tag = view.getInt32(a.addr + k * a.stride + a.offsets[0], true);
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      value = [...counts]
        .sort((x, y) => y[1] - x[1])
        .map(([tag, n]) => `${a.type.variants[tag]?.[0] ?? `tag ${tag}`} ×${n}`)
        .join(', ');
    } else {
      const shown = Math.min(items, a.length);
      const vals = Array.from({ length: shown }, (_, k) => show(a.type, decode(a.type, at(k)), st.arrays));
      value = `[${vals.join(', ')}${a.length > shown ? ', …' : ''}]`;
    }
    out.push({ name: a.name, kind: 'array', type: `[${typeName(a.type)}; ${a.length}]`, value, editable: false });
  }
  return out;
}

/**
 * Set a global of type int, float or bool from text, as typed in an
 * inspector, or a function value from the name of a function (one in the
 * program's table, of the right type) or none. Returns an error message, or
 * null when it worked.
 */
export function pokeState(inst, name, input) {
  const st = inst.compiled.state;
  const g = st?.globals.find((x) => x.name === name && x.origin === 'user');
  const fn = g && isFnTypeName(g.type);
  if (!g || (!fn && !['int', 'float', 'bool'].includes(g.type))) return `${name} can't be edited here`;
  const s = String(input).trim();
  let v;
  if (fn) {
    const names = st.functions.filter(([, t]) => t === g.type).map(([n]) => n);
    if (s === 'none') v = 0;
    else if (names.includes(s)) v = st.functions.findIndex(([n, t]) => n === s && t === g.type) + 1;
    else return names.length ? `expected none or one of: ${names.join(', ')}` : 'expected none: no other function of this type is used as a value';
  } else if (g.type === 'bool') {
    if (s !== 'true' && s !== 'false') return 'expected true or false';
    v = s === 'true' ? 1 : 0;
  } else {
    v = Number(s.replaceAll('_', ''));
    if (s === '' || !Number.isFinite(v)) return `expected ${g.type === 'int' ? 'an int' : 'a number'}`;
    if (g.type === 'int') {
      if (!Number.isInteger(v) || v < -(2 ** 31) || v > 2 ** 32 - 1) return 'expected a 32-bit int';
      v |= 0;
    }
  }
  inst.exports[g.exports[0]].value = v;
  return null;
}

/** What debug.js needs from here to read a stopped program's variables. */
export const debugHelpers = { memoryReader, leavesOf, decode, show, typeName, align16, ensure, idleHooks };
