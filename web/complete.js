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
  const old = mapper(info.source, source);
  const { names, hovers } = info;

  /** The tip in the last compile over what's now at `p` (if the text there is the same). */
  const tipAt = (start, end) => {
    const q = old(start);
    const h = hovers.find((x) => x.start <= q && q < x.end);
    return h && info.source.slice(h.start, h.end) === source.slice(start, end) ? h : null;
  };

  let items;
  if (source[from - 1] === '.') {
    // after a dot: the fields and methods of what's before it, or a type's variants and static methods
    const member = (type, name) => (names.members[type] ?? []).find((m) => m.name === name && m.kind !== 'variant');
    /** The type of the expression that ends at `end`: a name, a call, an element, a field, or a chain of them. */
    const typeOf = (end, depth = 0) => {
      if (depth > 20) return null;
      const last = source[end - 1];
      if (last === ')' || last === ']') {
        const open = last === ')' ? '(' : '[';
        let d = 0;
        let i = end - 1;
        for (; i >= 0; i--) {
          if (source[i] === last) d++;
          else if (source[i] === open && --d === 0) break;
        }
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
    if (DECLARES.has(source.slice(w, before)) && before < from) return null;
    const q = old(from);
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
