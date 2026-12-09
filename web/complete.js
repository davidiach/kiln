// Completing names in the editor, from what the last compile knew about the
// program (compile(source, { hovers: true }).names and .hovers). The source
// has usually changed since, so positions are mapped through the edit:
// everything before and after the changed region keeps its place.

const KEYWORDS = ['let', 'var', 'fn', 'if', 'else', 'while', 'for', 'in', 'return', 'match', 'break', 'continue', 'struct', 'enum', 'impl', 'const', 'true', 'false', 'as', 'export', 'self'];
// after these comes a new name, which there's nothing to complete
const DECLARES = new Set(['fn', 'let', 'var', 'const', 'struct', 'enum', 'for']);
const WORD = /[A-Za-z0-9_]/;
const ORDER = { local: 0, member: 1, user: 2, prelude: 3, builtin: 4, keyword: 5 };

/** A function from offsets in `now` to offsets in `then`, for one edited region. */
function mapper(then, now) {
  let a = 0;
  const n = Math.min(then.length, now.length);
  while (a < n && then[a] === now[a]) a++;
  let b = 0;
  while (b < n - a && then[then.length - 1 - b] === now[now.length - 1 - b]) b++;
  return (p) => (p <= a ? p : p >= now.length - b ? p - now.length + then.length : a);
}

/** Is `pos` inside a comment or a string, judging by its line? */
function inCommentOrString(src, pos) {
  const start = src.lastIndexOf('\n', pos - 1) + 1;
  let inStr = false;
  for (let i = start; i < pos; i++) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '/' && src[i + 1] === '/') return true;
  }
  return inStr;
}

/** The element type of an array or slice type: [Cell; 8] and [Cell] give Cell. */
function elementOf(type) {
  if (!type || type[0] !== '[' || type.at(-1) !== ']') return null;
  return type.slice(1, -1).replace(/; \d+$/, '');
}

/** Looking things up in the last compile from the current source. */
function context(source, info) {
  const old = mapper(info.source, source);
  const { names, hovers } = info;

  /** The tip in the last compile over what's now at [start, end) (if the text there is the same). */
  const tipAt = (start, end) => {
    const q = old(start);
    const h = hovers.find((x) => x.start <= q && q < x.end);
    return h && info.source.slice(h.start, h.end) === source.slice(start, end) ? h : null;
  };

  const member = (type, name) => (names.members[type] ?? []).find((m) => m.name === name && m.kind !== 'variant');

  /** The type of the expression that ends at `end`: a name, a call, an element, a field, or a chain of them. */
  const typeOf = (end, depth = 0) => {
    if (depth > 20) return null;
    const last = source[end - 1];
    if (last === ')' || last === ']') {
      const i = matching(source, end - 1);
      if (i <= 0) return null;
      if (last === ']') return elementOf(typeOf(i, depth + 1));
      end = i; // a call: the type is what the function or method gives back
    }
    let start = end;
    while (start > 0 && WORD.test(source[start - 1])) start--;
    const name = source.slice(start, end);
    if (!name || /^\d/.test(name)) return null;
    const tip = tipAt(start, end);
    if (tip?.type) return tip.type;
    if (source[start - 1] === '.') return member(typeOf(start - 1, depth + 1), name)?.type ?? null;
    const q = old(start);
    const local = names.locals.filter((l) => l.name === name && l.from <= q && q <= l.to).at(-1);
    if (local) return local.type ?? null;
    const t = names.top.find((x) => x.name === name);
    // a type's name stands for itself, so Vec2.zero(). finds zero's result
    return t?.kind === 'struct' || t?.kind === 'enum' ? name : t?.type ?? null;
  };
  return { old, tipAt, typeOf, member, names };
}

/** The ( or [ that the ) or ] at `close` closes, or -1. */
function matching(src, close) {
  const shut = src[close];
  const open = shut === ')' ? '(' : '[';
  let d = 0;
  for (let i = close; i >= 0; i--) {
    if (src[i] === shut) d++;
    else if (src[i] === open && --d === 0) return i;
  }
  return -1;
}

/**
 * What can go at `caret` in `source`: { from, to, items: [{ label, detail, kind }] },
 * where [from, to) is the part of a name already typed, or null.
 * `info` is { source, names, hovers } from the last compile that checked the program.
 */
export function completions(source, caret, info, { manual = false } = {}) {
  if (!info?.names) return null;
  let from = caret;
  while (from > 0 && WORD.test(source[from - 1])) from--;
  const word = source.slice(from, caret);
  if (/^\d/.test(word) || inCommentOrString(source, from)) return null;
  const { old, tipAt, typeOf, names } = context(source, info);

  let items;
  if (source[from - 1] === '.') {
    // after a dot: the fields and methods of what's before it, or a type's variants and static methods
    const dot = from - 1;
    let r = dot;
    while (r > 0 && WORD.test(source[r - 1])) r--;
    const recv = source.slice(r, dot);
    const topSym = names.top.find((t) => t.name === recv);
    let list;
    if (recv && source[r - 1] !== '.' && topSym && (topSym.kind === 'struct' || topSym.kind === 'enum')) {
      list = (names.members[recv] ?? []).filter((m) => m.kind === 'variant' || (m.kind === 'method' && !m.self));
    } else {
      if (/^\d/.test(recv)) return null;
      list = (names.members[typeOf(dot)] ?? []).filter((m) => m.kind !== 'variant' && (m.kind !== 'method' || m.self));
    }
    items = list.map((m) => ({ label: m.name, detail: m.text, kind: 'member' }));
  } else {
    if (!word && !manual) return null;
    let before = from;
    while (before > 0 && /\s/.test(source[before - 1])) before--;
    let w = before;
    while (w > 0 && WORD.test(source[w - 1])) w--;
    const prev = before < from ? source.slice(w, before) : '';
    if (DECLARES.has(prev)) return null;
    const q = old(from);
    if (prev === 'break' || prev === 'continue') {
      // the labels of the loops above in this function, nearest first
      const start = Math.max(0, source.lastIndexOf('fn ', from));
      const labels = [...source.slice(start, from).matchAll(/\b([A-Za-z_]\w*)\s*:\s*(for|while)\b/g)].map((m) => [m[1], m[2]]).reverse();
      items = [];
      for (const [label, kind] of labels) {
        if (!items.some((it) => it.label === label)) items.push({ label, detail: `label: a ${kind} loop`, kind: 'local' });
      }
      return finish(items);
    }
    const seen = new Set();
    items = [];
    // the nearest declaration of a name hides the others
    for (const l of [...names.locals].filter((x) => x.from <= q && q <= x.to).sort((x, y) => y.from - x.from)) {
      if (seen.has(l.name)) continue;
      seen.add(l.name);
      items.push({ label: l.name, detail: l.text, kind: 'local' });
    }
    for (const t of names.top) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      items.push({ label: t.name, detail: t.text, kind: t.origin === 'user' ? 'user' : t.origin === 'prelude' ? 'prelude' : 'builtin' });
    }
    for (const k of KEYWORDS) if (!seen.has(k)) items.push({ label: k, detail: 'keyword', kind: 'keyword' });
  }

  return finish(items);

  /** The items that fit what's typed, best first. */
  function finish(items) {
    // names that start with what's typed, then ones with a part that does (push_|front for 'fr')
    const lower = word.toLowerCase();
    const rank = (label) => {
      if (label.startsWith(word)) return 0;
      const l = label.toLowerCase();
      if (l.startsWith(lower)) return 1;
      if (lower && l.split('_').slice(1).some((part) => part.startsWith(lower))) return 2;
      return -1;
    };
    // a word that's already a name is done: Enter after it is a new line, not a longer name
    if (word && items.some((it) => it.label === word)) return null;
    items = items
      .map((it, i) => ({ it, r: rank(it.label), i }))
      .filter((x) => x.r >= 0 && x.it.label !== word)
      .sort((x, y) => x.r - y.r || ORDER[x.it.kind] - ORDER[y.it.kind] || (x.it.kind === 'local' || x.it.kind === 'member' ? x.i - y.i : x.it.label.localeCompare(y.it.label)))
      .map((x) => x.it);
    return items.length ? { from, to: caret, items } : null;
  }
}

/** Split a parameter list at its top-level commas: [[start, end], ...] offsets into `text`. */
function splitParams(text, open, close) {
  const out = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = text[i];
    if ('([<{'.includes(c)) depth++;
    else if (')]>}'.includes(c) && text[i - 1] !== '-') depth--;
    else if (c === ',' && depth === 0) {
      out.push([start, i]);
      start = i + 1;
    }
  }
  if (close > open + 1) out.push([start, close]);
  return out.map(([a, b]) => {
    while (text[a] === ' ') a++;
    while (text[b - 1] === ' ') b--;
    return [a, b];
  });
}

/** The (...) after the name in a signature: fn f(a: int) -> int, Shape.Circle(r: float), Vec2(x: float, y: float). */
function paramList(label) {
  const open = label.indexOf('(');
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < label.length; i++) {
    if (label[i] === '(') depth++;
    else if (label[i] === ')' && --depth === 0) return splitParams(label, open, i);
  }
  return null;
}

/**
 * The signature of the call the caret is in, for a tip while typing its arguments:
 * { label, params: [[start, end], ...], active } where `active` is the parameter being typed
 * (an index into params; past the end when there are too many arguments) and `at` is where the callee's
 * name starts, or null.
 */
export function signatureAt(source, caret, info) {
  if (!info?.names || inCommentOrString(source, caret)) return null;
  // the ( of the call: the nearest one not closed yet, within this statement
  let open = -1;
  let commas = 0;
  let depth = 0;
  for (let i = caret - 1; i >= 0 && caret - i < 2000; i--) {
    const c = source[i];
    if (c === '"') {
      const j = source.lastIndexOf('"', i - 1);
      if (j < 0) return null;
      i = j;
    } else if (c === ')' || c === ']') depth++;
    else if (c === '(' || c === '[') {
      if (depth === 0) {
        if (c === '[') return null;
        open = i;
        break;
      }
      depth--;
    } else if (depth === 0 && (c === ';' || c === '{' || c === '}')) return null;
    else if (depth === 0 && c === ',') commas++;
  }
  if (open < 0) return null;
  let start = open;
  while (start > 0 && WORD.test(source[start - 1])) start--;
  const name = source.slice(start, open);
  if (!name || /^\d/.test(name) || DECLARES.has(name) || ['if', 'while', 'match', 'return'].includes(name)) return null;
  // declaring a function (fn f( or fn T.f(), not calling one
  let head = start;
  while (head > 0 && /[\w.]/.test(source[head - 1])) head--;
  if (/\bfn\s+$/.test(source.slice(Math.max(0, head - 8), head))) return null;
  const { tipAt, typeOf, member, names } = context(source, info);
  const recvEnd = source[start - 1] === '.' ? start - 1 : -1;

  let text = tipAt(start, open)?.text?.split('\n')[0].replace(/\s{4}\(in .*\)$/, '');
  if (!text) {
    if (recvEnd >= 0) {
      let r = recvEnd;
      while (r > 0 && WORD.test(source[r - 1])) r--;
      const recv = source.slice(r, recvEnd);
      const t = names.top.find((x) => x.name === recv);
      const type = source[r - 1] !== '.' && (t?.kind === 'struct' || t?.kind === 'enum') ? recv : typeOf(recvEnd);
      text = (names.members[type] ?? []).find((m) => m.name === name && m.kind !== 'field' && m.kind !== 'lane')?.text ?? member(type, name)?.text;
    } else {
      text = names.top.find((x) => x.name === name)?.text;
    }
  }
  if (!text) return null;
  // a struct's constructor takes its fields
  const struct = /^struct ([\w<>, ]+) \{ (.*) \}$/.exec(text);
  let label = struct ? `${struct[1]}(${struct[2]})` : text.replace(/\s{4}\((built in|prelude)\)$/, '').replace(/^fn /, '');
  if (/^enum /.test(label)) return null;
  let params = paramList(label);
  if (!params) return null;
  // a method called on a value doesn't pass self
  let active = commas;
  const first = params[0] && label.slice(...params[0]);
  if (recvEnd >= 0 && (first === 'self' || first === 'var self')) active++;
  if (label.startsWith('print(')) {
    label = 'print(values...)';
    params = [[6, 15]];
    active = 0;
  }
  return { label, params, active, at: start };
}
