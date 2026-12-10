// Integer ranges, so codegen can leave out bounds checks it can prove pass.
//
// A range is { lo, hi } with lo <= value <= hi, both within i32, and
// optionally `len: { sym, off }`, meaning value <= len(sym) + off for the
// slice or string in the local `sym`. Ranges come from what codegen knows
// about locals (`facts`, a Map from local symbol to range):
//
//   for i in a..b        a.lo <= i <= b.hi - 1, and i < len(xs) for b = len(xs)
//   let n = e            the range of e (a let never changes)
//   if i >= 0 && i < N   inside the branch, and after it if the branch can't
//                        fall through (if i < 0 { return; })
//   a && b               b is evaluated only where a holds
//
// Arithmetic follows wasm's: any step that could wrap around gives up and
// returns TOP, the range of every i32.

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

export const TOP = Object.freeze({ lo: INT_MIN, hi: INT_MAX });

const make = (lo, hi, len = null) => {
  if (!(lo >= INT_MIN && hi <= INT_MAX && lo <= hi)) return TOP; // also catches NaN
  return len ? { lo, hi, len } : { lo, hi };
};
const isTop = (r) => r.lo === INT_MIN && r.hi === INT_MAX && !r.len;
const constOf = (r) => (r.lo === r.hi ? r.lo : undefined);
const shiftLen = (r, d) => (r.len ? { sym: r.len.sym, off: r.len.off + d } : null);

/** Both ranges at once: the tighter bounds of each. */
export function intersect(a, b) {
  if (!a) return b;
  if (!b) return a;
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  let len = a.len ?? b.len ?? null;
  if (a.len && b.len && a.len.sym === b.len.sym) len = { sym: a.len.sym, off: Math.min(a.len.off, b.len.off) };
  if (lo > hi) return { lo: a.lo, hi: a.hi, len }; // can't both hold: that code never runs, so anything goes
  return len ? { lo, hi, len } : { lo, hi };
}

/** Either range: what a value that comes from one or the other can be. */
function union(a, b) {
  const len = a.len && b.len && a.len.sym === b.len.sym ? { sym: a.len.sym, off: Math.max(a.len.off, b.len.off) } : null;
  return make(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi), len);
}

/**
 * The range of the int expression `e`, given `facts` about locals. `local(e)`
 * maps an identifier to the symbol facts are kept under (inlined code reads
 * its parameters from the caller's locals).
 */
export function rangeOf(e, facts) {
  if (e.type !== 'int') {
    if (e.type === 'bool') return { lo: 0, hi: 1 };
    return TOP;
  }
  if (typeof e.constValue === 'number') return make(e.constValue, e.constValue);
  switch (e.kind) {
    case 'Ident':
      return (e.sym?.kind === 'local' && facts.get(e.sym)) || TOP;
    case 'Unary': {
      const a = rangeOf(e.operand, facts);
      if (e.op === '-') return make(-a.hi, -a.lo);
      if (e.op === '~') return make(~a.hi, ~a.lo);
      return TOP;
    }
    case 'Binary':
      if (e.opMethod) return TOP;
      return binary(e.op, rangeOf(e.left, facts), rangeOf(e.right, facts));
    case 'Ternary':
      return union(rangeOf(e.then, facts), rangeOf(e.else, facts));
    case 'Cast':
      // a plain enum's tag is one of its variants' indices
      if (e.expr.type?.kind === 'enum' && e.expr.type.leafTypes.length === 1) return make(0, e.expr.type.variants.length - 1);
      if (e.expr.type === 'bool') return make(0, 1);
      return TOP;
    case 'Call':
      return call(e, facts);
  }
  return TOP;
}

function binary(op, a, b) {
  const k = constOf(b);
  switch (op) {
    case '+':
      return make(a.lo + b.lo, a.hi + b.hi, k !== undefined ? shiftLen(a, k) : constOf(a) !== undefined ? shiftLen(b, constOf(a)) : null);
    case '-':
      return make(a.lo - b.hi, a.hi - b.lo, k !== undefined ? shiftLen(a, -k) : null);
    case '*': {
      const ps = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
      return make(Math.min(...ps), Math.max(...ps));
    }
    case '/':
      // i32.div_s truncates toward zero, which is monotonic for a positive divisor
      if (k !== undefined && k > 0) return make(Math.trunc(a.lo / k), Math.trunc(a.hi / k));
      return TOP;
    case '%': {
      // i32.rem_s takes the sign of the dividend
      if (k === undefined || k === 0) return TOP;
      const m = Math.abs(k) - 1;
      if (a.lo >= 0) return make(0, Math.min(m, a.hi));
      if (a.hi <= 0) return make(Math.max(-m, a.lo), 0);
      return make(-m, m);
    }
    case '&':
      if (a.lo >= 0 && b.lo >= 0) return make(0, Math.min(a.hi, b.hi));
      if (a.lo >= 0) return make(0, a.hi);
      if (b.lo >= 0) return make(0, b.hi);
      return TOP;
    case '|':
    case '^': {
      if (a.lo < 0 || b.lo < 0) return TOP;
      let top = 1;
      while (top <= Math.max(a.hi, b.hi)) top *= 2;
      return make(0, top - 1);
    }
    case '<<':
      if (k === undefined) return TOP;
      return make(a.lo * 2 ** (k & 31), a.hi * 2 ** (k & 31));
    case '>>':
      if (k !== undefined) return make(a.lo >> (k & 31), a.hi >> (k & 31));
      return a.lo >= 0 ? make(0, a.hi) : TOP;
    case '>>>':
      if (k !== undefined && (k & 31) > 0) return a.lo >= 0 ? make(a.lo >>> k, a.hi >>> k) : make(0, 0xffffffff >>> (k & 31));
      if (k !== undefined) return a.lo >= 0 ? a : TOP;
      return a.lo >= 0 ? make(0, a.hi) : TOP;
  }
  return TOP;
}

// How deep rangeOf follows calls to small functions (which may call others).
const MAX_DEPTH = 4;
let depth = 0;

function call(e, facts) {
  const args = e.args.map((a) => rangeOf(a, facts));
  const body = e.sym?.decl?.body?.body;
  if (e.sym?.paramSyms && body?.length === 1 && body[0].kind === 'Return' && body[0].value && e.type === 'int' && depth < MAX_DEPTH) {
    // A function that is one return expression gives that expression's
    // range, with its parameters in the arguments' ranges: cell(col, row)
    // is row * COLS + col, whether or not the call is inlined.
    const inner = new Map();
    e.sym.paramSyms.forEach((p, i) => {
      if (p.type === 'int' && args[i] !== TOP) inner.set(p, { lo: args[i].lo, hi: args[i].hi });
    });
    depth++;
    try {
      return rangeOf(body[0].value, inner);
    } finally {
      depth--;
    }
  }
  if (e.builtin === 'len') {
    const x = e.args[0];
    // the length of a slice or string in a local: symbolic, so i < len(xs) can say which xs
    if (x.kind === 'Ident' && x.sym?.kind === 'local') return { lo: 0, hi: INT_MAX, len: { sym: x.sym, off: 0 } };
    return make(0, INT_MAX);
  }
  if (e.builtin !== 'intrinsic' || e.type !== 'int') return TOP;
  const [a, b, c] = args;
  switch (e.callee) {
    case 'min':
      return make(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi), minLen(a, b));
    case 'max':
      return make(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi), a.len && b.len && a.len.sym === b.len.sym ? { sym: a.len.sym, off: Math.max(a.len.off, b.len.off) } : null);
    case 'clamp': {
      const m = make(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi));
      return make(Math.min(m.lo, c.lo), Math.min(m.hi, c.hi), c.len ?? null);
    }
    case 'abs':
      if (a.lo >= 0) return a;
      if (a.hi <= 0) return make(-a.hi, -a.lo);
      return make(0, Math.max(-a.lo, a.hi));
  }
  return TOP;
}

/** min(a, b) is at most either one, so it keeps whichever symbolic bound there is. */
function minLen(a, b) {
  if (a.len && b.len && a.len.sym === b.len.sym) return { sym: a.len.sym, off: Math.min(a.len.off, b.len.off) };
  return a.len ?? b.len ?? null;
}

/**
 * What `cond` being `truth` says about int locals: a list of [sym, range].
 * `stable(sym)` says whether a local keeps its value where the facts will be
 * used; a fact about a local that doesn't, or that bounds a value by the
 * length of one that doesn't, is left out.
 */
export function narrow(cond, truth, facts, stable, out = []) {
  if (cond.kind === 'Unary' && cond.op === '!') return narrow(cond.operand, !truth, facts, stable, out);
  if (cond.kind === 'Binary' && !cond.opMethod) {
    if ((cond.op === '&&' && truth) || (cond.op === '||' && !truth)) {
      narrow(cond.left, truth, facts, stable, out);
      narrow(cond.right, truth, facts, stable, out);
      return out;
    }
    const FLIP = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' };
    const NOT = { '<': '>=', '<=': '>', '>': '<=', '>=': '<', '==': '!=', '!=': '==' };
    if (!(cond.op in FLIP) || cond.left.type !== 'int' || cond.right.type !== 'int') return out;
    const op = truth ? cond.op : NOT[cond.op];
    const side = (x, other, o) => {
      if (x.kind !== 'Ident' || x.sym?.kind !== 'local' || !stable(x.sym)) return;
      const r = rangeOf(other, facts);
      const len = r.len && stable(r.len.sym) ? r.len : null;
      let fact = null;
      if (o === '<') fact = { lo: INT_MIN, hi: r.hi - 1, len: len && { sym: len.sym, off: len.off - 1 } };
      else if (o === '<=') fact = { lo: INT_MIN, hi: r.hi, len };
      else if (o === '>') fact = { lo: r.lo + 1, hi: INT_MAX };
      else if (o === '>=') fact = { lo: r.lo, hi: INT_MAX };
      else if (o === '==') fact = { lo: r.lo, hi: r.hi, len };
      if (!fact || fact.lo > fact.hi) return;
      if (!fact.len) delete fact.len;
      out.push([x.sym, fact]);
    };
    side(cond.left, cond.right, op);
    side(cond.right, cond.left, FLIP[op]);
  }
  return out;
}

/** Is `value` (a range) a valid index for something with `size` elements, or for the slice or string in `sym`? */
export const inBounds = (r, size) => r.lo >= 0 && r.hi < size;
export const inLen = (r, sym) => r.lo >= 0 && !!r.len && r.len.sym === sym && r.len.off <= -1;
export { isTop };
