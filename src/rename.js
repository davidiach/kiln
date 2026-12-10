// Renaming a name everywhere it's used, from the compiler's hover records:
// every tip that leads to the same declaration is the same thing. The result
// is compiled again, and every name in it must still lead where it did, so a
// rename can't quietly make a use refer to something else.

import { compile } from './compiler.js';
import { KEYWORDS } from './lexer.js';

const RESERVED = new Set(['self', '_', 'int', 'float', 'bool', 'str', 'f32x4', 'i32x4', 'boolx4', 'f64x2', 'boolx2']);
const ENTRY = new Set(['main', 'frame', 'audio']); // the playground calls these by name

const lineOf = (src, pos) => src.slice(0, pos).split('\n').length;
const IDENT = /^[A-Za-z_]\w*$/;
const TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?)|(\d[\w.]*)|([A-Za-z_]\w*)/g;

/**
 * The name at `offset` in `source` (or just before it), renamed to `to`
 * everywhere. Returns { source, count, spans } with the renamed spans in
 * the new source, or { error } saying why not.
 */
export function rename(source, offset, to) {
  const before = compile(source, { hovers: true });
  if (!before.ok) return { error: 'the program has errors: fix them first, so every use of the name can be found' };
  const at = (p) => before.hovers.find((h) => h.start <= p && p < h.end);
  const h = at(offset) ?? at(offset - 1);
  if (!h) return { error: 'put the caret on a name to rename it' };
  const from = source.slice(h.start, h.end);
  if (!IDENT.test(from)) return { error: `'${from}' can't be renamed` };
  if (!h.def) {
    const where = h.text.endsWith('(built in)') ? 'is built in' : h.text.endsWith('(prelude)') ? 'comes from the prelude' : null;
    return { error: where ? `'${from}' ${where}, so it can't be renamed` : `'${from}' can't be renamed` };
  }
  if (from === 'self') return { error: "'self' can't be renamed" };
  to = to.trim();
  if (!IDENT.test(to)) return { error: `'${to}' isn't a name: use letters, digits and _, not starting with a digit` };
  if (KEYWORDS.has(to) || RESERVED.has(to)) return { error: `'${to}' is part of the language, so it can't be a name` };
  if (to === from) return { source, count: 0, spans: [] };
  const isFn = h.text.startsWith('fn ') && !h.text.includes('.');
  if (isFn && ENTRY.has(from)) return { error: `the playground calls '${from}' by name, so it keeps it` };
  if (isFn && ENTRY.has(to)) return { error: `'${to}' is a name the playground calls, so pick another` };
  const lineStart = source.lastIndexOf('\n', h.def.start - 1) + 1;
  if (/\bexport\s+fn\s+$/.test(source.slice(lineStart, h.def.start))) return { error: `'${from}' is exported, so the page that runs it knows it by that name` };

  // the same name where the compiler didn't look (a generic nothing uses): it might be this one
  const covered = new Uint8Array(source.length);
  for (const x of before.hovers) covered.fill(1, x.start, x.end);
  for (const m of source.matchAll(TOKEN)) {
    if (m[4] === from && !covered[m.index]) {
      return { error: `'${from}' is also on line ${lineOf(source, m.index)}, where the compiler didn't check it (in a generic nothing uses?), so renaming might miss it` };
    }
  }

  const spots = before.hovers.filter((x) => x.def?.start === h.def.start);
  let out = '';
  let last = 0;
  for (const x of spots) {
    out += source.slice(last, x.start) + to;
    last = x.end;
  }
  out += source.slice(last);
  const shift = to.length - from.length;
  const moved = (p) => p + shift * spots.filter((x) => x.start < p).length;

  const after = compile(out, { hovers: true });
  if (!after.ok) {
    const e = after.errors[0];
    return { error: `renaming '${from}' to '${to}' would break the program: ${e.message} (line ${e.span?.line ?? lineOf(out, e.start ?? 0)})` };
  }
  const byStart = new Map(after.hovers.map((x) => [x.start, x]));
  for (const x of before.hovers) {
    const y = byStart.get(moved(x.start));
    const same = y && (x.def ? y.def && y.def.start === moved(x.def.start) : !y.def);
    if (!same) {
      const name = source.slice(x.start, x.end);
      return { error: `renaming '${from}' to '${to}' would change what '${name}' on line ${x.line} refers to` };
    }
  }
  if (after.hovers.length !== before.hovers.length) return { error: `renaming '${from}' to '${to}' would change what some names refer to` };
  return { source: out, count: spots.length, spans: spots.map((x) => ({ start: moved(x.start), end: moved(x.start) + to.length })) };
}
