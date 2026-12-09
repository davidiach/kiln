// A small GIF decoder for the tests, written separately from src/gif.js so it
// checks the encoder rather than mirroring it. It composites frames the way a
// viewer does (disposal 0/1 only, which is all the encoder writes) and returns
// each one as RGBA with its delay.

export function decodeGif(bytes) {
  let p = 0;
  const u8 = () => bytes[p++];
  const u16 = () => {
    const v = bytes[p] | (bytes[p + 1] << 8);
    p += 2;
    return v;
  };
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  if (sig !== 'GIF89a' && sig !== 'GIF87a') throw new Error(`not a GIF: ${sig}`);
  p = 6;
  const width = u16();
  const height = u16();
  const packed = u8();
  const bg = u8();
  u8(); // aspect
  const readTable = (size) => {
    const t = [];
    for (let i = 0; i < size; i++) {
      t.push([bytes[p], bytes[p + 1], bytes[p + 2]]);
      p += 3;
    }
    return t;
  };
  const globalTable = packed & 0x80 ? readTable(1 << ((packed & 7) + 1)) : null;
  const canvas = new Uint8Array(width * height * 4);
  const frames = [];
  let loop = null;
  let gce = null;
  const subBlocks = () => {
    const parts = [];
    for (let n = u8(); n; n = u8()) {
      parts.push(bytes.subarray(p, p + n));
      p += n;
    }
    const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
    let o = 0;
    for (const b of parts) {
      out.set(b, o);
      o += b.length;
    }
    return out;
  };
  for (;;) {
    const b = u8();
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = u8();
      if (label === 0xf9) {
        u8(); // block size 4
        const f = u8();
        gce = { disposal: (f >> 2) & 7, transparent: f & 1 ? null : -1, delay: u16() };
        const t = u8();
        if (gce.transparent === null) gce.transparent = t;
        u8();
      } else if (label === 0xff) {
        const app = subBlocks();
        const id = String.fromCharCode(...app.subarray(0, 11));
        if (id === 'NETSCAPE2.0') loop = app[12] | (app[13] << 8);
      } else {
        subBlocks();
      }
      continue;
    }
    if (b !== 0x2c) throw new Error(`unexpected block 0x${b.toString(16)} at ${p - 1}`);
    const left = u16();
    const top = u16();
    const w = u16();
    const h = u16();
    const f = u8();
    if (f & 0x40) throw new Error('interlaced frames are not supported');
    const table = f & 0x80 ? readTable(1 << ((f & 7) + 1)) : globalTable;
    if (!table) throw new Error('no color table');
    if (left + w > width || top + h > height) throw new Error('frame outside the screen');
    const minCodeSize = u8();
    const indices = lzwDecode(subBlocks(), minCodeSize, w * h);
    const trans = gce?.transparent ?? -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = indices[y * w + x];
        if (v === trans) continue;
        if (v >= table.length) throw new Error(`index ${v} outside a table of ${table.length}`);
        const o = ((top + y) * width + left + x) * 4;
        canvas[o] = table[v][0];
        canvas[o + 1] = table[v][1];
        canvas[o + 2] = table[v][2];
        canvas[o + 3] = 255;
      }
    }
    frames.push({ rgba: canvas.slice(), delay: gce?.delay ?? 0, rect: [left, top, w, h], local: !!(f & 0x80), transparent: trans });
    if (gce && gce.disposal > 1) throw new Error(`disposal ${gce.disposal} is not supported`);
    gce = null;
  }
  return { width, height, bg, loop, frames, globalTable };
}

function lzwDecode(data, minCodeSize, count) {
  const out = new Uint8Array(count);
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  // each code is a string: its last byte, its prefix code, its length
  const last = new Uint8Array(4096);
  const prefix = new Int16Array(4096);
  const lengths = new Uint16Array(4096);
  for (let i = 0; i < clear; i++) {
    last[i] = i;
    prefix[i] = -1;
    lengths[i] = 1;
  }
  let size = minCodeSize + 1;
  let next = eoi + 1;
  let prev = -1;
  let o = 0;
  let bitPos = 0;
  const read = () => {
    let v = 0;
    for (let i = 0; i < size; i++, bitPos++) {
      const byte = data[bitPos >> 3];
      if (byte === undefined) throw new Error('LZW data ended early');
      v |= ((byte >> (bitPos & 7)) & 1) << i;
    }
    return v;
  };
  const first = (code) => {
    while (prefix[code] >= 0) code = prefix[code];
    return last[code];
  };
  const write = (code) => {
    const n = lengths[code];
    if (o + n > count) throw new Error('too many pixels');
    for (let i = n - 1, c = code; i >= 0; i--, c = prefix[c]) out[o + i] = last[c];
    o += n;
  };
  for (;;) {
    const code = read();
    if (code === clear) {
      size = minCodeSize + 1;
      next = eoi + 1;
      prev = -1;
      continue;
    }
    if (code === eoi) break;
    if (prev < 0) {
      if (code >= clear) throw new Error(`bad first code ${code}`);
      write(code);
      prev = code;
      continue;
    }
    let k;
    if (code < next) k = first(code);
    else if (code === next) k = first(prev);
    else throw new Error(`code ${code} ahead of the table (${next})`);
    if (next < 4096) {
      last[next] = k;
      prefix[next] = prev;
      lengths[next] = lengths[prev] + 1;
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    write(code);
    prev = code;
  }
  if (o !== count) throw new Error(`frame has ${o} pixels, expected ${count}`);
  return out;
}
