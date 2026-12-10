// Sprites: pixel art written in the code.
//
//   let FOX = sprite(`
//     ..6...6.
//     .666.666
//     66f6666.
//   `);
//
// Each character is a pixel: 0-9 and a-f pick a color of the palette (the
// default one below, or the program's own: sprite(`...`, [0x102030, ...])),
// and . leaves the pixel see-through. Whitespace around each row is ignored,
// so the rows can be indented with the code. The checker turns the literal
// into a Sprite(w, h, at): its size and where its colors start in the
// prelude's __sprite_pixels, which holds the colors of every sprite in the
// program, one int per pixel (-1 for none). The playground's pixel editor
// reads and writes the same text with parseSprite and spriteText.

/** The default palette: sprite pixels 0-9 and a-f. */
export const PALETTE = [
  0x14121c, // 0 black
  0x4a4458, // 1 dark gray
  0x9a94a6, // 2 gray
  0xf4f0e8, // 3 white
  0x7a3a24, // 4 brown
  0xd8452e, // 5 red
  0xf08c2c, // 6 orange
  0xf7d548, // 7 yellow
  0x2f6b3a, // 8 dark green
  0x63c552, // 9 green
  0x23407e, // a dark blue
  0x3f8ae0, // b blue
  0x82d9ef, // c sky
  0x7d3f9e, // d purple
  0xec78ae, // e pink
  0xf5c39a, // f peach
];

export const DIGITS = '0123456789abcdef';
export const MAX_SPRITE = 256; // pixels on a side

/**
 * The rows of a sprite literal's text. Returns { rows, w, h } with rows as
 * arrays of palette indices (-1: none), or { error, offset, length, hint }
 * where offset is into the text. `colors` is how many the palette has.
 */
export function parseSprite(text, colors = PALETTE.length) {
  const lines = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length;
    lines.push({ text: line.trim(), at: at + lead });
    at += line.length + 1;
  }
  let first = lines.findIndex((l) => l.text);
  if (first < 0) return { error: 'a sprite needs at least one row of pixels', offset: 0, length: text.length, hint: 'write a row like ..77.. (0-9 and a-f are colors, . is none)' };
  const last = lines.findLastIndex((l) => l.text);
  const rows = [];
  let w = 0;
  for (let k = first; k <= last; k++) {
    const { text: row, at: start } = lines[k];
    if (!row) return { error: 'an empty line inside a sprite', offset: start, length: 0, hint: 'write a row of dots (.) for a row with nothing in it' };
    const px = [];
    for (let i = 0; i < row.length; i++) {
      const ch = row[i].toLowerCase();
      if (ch === '.') px.push(-1);
      else if (DIGITS.includes(ch) && DIGITS.indexOf(ch) < colors) px.push(DIGITS.indexOf(ch));
      else {
        const at = { offset: start + i, length: 1 };
        if (DIGITS.includes(ch)) return { error: `'${row[i]}' is past the end of this sprite's palette, which has ${colors} color${colors === 1 ? '' : 's'}`, ...at, hint: `use 0${colors > 1 ? `-${DIGITS[colors - 1]}` : ''}, or . for none` };
        if (ch === ' ' || ch === '\t') return { error: 'a space inside a row of a sprite', ...at, hint: 'write . for a pixel with nothing in it' };
        return { error: `'${row[i]}' isn't a pixel`, ...at, hint: 'use 0-9 or a-f for a color of the palette, or . for none' };
      }
    }
    if (rows.length && px.length !== w) {
      const n = rows.length + 1;
      return { error: `row ${n} of this sprite is ${px.length} pixel${px.length === 1 ? '' : 's'} wide, but row 1 is ${w}`, offset: start, length: row.length, hint: 'every row needs the same number of pixels: pad it with dots (.)' };
    }
    w = px.length;
    rows.push(px);
  }
  if (w > MAX_SPRITE || rows.length > MAX_SPRITE) return { error: `a sprite can be at most ${MAX_SPRITE} pixels on a side, and this one is ${w}×${rows.length}`, offset: 0, length: text.length };
  return { rows, w, h: rows.length };
}

/**
 * The text of a sprite literal with these rows (palette indices, -1: none),
 * laid out like `old`: on lines of their own with the same indentation, or
 * on one line if it was.
 */
export function spriteText(rows, old = '\n') {
  return layoutRows(rows.map((r) => r.map((v) => (v < 0 ? '.' : DIGITS[v])).join('')), old);
}

/** Lines of a grid literal (a sprite's or a map's), laid out like `old`. */
export function layoutRows(lines, old = '\n') {
  if (!old.includes('\n')) return lines.join('\n');
  const parts = old.split('\n');
  const rowIndent = parts.slice(1).find((l) => l.trim())?.match(/^\s*/)[0] ?? '  ';
  const closing = parts.at(-1).trim() ? '' : parts.at(-1);
  return `\n${lines.map((l) => rowIndent + l).join('\n')}\n${closing}`;
}
