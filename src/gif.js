// Animated GIF encoder: RGBA frames in, GIF bytes out. No dependencies, so the
// CLI and the playground share it.
//
// - A frame keeps its colors exactly when it has at most 255 of them (one
//   index is kept free for transparency). Otherwise median cut picks 255.
// - Only what changed is stored. Each frame is cropped to the rectangle that
//   changed since the previous one, and unchanged pixels inside it are
//   transparent, so the viewer keeps showing what was there.
// - A frame identical to the previous one isn't stored; the previous one just
//   stays up longer.
// - Colors go into the global color table as frames bring them, while it has
//   room. Only a frame whose new colors don't fit gets a table of its own.
// - Index 0 of every table means transparent.

const MAX_CODES = 4096;

class Bytes {
  constructor(size = 1 << 16) {
    this.buf = new Uint8Array(size);
    this.length = 0;
  }
  reserve(n) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  byte(b) {
    this.reserve(1);
    this.buf[this.length++] = b;
  }
  word(w) {
    this.byte(w & 0xff);
    this.byte((w >> 8) & 0xff);
  }
  bytes(arr) {
    this.reserve(arr.length);
    this.buf.set(arr, this.length);
    this.length += arr.length;
  }
  ascii(s) {
    for (const ch of s) this.byte(ch.charCodeAt(0));
  }
  result() {
    return this.buf.slice(0, this.length);
  }
}

const bitsFor = (n) => Math.max(1, Math.ceil(Math.log2(Math.max(2, n))));

export class GifEncoder {
  /**
   * width, height: the frames' size in pixels.
   * options.scale: an integer to scale up by, with square pixels (default 1).
   * options.fps: at most this many frames a second (default 30). addFrame()
   *   drops frames that come sooner; GIF delays are in hundredths of a second.
   * options.loop: repeat forever (default true).
   */
  constructor(width, height, { scale = 1, fps = 30, loop = true } = {}) {
    this.width = width;
    this.height = height;
    this.scale = Math.max(1, Math.floor(scale));
    this.minDelay = Math.max(2, Math.round(100 / fps)); // browsers slow down anything under 2
    this.loop = loop;
    this.prev = null; // the last stored frame, as 0xRRGGBB
    this.cur = new Uint32Array(width * height);
    this.frames = []; // { start, bytes }: start in hundredths of a second
    this.size = 0;
    // the global color table: slot 0 is transparent, the rest fill up as colors appear
    this.global = { colors: [0], index: new Map() };
    // LZW dictionary: key (prefix << 8 | index) -> code, valid while gen matches
    this.codes = new Int16Array(1 << 20);
    this.gens = new Uint16Array(1 << 20);
    this.gen = 0;
    // median cut works on a 5-bit-per-channel histogram
    this.hist = new Uint32Array(32768);
    this.sums = new Float64Array(32768 * 3);
    this.binPalette = new Uint8Array(32768);
  }

  /** The number of frames stored so far. */
  get length() {
    return this.frames.length;
  }

  /** About how many bytes the GIF would take if it ended now. */
  get byteLength() {
    return this.size + 800 + this.global.colors.length * 3;
  }

  /**
   * Add a frame shown from `time` (seconds) until the next one. Returns false
   * if it was dropped, because it came too soon or nothing changed.
   */
  addFrame(rgba, time) {
    const start = Math.round(time * 100);
    const last = this.frames[this.frames.length - 1];
    if (last && start - last.start < this.minDelay) return false;
    const { width: w, height: h, cur } = this;
    for (let i = 0, j = 0; i < w * h; i++, j += 4) cur[i] = (rgba[j] << 16) | (rgba[j + 1] << 8) | rgba[j + 2];
    const prev = this.prev;
    // the rectangle that changed
    let x0 = 0;
    let y0 = 0;
    let x1 = w - 1;
    let y1 = h - 1;
    if (prev) {
      x0 = w;
      y0 = h;
      x1 = -1;
      y1 = -1;
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          if (cur[row + x] !== prev[row + x]) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            y1 = y;
          }
        }
      }
      if (x1 < 0) return false;
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    // the colors of the pixels that changed: do the new ones fit in the global table?
    const g = this.global;
    const fresh = new Set();
    const local = new Map(); // every color, in case they don't
    let fits = true;
    let exact = true;
    scan: for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const c = cur[row + x];
        if (prev && c === prev[row + x]) continue;
        if (fits && !g.index.has(c) && !fresh.has(c)) {
          if (g.colors.length + fresh.size === 256) fits = false;
          else fresh.add(c);
        }
        if (exact && !local.has(c)) {
          if (local.size === 255) exact = false;
          else local.set(c, local.size + 1);
        }
        if (!exact && !fits) break scan;
      }
    }
    let palette = null; // a local color table, or null for the global one
    let lookup;
    if (fits) {
      for (const c of fresh) {
        g.index.set(c, g.colors.length);
        g.colors.push(c);
      }
      lookup = (c) => g.index.get(c);
    } else if (exact) {
      palette = [0, ...local.keys()];
      lookup = (c) => local.get(c);
    } else {
      palette = [0, ...this.medianCut(x0, y0, x1, y1, 255)];
      const map = this.binPalette;
      lookup = (c) => map[((c >> 9) & 0x7c00) | ((c >> 6) & 0x3e0) | ((c >> 3) & 0x1f)] + 1;
    }
    const bits = bitsFor((palette ?? g.colors).length);
    const transparent = 0;
    // indices, scaled up
    const s = this.scale;
    const sw = bw * s;
    const pixels = new Uint8Array(sw * bh * s);
    let k = 0;
    let lastC = -1;
    let lastV = 0;
    for (let y = y0; y <= y1; y++) {
      const rowStart = k;
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const c = cur[row + x];
        let v;
        if (prev && c === prev[row + x]) v = transparent;
        else if (c === lastC) v = lastV;
        else v = lastV = lookup((lastC = c));
        if (s === 1) pixels[k++] = v;
        else for (let r = 0; r < s; r++) pixels[k++] = v;
      }
      for (let r = 1; r < s; r++) {
        pixels.copyWithin(k, rowStart, rowStart + sw);
        k += sw;
      }
    }
    const out = new Bytes(4096);
    // graphic control extension; its delay is filled in by finish()
    out.bytes([0x21, 0xf9, 0x04, (1 << 2) | (prev ? 1 : 0), 0, 0, transparent, 0]);
    // image descriptor
    out.byte(0x2c);
    out.word(x0 * s);
    out.word(y0 * s);
    out.word(sw);
    out.word(bh * s);
    if (palette) {
      out.byte(0x80 | (bits - 1));
      writeTable(out, palette, bits);
    } else {
      out.byte(0);
    }
    this.lzw(pixels, Math.max(2, bits), out);
    this.frames.push({ start, bytes: out.result() });
    this.size += out.length;
    if (!this.prev) this.prev = new Uint32Array(w * h);
    this.prev.set(cur);
    return true;
  }

  /**
   * Reduce the changed pixels in a rectangle to at most `max` colors, by median
   * cut on a 5-bit-per-channel histogram: split the box of colors with the
   * largest squared error, along its widest axis, where the split leaves the
   * least error. Each histogram bin then maps to its nearest color.
   */
  medianCut(x0, y0, x1, y1, max) {
    const { hist, sums, cur, prev, width: w } = this;
    const used = [];
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const c = cur[row + x];
        if (prev && c === prev[row + x]) continue;
        const bin = ((c >> 9) & 0x7c00) | ((c >> 6) & 0x3e0) | ((c >> 3) & 0x1f);
        if (hist[bin]++ === 0) used.push(bin);
        sums[bin * 3] += (c >> 16) & 0xff;
        sums[bin * 3 + 1] += (c >> 8) & 0xff;
        sums[bin * 3 + 2] += c & 0xff;
      }
    }
    const mean = (bin, a) => sums[bin * 3 + a] / hist[bin];
    // a box: its bins, pixel count, mean color, and the squared error along each axis
    const box = (bins) => {
      let n = 0;
      const m = [0, 0, 0];
      for (const b of bins) {
        n += hist[b];
        for (let a = 0; a < 3; a++) m[a] += sums[b * 3 + a];
      }
      for (let a = 0; a < 3; a++) m[a] /= n;
      const err = [0, 0, 0];
      for (const b of bins) {
        for (let a = 0; a < 3; a++) {
          const d = mean(b, a) - m[a];
          err[a] += d * d * hist[b];
        }
      }
      const axis = err.indexOf(Math.max(...err));
      return { bins, n, m, axis, err: err[0] + err[1] + err[2] };
    };
    const boxes = [box(used)];
    while (boxes.length < max) {
      let best = -1;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].bins.length > 1 && boxes[i].err > 0 && (best < 0 || boxes[i].err > boxes[best].err)) best = i;
      }
      if (best < 0) break;
      const { bins, axis } = boxes[best];
      bins.sort((p, q) => mean(p, axis) - mean(q, axis));
      // the cut with the least squared error along the axis, from prefix sums
      let tn = 0;
      let ts = 0;
      let tq = 0;
      for (const b of bins) {
        const v = mean(b, axis);
        tn += hist[b];
        ts += v * hist[b];
        tq += v * v * hist[b];
      }
      let ln = 0;
      let ls = 0;
      let lq = 0;
      let cut = 1;
      let least = Infinity;
      for (let i = 0; i < bins.length - 1; i++) {
        const b = bins[i];
        const v = mean(b, axis);
        ln += hist[b];
        ls += v * hist[b];
        lq += v * v * hist[b];
        const rn = tn - ln;
        const e = lq - (ls * ls) / ln + (tq - lq) - ((ts - ls) * (ts - ls)) / rn;
        if (e < least) {
          least = e;
          cut = i + 1;
        }
      }
      boxes.splice(best, 1, box(bins.slice(0, cut)), box(bins.slice(cut)));
    }
    const palette = boxes.map((b) => (Math.round(b.m[0]) << 16) | (Math.round(b.m[1]) << 8) | Math.round(b.m[2]));
    for (const bin of used) {
      // the nearest color, which is usually but not always the bin's own box
      const r = mean(bin, 0);
      const g = mean(bin, 1);
      const bl = mean(bin, 2);
      let nearest = 0;
      let least = Infinity;
      for (let i = 0; i < boxes.length; i++) {
        const m = boxes[i].m;
        const d = (r - m[0]) ** 2 + (g - m[1]) ** 2 + (bl - m[2]) ** 2;
        if (d < least) {
          least = d;
          nearest = i;
        }
      }
      this.binPalette[bin] = nearest;
    }
    for (const bin of used) {
      hist[bin] = 0;
      sums[bin * 3] = sums[bin * 3 + 1] = sums[bin * 3 + 2] = 0;
    }
    return palette;
  }

  /** LZW-compress indices into GIF sub-blocks. */
  lzw(pixels, minCodeSize, out) {
    const { codes, gens } = this;
    const clear = 1 << minCodeSize;
    const eoi = clear + 1;
    let size = minCodeSize + 1;
    let next = eoi + 1;
    const newGen = () => {
      if (++this.gen === 0x10000) {
        gens.fill(0);
        this.gen = 1;
      }
    };
    newGen();
    let gen = this.gen;
    // codes go into a bit buffer, which goes into blocks of up to 255 bytes
    const block = new Uint8Array(255);
    let fill = 0;
    let acc = 0;
    let nbits = 0;
    const emit = (code) => {
      acc |= code << nbits;
      nbits += size;
      while (nbits >= 8) {
        block[fill++] = acc & 0xff;
        acc >>>= 8;
        nbits -= 8;
        if (fill === 255) {
          out.byte(255);
          out.bytes(block);
          fill = 0;
        }
      }
    };
    out.byte(minCodeSize);
    emit(clear);
    let prefix = pixels[0];
    for (let i = 1; i < pixels.length; i++) {
      const k = pixels[i];
      const key = (prefix << 8) | k;
      if (gens[key] === gen) {
        prefix = codes[key];
        continue;
      }
      emit(prefix);
      if (next === MAX_CODES) {
        emit(clear);
        size = minCodeSize + 1;
        next = eoi + 1;
        newGen();
        gen = this.gen;
      } else {
        if (next >= 1 << size) size++;
        codes[key] = next++;
        gens[key] = gen;
      }
      prefix = k;
    }
    emit(prefix);
    emit(eoi);
    if (nbits > 0) {
      block[fill++] = acc & 0xff;
      if (fill === 255) {
        out.byte(255);
        out.bytes(block);
        fill = 0;
      }
    }
    if (fill) {
      out.byte(fill);
      out.bytes(block.subarray(0, fill));
    }
    out.byte(0);
  }

  /** The GIF. `endTime` (seconds) is when the last frame stops showing. */
  finish(endTime) {
    const out = new Bytes();
    const s = this.scale;
    out.ascii('GIF89a');
    out.word(this.width * s);
    out.word(this.height * s);
    const bits = bitsFor(this.global.colors.length);
    out.byte(0x80 | ((8 - 1) << 4) | (bits - 1));
    out.byte(0); // background: slot 0
    out.byte(0); // square pixels
    writeTable(out, this.global.colors, bits);
    if (this.loop && this.frames.length > 1) {
      out.bytes([0x21, 0xff, 0x0b]);
      out.ascii('NETSCAPE2.0');
      out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);
    }
    const frames = this.frames;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const end = i + 1 < frames.length ? frames[i + 1].start : endTime !== undefined ? Math.round(endTime * 100) : f.start + this.minDelay;
      const delay = Math.min(0xffff, Math.max(this.minDelay, end - f.start));
      f.bytes[4] = delay & 0xff;
      f.bytes[5] = delay >> 8;
      out.bytes(f.bytes);
    }
    out.byte(0x3b);
    return out.result();
  }
}

function writeTable(out, colors, bits) {
  const n = 1 << bits;
  out.reserve(n * 3);
  for (let i = 0; i < n; i++) {
    const c = colors[i] ?? 0;
    out.byte((c >> 16) & 0xff);
    out.byte((c >> 8) & 0xff);
    out.byte(c & 0xff);
  }
}
