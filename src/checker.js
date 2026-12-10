// Type checker and semantic analysis.
//
// Resolves names, infers and checks types, folds constants, lays the groundwork
// for dead-code elimination (each function records what it calls and touches),
// and reports friendly errors. The output is the same AST, annotated:
//   expr.type        'int' | 'float' | 'bool' | 'str' | 'void' | 'error'
//   expr.constValue  compile-time value, when known
//   expr.sym         resolved symbol for identifiers, calls and indexing

import { CompileError, suggest } from './errors.js';
import { PALETTE, parseSprite } from './sprites.js';
import { DEFAULT_BPM, parseTune, stepSeconds, tuneNotes } from './tunes.js';
import { CELLS, parseMap } from './maps.js';
import { formatValue } from './fmt.js';
import { INTRINSICS, IMPORTS, SPECIAL, FOLDABLE, nearest, isBuiltinName, signatureText } from './builtins.js';
import {
  isStruct, isTuple, isEnum, isSlice, sliceOf, holdsSlice, isAggregate, isPlainEnum, holdsEnum, leafTypes, leafCount, numericKind, layoutStruct, layoutEnum, sizeOf,
  isVector, isMask, laneType, laneCount, laneNames, maskOf, vectorOf, VECTORS, isFnType, fnTypeName,
} from './types.js';

const SCALARS = ['int', 'float', 'bool', 'str'];
const ARITH = new Set(['+', '-', '*', '/', '%']);
const COMPARE = new Set(['<', '<=', '>', '>=']);
const EQUALITY = new Set(['==', '!=']);
const BITWISE = new Set(['&', '|', '^']);
const SHIFT = new Set(['<<', '>>', '>>>']);
const MAX_MEMORY = 64 * 1024 * 1024;
const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

// How many differently typed copies one generic struct, enum or function may have.
const MAX_INSTANCES = 64;

/** A type annotation written out as in the source: Box<int>, [T], fn(T) -> bool. */
export function typeText(n) {
  switch (n.kind) {
    case 'TypeName':
      return n.args ? `${n.name}<${n.args.map(typeText).join(', ')}>` : n.name;
    case 'SliceType':
      return `[${typeText(n.elem)}]`;
    case 'ArrayType':
      return `[${typeText(n.elem)}; ...]`;
    case 'FnType':
      return `fn(${n.params.map(typeText).join(', ')})${n.ret ? ` -> ${typeText(n.ret)}` : ''}`;
    case 'TupleType':
      return `(${n.elems.map(typeText).join(', ')})`;
  }
  return '?';
}

/** The type node G<T, U> for a generic's own parameters, to match an expected type against. */
const selfTypeNode = (G) => ({ kind: 'TypeName', name: G.name, args: G.typeParams.map((p) => ({ kind: 'TypeName', name: p })) });

/** 'in Box<int>.get': which instance an error was found in. */
/** Some(T), Circle(r: float), None: a variant as written. */
const variantText = (v) => (v.fields.length ? `${v.name}(${v.fields.map((f) => (f.unnamed ? typeText(f.type) : `${f.name}: ${typeText(f.type)}`)).join(', ')})` : v.name);
const noteFor = (sym) => (sym.typeEnv ? `in ${sym.name.length > 60 ? `${sym.name.slice(0, 57)}...` : sym.name}` : null);

const listWords = (xs) => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** The constant value of a function: one object per function, so === compares them. */
export const fnRefValue = (sym) => (sym.refValue ??= { fnRef: sym });

/** Short text for what a call calls, for messages: f, ops[...], b.on. */
function calleeText(e) {
  switch (e.kind) {
    case 'Ident':
      return e.name;
    case 'Field':
      return `${calleeText(e.target)}.${e.name}`;
    case 'Index':
      return `${calleeText(e.target)}[...]`;
    case 'Call':
      return `${e.callee}(...)`;
    case 'CallValue':
    case 'MethodCall':
      return `${calleeText(e.fnExpr ?? e.receiver)}${e.kind === 'MethodCall' ? `.${e.name}` : ''}(...)`;
  }
  return 'function value';
}

/** options.hovers: record what each name in the user's code is, for hoverInfo(). */
export function check(units, options = {}) {
  const c = new Checker();
  if (options.hovers) {
    c.hoverLog = [];
    c.localLog = [];
  }
  c.run(units);
  return c;
}

/** Saturating float -> int conversion (matches i32.trunc_sat_f64_s). */
export function satTrunc(v) {
  if (Number.isNaN(v)) return 0;
  if (v >= 2147483647) return 2147483647;
  if (v <= -2147483648) return -2147483648;
  return Math.trunc(v) | 0;
}

class Checker {
  constructor() {
    this.hoverLog = null; // [{ span, text: () => string, inst, def, type }] when hovers are asked for
    this.localLog = null; // [{ sym, from, to }]: where each local in the user's code can be used
    this.scopeEnd = []; // where each scope in this.scopes ends in the source, for localLog
    this.errors = [];
    this.top = new Map();
    this.funcs = [];
    this.siteLocals = new Map(); // a function written as a value -> the locals where it's written
    this.globals = [];
    this.arrays = [];
    this.consts = [];
    this.spritePixels = []; // the colors of every sprite(...) in the program, one int per pixel (-1: none)
    this.spriteAt = new Map(); // a sprite's size and colors -> where they start in spritePixels
    this.spriteLits = []; // the sprites written in the user's code: { start, end, w, h, palette }
    this.spriteList = []; // [w, h, at] of each sprite, in the order of spritePixels
    this.tuneNotes = []; // the notes of every tune(...), 5 ints each (see tunes.js)
    this.tuneAt = new Map(); // a tune's notes and tempo -> its index in tuneList
    this.tuneLits = []; // the tunes written in the user's code: { start, end, steps, voices, bpm }
    this.tuneList = []; // each tune's value: [steps, voices, at, count, step]
    this.mapCells = []; // the cells of every tilemap(...), one int per cell (-1: empty)
    this.mapTiles = []; // their tiles, a Sprite value ([w, h, at]) each
    this.mapLits = []; // the maps written in the user's code: { start, end, tiles: [{ w, h, colors }] }
    this.usesFormat = false; // whether a formatted string is built while the program runs
    this.mapList = []; // each map's value [w, h, tw, th, at, first_tile, tile_count], and a key for its cells as written
    this.mapAt = new Map(); // a map literal's place in the code -> its index in mapList
    this.structs = [];
    this.enums = [];
    this.impls = [];
    this.fn = null;
    this.scopes = [];
    this.loops = []; // the loops around: { label, span }
    this.origin = 'user';
    this.main = null;
    this.frame = null;
    this.audio = null;
    this.fnSigs = new Map(); // function type name -> { params, ret }
    this.fnRefs = new Set(); // functions used as values outside any function
    this.generics = []; // generic structs, enums and functions: templates for their instances
    this.tuples = new Map(); // '(int, float)' -> the tuple type: one per list of element types
    this.typeEnv = null; // type parameter -> type, inside an instance of a generic
    this.inside = null; // the symbol whose signature or fields are being resolved (see within)
    this.note = null; // which instance is being checked, for its errors
    // How far run() has got: 1 types resolve, 2 impls declared, 3 signatures known,
    // 4 operators checked. An instance made later catches up on the steps it missed.
    this.stage = 0;
  }

  err(msg, span, hint, fix) {
    // Each instance of a generic checks the same code again: say a mistake once,
    // and inside instances once per spot, even if the types in the message differ.
    const same = (x) => x.span?.start === span.start && (x.message === msg || (this.note && x.inInstance && x.span.end === span.end));
    if (span && this.errors.some(same)) return;
    // "unknown name 'spead'" with "did you mean 'speed'?": the fix swaps the name (found in the span by compile())
    const sug = /^did you mean '([^']+)'\?/.exec(hint ?? '');
    const bad = [...msg.matchAll(/'([^']+)'/g)].at(-1)?.[1];
    if (!fix && sug && bad && span) fix = { title: `Change to '${sug[1]}'`, edits: [{ start: span.start, end: span.end, old: bad, find: true, text: sug[1] }] };
    if (this.note) hint = hint ? `${hint} (${this.note})` : this.note;
    const e = new CompileError(msg, span, hint, this.origin === 'user' ? fix : undefined);
    e.inInstance = !!this.note;
    e.origin = this.origin;
    this.errors.push(e);
  }

  /**
   * Note what the name at `span` is. `text` runs once checking is done, so
   * types are final. Only the user's code is recorded; names the parser made
   * up (tuple#1) never are.
   */
  hover(span, text, def = null, type = null) {
    if (!this.hoverLog || !span || this.origin !== 'user') return;
    const at = this.inside ?? this.fn; // a generic's signature or fields (made on demand), or a function body
    const inst = at && (at.template || at.owner?.template) ? at.name : null;
    this.hoverLog.push({ span, text, inst, def, type });
  }

  /** The type of the value a name stands for, or null (a function, a type, an array). */
  valueOf(sym) {
    return sym && (sym.kind === 'local' || sym.kind === 'global' || sym.kind === 'const') ? sym.type : null;
  }

  /** Where a symbol is declared in the user's code, or null (built in, in the prelude, or made up). */
  defOf(sym) {
    if (!sym) return null;
    if (sym.kind === 'local') return sym.declSpan ?? null;
    if (sym.origin !== 'user' || !sym.decl) return null;
    if (sym.kind === 'const' || sym.kind === 'global' || sym.kind === 'array') return sym.decl.span;
    return sym.decl.nameSpan ?? null;
  }

  /** Where field i of a struct is declared: its name in the struct (or its generic). */
  fieldDef(S, i) {
    return S.tuple || S.origin !== 'user' ? null : S.decl.fields[i]?.span ?? null;
  }

  variantDef(E, name) {
    return E.origin !== 'user' ? null : E.decl.variants.find((v) => v.name === name)?.span ?? null;
  }

  /** A local's declaration: its tip, which is also where uses of it lead. */
  declHover(sym, span) {
    sym.declSpan = span;
    this.hover(span, () => this.symText(sym), span, sym.type);
    if (this.localLog && this.origin === 'user') this.localLog.push({ sym, from: span.end, to: this.scopeEnd.at(-1) ?? span.end });
  }

  /**
   * [{ start, end, line, col, text }] for the user's code, one per span. Where
   * a generic's copies see different types, each line names its copy.
   */
  hoverInfo() {
    const bySpan = new Map();
    for (const h of this.hoverLog ?? []) {
      let text;
      try {
        text = h.text();
      } catch {
        continue; // something that didn't check: nothing to say
      }
      if (!text || /(^|[\s(<[,:])error([\s)>\],;]|$)/.test(text)) continue; // something didn't check
      const key = `${h.span.start}:${h.span.end}`;
      if (!bySpan.has(key)) bySpan.set(key, { span: h.span, seen: new Map(), def: null, type: null });
      const g = bySpan.get(key);
      if (!g.seen.has(text)) g.seen.set(text, h.inst);
      g.def ??= h.def;
      if (h.type && h.type !== 'error') g.type ??= String(h.type);
    }
    return [...bySpan.values()]
      .map(({ span, seen, def, type }) => {
        const width = Math.max(...[...seen.keys()].map((t) => t.length));
        const lines = [...seen].map(([text, inst]) => (seen.size > 1 && inst ? `${text.padEnd(width)}    (in ${inst})` : text));
        const h = { start: span.start, end: span.end, line: span.line, col: span.col, text: lines.join('\n') };
        if (def) h.def = { start: def.start, end: def.end, line: def.line, col: def.col };
        if (type) h.type = type;
        return h;
      })
      .sort((a, b) => a.start - b.start);
  }

  /**
   * What can be named where, for completing names in the editor:
   *  locals: [{ name, text, type, from, to }], each usable from `from` to `to` in the user's code;
   *  top: [{ name, kind, text, type?, origin }], the program's, the prelude's and the built-in names;
   *  members: { type: [{ name, kind: 'field' | 'method' | 'variant' | 'lane', text, type?, self? }] },
   *    keyed like a tip's type (Vec2, Option<int>, f32x4); a generic's name keys its variants and
   *    static methods, for Option.None and Ring.over(...).
   */
  namesInfo() {
    const quiet = (f) => {
      try {
        const t = f();
        return /(^|[\s(<[,:])error([\s)>\],;]|$)/.test(t) ? null : t;
      } catch {
        return null;
      }
    };
    const locals = [];
    const seen = new Set();
    for (const { sym, from, to } of this.localLog ?? []) {
      const key = `${sym.name}@${from}`;
      if (seen.has(key) || to == null) continue;
      seen.add(key);
      locals.push({ name: sym.name, text: quiet(() => this.symText(sym)) ?? `${sym.isParam ? 'param' : sym.mutable ? 'var' : 'let'} ${sym.name}`, type: sym.type === 'error' ? undefined : String(sym.type), from, to });
    }
    const top = [];
    for (const [name, sym] of this.top) {
      if (name.includes('#') || name.startsWith('__')) continue;
      const text = quiet(() => (sym.generic || sym.kind === 'struct' || sym.kind === 'enum' ? this.typeDef(sym) : this.symText(sym)));
      const type = sym.kind === 'array' ? (sym.elem === 'error' ? null : `[${sym.elem}; ${sym.size}]`)
        : sym.kind === 'func' && !sym.generic ? (sym.ret === 'void' ? null : sym.ret) : this.valueOf(sym);
      top.push({ name, kind: sym.kind, text: text ?? name, ...(type && type !== 'error' ? { type: String(type) } : {}), origin: sym.origin });
    }
    for (const [name, overloads] of Object.entries(INTRINSICS)) {
      top.push({ name, kind: 'func', text: `fn ${signatureText(name, overloads[0][0], overloads[0][1])}    (built in)`, type: overloads[0][1], origin: 'builtin' });
    }
    for (const [name, sig] of Object.entries(IMPORTS)) {
      if (!name.startsWith('__') && !this.top.has(name)) top.push({ name, kind: 'func', text: `fn ${signatureText(name, sig.params, sig.ret)}    (built in)`, type: sig.ret, origin: 'builtin' });
    }
    top.push({ name: 'print', kind: 'func', text: 'fn print(...)    (built in)', origin: 'builtin' });
    top.push({ name: 'len', kind: 'func', text: 'fn len(array, slice or str) -> int    (built in)', type: 'int', origin: 'builtin' });
    top.push({ name: 'select', kind: 'func', text: 'fn select(cond, a, b)    (built in)', origin: 'builtin' });
    top.push({ name: 'sprite', kind: 'func', text: 'fn sprite(pixels: str, palette: [int]) -> Sprite    (built in)', type: 'Sprite', origin: 'builtin' });
    top.push({ name: 'tune', kind: 'func', text: 'fn tune(notes: str, bpm: float) -> Tune    (built in)', type: 'Tune', origin: 'builtin' });
    top.push({ name: 'tilemap', kind: 'func', text: 'fn tilemap(cells: str, tiles: [Sprite]) -> Tilemap    (built in)', type: 'Tilemap', origin: 'builtin' });

    const members = {};
    const add = (key, m) => (members[key] ??= []).some((x) => x.name === m.name) || members[key].push(m);
    for (const S of [...this.structs, ...this.enums]) {
      const key = String(S);
      if (S.kind === 'struct') {
        for (const f of S.fields) add(key, { name: f.name, kind: 'field', text: S.tuple ? `element ${f.name}: ${f.type}` : `field ${S.name}.${f.name}: ${f.type}`, type: String(f.type) });
      } else {
        for (const v of S.variants) add(key, { name: v.name, kind: 'variant', text: `${S.name}.${this.variantShape(v)}`, type: key });
      }
      for (const m of S.methods.values()) {
        if (m.methodName.startsWith('__')) continue; // the prelude's own helpers
        const text = quiet(() => this.fnText(m));
        if (text) add(key, { name: m.methodName, kind: 'method', text, type: m.ret === 'void' ? undefined : String(m.ret), self: !!m.selfMode });
      }
    }
    for (const G of this.generics) {
      if (G.kind === 'func') continue;
      const tps = `${G.name}<${G.typeParams.join(', ')}>`;
      if (G.kind === 'enum') for (const v of G.decl.variants) add(G.name, { name: v.name, kind: 'variant', text: `${tps}.${variantText(v)}` });
      for (const [name, { m }] of G.implMethods) add(G.name, { name, kind: 'method', text: this.templateFnText(`${tps}.${name}`, m), self: !!m.self });
    }
    for (const [v, lanes, lt] of [['f32x4', 'xyzw', 'float'], ['i32x4', 'xyzw', 'int'], ['boolx4', 'xyzw', 'bool'], ['f64x2', 'xy', 'float'], ['boolx2', 'xy', 'bool']]) {
      members[v] = [...lanes].map((l) => ({ name: l, kind: 'lane', text: `lane ${l}: ${lt}    (of ${v})`, type: lt }));
    }
    return { locals, top, members };
  }

  /** What a name refers to, as a line of Kiln. */
  symText(sym) {
    const text = this.symLine(sym);
    return sym.origin === 'prelude' && sym.kind !== 'func' ? `${text}    (prelude)` : text;
  }

  symLine(sym) {
    switch (sym.kind) {
      case 'local':
        if (sym.isSelf) return `self: ${sym.type}`;
        return `${sym.isParam ? 'param' : sym.mutable ? 'var' : 'let'} ${sym.name}: ${sym.type}`;
      case 'const': {
        const v = sym.value;
        const shown = typeof v === 'boolean' || (typeof v === 'number' && sym.type !== 'float') ? ` = ${v}`
          : typeof v === 'number' ? ` = ${Number.isInteger(v) ? v.toFixed(1) : v}` : '';
        return `const ${sym.name}: ${sym.type}${shown}`;
      }
      case 'global':
        return `var ${sym.name}: ${sym.type}`;
      case 'array':
        return `${sym.mutable ? 'var' : 'let'} ${sym.name}: [${sym.elem}; ${sym.size}]`;
      case 'func':
        return this.fnText(sym);
      case 'struct':
      case 'enum':
        return this.typeDef(sym);
    }
    return null;
  }

  fnText(f) {
    const text = this.fnLine(f);
    return f.origin === 'prelude' ? `${text}    (prelude)` : text;
  }

  fnLine(f) {
    if (f.decl?.anonymous) return `fn${signatureText('', f.params.map((p) => `${p.name}: ${p.type}`), f.ret)}`;
    if (f.isOperator) return `fn ${this.methodSignature({ ...f, name: `${f.owner.name}.${f.op}` })}`;
    if (f.methodName) return `fn ${this.methodSignature(f)}`;
    return `fn ${signatureText(f.name, f.params.map((p) => `${p.name}: ${p.type}`), f.ret)}`;
  }

  /** struct Vec2 { x: float, y: float },  enum Option<int> { None, Some(int) } */
  typeDef(S) {
    if (S.generic) {
      const d = S.decl;
      const tps = `${S.name}<${S.typeParams.join(', ')}>`;
      if (S.kind === 'func') return this.templateFnText(tps, d);
      if (S.kind === 'struct') return `struct ${tps} { ${d.fields.map((f) => `${f.name}: ${typeText(f.type)}`).join(', ')} }`;
      return `enum ${tps} { ${d.variants.map(variantText).join(', ')} }`;
    }
    if (S.kind === 'struct') return `struct ${S.name} { ${S.fields.map((f) => `${f.name}: ${f.type}`).join(', ')} }`;
    const vs = S.variants.map((v) => this.variantShape(v));
    return `enum ${S.name} { ${vs.length > 8 ? [...vs.slice(0, 7), '...'].join(', ') : vs.join(', ')} }`;
  }

  /** fn first<T>(xs: [T]) -> Option<T>, from a generic function's or method's syntax. */
  templateFnText(name, d) {
    const self = d.self ? [d.self === 'var' ? 'var self' : 'self'] : [];
    return `fn ${signatureText(name, [...self, ...d.params.map((p) => `${p.name}: ${typeText(p.type)}`)], d.ret ? typeText(d.ret) : 'void')}`;
  }

  variantShape(v) {
    return v.fields.length ? `${v.name}(${v.fields.map((f) => (f.unnamed ? `${f.type}` : `${f.name}: ${f.type}`)).join(', ')})` : v.name;
  }

  run(units) {
    for (const { ast, origin } of units) {
      this.origin = origin;
      for (const item of ast.items) this.declare(item, origin);
    }
    this.stage = 1;
    for (const G of this.generics) {
      this.origin = G.origin;
      this.checkTemplate(G);
      this.hover(G.decl.nameSpan, () => this.typeDef(G), this.defOf(G));
    }
    for (const s of this.structs) {
      this.origin = s.origin;
      this.resolveStruct(s);
      if (!s.template) this.hover(s.decl.nameSpan, () => this.typeDef(s), this.defOf(s));
    }
    for (const E of this.enums) {
      this.origin = E.origin;
      this.resolveEnum(E);
      if (!E.template) this.hover(E.decl.nameSpan, () => this.typeDef(E), this.defOf(E));
    }
    for (const { item, origin } of this.impls) {
      this.origin = origin;
      this.declareImpl(item, origin);
    }
    this.stage = 2;
    for (const G of this.generics) for (const inst of G.instances.values()) this.instanceMethods(inst);
    for (const f of this.funcs) this.resolveSignature(f);
    this.stage = 3;
    for (const S of [...this.structs, ...this.enums]) {
      this.origin = S.origin;
      this.checkOperators(S);
    }
    this.stage = 4;
    for (const sym of this.top.values()) {
      this.origin = sym.origin;
      if (sym.kind === 'const') this.resolveConst(sym);
      else if (sym.kind === 'global') this.resolveGlobal(sym);
      else if (sym.kind === 'array') this.resolveArray(sym);
    }
    // a function written as a value after the code it's in, which says what locals it can't see
    for (const fn of this.funcs) if (!fn.decl.anonymous) this.checkFn(fn);
    for (const fn of this.funcs) if (fn.decl.anonymous) this.checkFn(fn);
    this.origin = 'user';
    this.checkEntryPoints();
    // the prelude's __sprite_pixels holds what the sprite(...) calls found
    const atlas = this.top.get('__sprite_pixels');
    if (atlas?.kind === 'array' && atlas.elem === 'int' && this.spritePixels.length) {
      atlas.init = this.spritePixels;
      atlas.size = this.spritePixels.length;
    }
    // and __tune_notes the notes of the tune(...) calls
    const notes = this.top.get('__tune_notes');
    if (notes?.kind === 'array' && notes.elem === 'int' && this.tuneNotes.length) {
      notes.init = this.tuneNotes;
      notes.size = this.tuneNotes.length;
    }
    // and __map_cells (which the program can change) and __map_start (how
    // they began) the cells of the tilemap(...) calls, __map_tiles their tiles
    if (this.mapCells.length) {
      for (const name of ['__map_cells', '__map_start']) {
        const a = this.top.get(name);
        if (a?.kind === 'array' && a.elem === 'int') {
          a.init = this.mapCells;
          a.size = this.mapCells.length;
        }
      }
      const tiles = this.top.get('__map_tiles');
      if (tiles?.kind === 'array') {
        tiles.init = this.mapTiles;
        tiles.size = this.mapTiles.length;
      }
    }
  }

  // ------------------------------------------------------------ declarations

  declare(item, origin) {
    if (item.kind === 'Impl') {
      this.impls.push({ item, origin }); // handled once all structs are known
      return;
    }
    const name = item.name;
    const span = item.nameSpan ?? item.span;
    if (isVector(name)) {
      this.err(`'${name}' is a built-in type and can't be redefined`, span, 'pick a different name');
      return;
    }
    if (isBuiltinName(name)) {
      this.err(`'${name}' is a built-in function and can't be redefined`, span, 'pick a different name');
      return;
    }
    const existing = this.top.get(name);
    if (existing) {
      if (existing.origin === 'prelude' && origin === 'user') {
        this.err(`'${name}' is already defined by the standard prelude`, span, 'pick a different name');
      } else {
        this.err(`'${name}' is defined more than once`, span);
      }
      return;
    }
    let sym;
    if (item.typeParams) {
      sym = this.declareGeneric(item, origin);
      if (!sym) return;
    } else if (item.kind === 'Fn') {
      sym = {
        kind: 'func', name, decl: item, origin, exported: item.exported,
        calls: new Set(), imports: new Set(), globals: new Set(), arrays: new Set(),
        locals: [], params: [], ret: 'void', paramLeafCount: 0,
      };
      this.funcs.push(sym);
    } else if (item.kind === 'Struct') {
      sym = {
        kind: 'struct', name, decl: item, origin, fields: [], state: 'pending', methods: new Map(), operators: [],
        toString() {
          return this.name;
        },
      };
      this.structs.push(sym);
    } else if (item.kind === 'Enum') {
      sym = {
        kind: 'enum', name, decl: item, origin, variants: [], state: 'pending', methods: new Map(), operators: [],
        toString() {
          return this.name;
        },
      };
      this.enums.push(sym);
    } else if (item.kind === 'Const' || (item.kind === 'Global' && !item.mutable && !isArrayDecl(item))) {
      // Top-level `let` is a named constant.
      sym = { kind: 'const', name, decl: item, origin, state: 'pending', type: 'error', value: undefined, untyped: false };
      this.consts.push(sym);
    } else if (isArrayDecl(item)) {
      sym = { kind: 'array', name, decl: item, origin, mutable: item.mutable, elem: 'error', size: 0, init: null, state: 'pending' };
      this.arrays.push(sym);
    } else {
      sym = { kind: 'global', name, decl: item, origin, type: 'error', value: undefined };
      this.globals.push(sym);
    }
    this.top.set(name, sym);
  }

  /**
   * struct Box<T>, enum Option<T>, fn first<T>(...): a template. Each use
   * with different types makes an instance, a plain struct, enum or function
   * with the types filled in (Box<int>, first<float>), checked and compiled
   * like one written by hand.
   */
  declareGeneric(item, origin) {
    const name = item.name;
    for (const p of item.typeParams) {
      if (SCALARS.includes(p.name) || isVector(p.name)) {
        this.err(`'${p.name}' is a built-in type, so it can't name a type parameter`, p.span, 'type parameters are usually single capital letters: T, U');
        return null;
      }
    }
    if (item.kind === 'Fn' && ['main', 'frame', 'audio'].includes(name)) {
      this.err(`'${name}' can't have type parameters`, item.nameSpan, 'it is called by the runtime, which has no types to give it');
      return null;
    }
    if (item.kind === 'Fn' && item.exported) {
      this.err(`exported function '${name}' can't have type parameters`, item.nameSpan, 'export a plain function that calls it with the types you need');
    }
    const sym = {
      kind: item.kind === 'Fn' ? 'func' : item.kind.toLowerCase(), generic: true, name, decl: item, origin,
      typeParams: item.typeParams.map((p) => p.name), instances: new Map(),
      implMethods: new Map(), implOps: [], methods: new Map(), operators: [], fields: [], variants: [],
      toString() {
        return this.name;
      },
    };
    this.generics.push(sym);
    return sym;
  }

  /** Look over a generic's types once, so mistakes show even before it is used. */
  checkTemplate(G) {
    const d = G.decl;
    const nodes = d.kind === 'Struct' ? d.fields.map((f) => f.type)
      : d.kind === 'Enum' ? d.variants.flatMap((v) => v.fields.map((f) => f.type))
      : [...d.params.map((p) => p.type), ...(d.ret ? [d.ret] : [])];
    for (const n of nodes) this.checkTypeNode(n, G.typeParams);
  }

  checkTypeNode(n, params) {
    if (n.kind === 'TupleType') {
      for (const x of n.elems) this.checkTypeNode(x, params);
    } else if (n.kind === 'FnType') {
      for (const p of n.params) this.checkTypeNode(p, params);
      if (n.ret) this.checkTypeNode(n.ret, params);
    } else if (n.kind === 'SliceType' || n.kind === 'ArrayType') {
      this.checkTypeNode(n.elem, params);
    } else if (n.kind === 'TypeName') {
      for (const a of n.args ?? []) this.checkTypeNode(a, params);
      if (params.includes(n.name)) {
        if (n.args) this.err(`'${n.name}' is a type parameter, so it takes no type arguments`, n.span);
        return;
      }
      if (SCALARS.includes(n.name) || isVector(n.name)) {
        if (n.args) this.err(`'${n.name}' takes no type arguments`, n.span);
        return;
      }
      const sym = this.top.get(n.name);
      if (!sym || (sym.kind !== 'struct' && sym.kind !== 'enum')) this.unknownType(n, params);
      else this.typeArgCount(sym, n);
    }
  }

  /** Report a wrong number of type arguments for `sym`; true if the count is right. */
  typeArgCount(sym, node) {
    const n = node.args?.length ?? 0;
    if (!sym.generic) {
      if (n) this.err(`'${sym.name}' takes no type arguments`, node.span, `write just ${sym.name}`);
      return !n;
    }
    const want = sym.typeParams.length;
    if (n === want) return true;
    const shape = `${sym.name}<${sym.typeParams.join(', ')}>`;
    if (!n) this.err(`'${sym.name}' needs type arguments: ${shape}`, node.span, `like ${sym.name}<${sym.typeParams.map(() => 'int').join(', ')}>`);
    else this.err(`'${sym.name}' takes ${want} type argument${want === 1 ? '' : 's'} (${shape}), but ${n} ${n === 1 ? 'was' : 'were'} given`, node.span);
    return false;
  }

  unknownType(node, params = []) {
    if (this.inside?.decl?.outerTypes?.includes(node.name)) {
      this.err(`'${node.name}' is a type parameter of the function this one is written in, and a function written as a value can't use it`, node.span,
        `declare it at the top level: fn name<${node.name}>(...) { ... }`);
      return;
    }
    const names = [...SCALARS, ...VECTORS, ...params, ...(this.typeEnv?.keys() ?? []),
      ...[...this.top.values()].filter((x) => x.kind === 'struct' || x.kind === 'enum').map((x) => x.name)];
    const s = suggest(node.name, names);
    this.err(`unknown type '${node.name}'`, node.span, s ? `did you mean '${s}'?` : `types are: ${names.join(', ')}`);
  }

  /** The instance of generic struct or enum G for these types, made (and resolved) on first use. */
  instance(G, args, span) {
    if (args.includes('error')) return 'error';
    const key = args.map(String).join(', ');
    let inst = G.instances.get(key);
    if (!inst) {
      if (G.instances.size >= MAX_INSTANCES) {
        this.err(`'${G.name}' is used with too many different types (more than ${MAX_INSTANCES})`, span,
          'each set of types makes another copy; something may be nesting it deeper and deeper');
        return 'error';
      }
      const env = new Map(G.typeParams.map((p, i) => [p, args[i]]));
      inst = {
        kind: G.kind, name: `${G.name}<${key}>`, baseName: G.name, template: G, typeArgs: args, typeEnv: env,
        decl: G.decl, origin: G.origin, state: 'pending', methods: new Map(), operators: [],
        toString() {
          return this.name;
        },
      };
      G.instances.set(key, inst);
      if (G.kind === 'struct') {
        inst.fields = [];
        this.structs.push(inst);
        this.resolveStruct(inst);
      } else {
        inst.variants = [];
        this.enums.push(inst);
        this.resolveEnum(inst);
      }
      if (this.stage >= 2) {
        const made = this.instanceMethods(inst);
        if (this.stage >= 3) {
          for (const m of made) this.resolveSignature(m);
          const save = this.origin;
          this.origin = inst.origin;
          this.checkOperators(inst);
          this.origin = save;
        }
      }
    }
    return inst;
  }

  /** The methods and operators of generic impls, for one instance. */
  instanceMethods(inst) {
    const G = inst.template;
    const made = [];
    const envOf = (order) => new Map(order.map((n, i) => [n, inst.typeArgs[i]]));
    for (const [name, { m, order, origin }] of G.implMethods) {
      const sym = {
        kind: 'func', name: `${inst.name}.${name}`, methodName: name, owner: inst, selfMode: m.self,
        decl: structuredClone(m), origin, exported: false, typeEnv: envOf(order),
        calls: new Set(), imports: new Set(), globals: new Set(), arrays: new Set(),
        locals: [], params: [], ret: 'void', paramLeafCount: 0,
      };
      inst.methods.set(name, sym);
      this.funcs.push(sym);
      made.push(sym);
    }
    for (const { m, order, origin } of G.implOps) {
      const sym = this.declareOperator(inst, structuredClone(m), origin);
      sym.typeEnv = envOf(order);
      made.push(sym);
    }
    return made;
  }

  /** The instance of generic function G for these types: its own copy of the body, checked later. */
  fnInstance(G, args, span) {
    const key = args.map(String).join(', ');
    let inst = G.instances.get(key);
    if (inst) return inst;
    if (G.instances.size >= MAX_INSTANCES) {
      this.err(`'${G.name}' is used with too many different types (more than ${MAX_INSTANCES})`, span,
        'each set of types makes another copy of it; it may be calling itself with a bigger type each time');
      return null;
    }
    inst = {
      kind: 'func', name: `${G.name}<${key}>`, baseName: G.name, template: G, typeArgs: args,
      typeEnv: new Map(G.typeParams.map((p, i) => [p, args[i]])),
      decl: structuredClone(G.decl), origin: G.origin, exported: false,
      calls: new Set(), imports: new Set(), globals: new Set(), arrays: new Set(),
      locals: [], params: [], ret: 'void', paramLeafCount: 0,
    };
    G.instances.set(key, inst);
    this.funcs.push(inst);
    this.resolveSignature(inst);
    return inst;
  }

  /** Box<int>.None, first<float>(...): types given by hand. */
  explicitTypeArgs(G, nodes, span) {
    const args = nodes.map((n) => this.valueType(n));
    if (args.includes('error')) return null;
    return this.typeArgCount(G, { args: nodes, span }) ? args : null;
  }

  /**
   * Work out type parameters `names` from the values given for `nodes`
   * (types[i] is the type of exprs[i]) and, for what is still unknown, the
   * type the result should have (`want`, matched against `wantNode`).
   */
  inferTypes(names, nodes, exprs, types, want, wantNode, span, what) {
    const found = new Map();
    nodes.forEach((n, i) => this.bindTypes(n, types[i], names, found, types[i] === 'int' && this.coercible(exprs[i]), false));
    if (want && wantNode) this.bindTypes(wantNode, want, names, found, false, true);
    const missing = names.filter((n) => !found.has(n));
    if (missing.length) {
      if (types.includes('error')) return null; // that error was reported already
      this.err(`can't tell what ${listWords(missing)} ${missing.length === 1 ? 'is' : 'are'} in ${what}`, span,
        'give the types by hand, or say what type the result should have, like: let x: Box<int> = ...;');
      return null;
    }
    return names.map((n) => found.get(n).t);
  }

  /**
   * Match type node `n` against type `t`, binding the type parameters in it.
   * The first value fixes a parameter, except that float beats int: in
   * max(1, 2.5) T is float, and the 1 becomes 1.0. `weak` marks an int that
   * could still become a float (a literal), which an expected float may change.
   */
  bindTypes(n, t, names, found, weak, fromWant) {
    if (!n || t === undefined || t === 'error' || t === 'void') return;
    if (n.kind === 'TypeName') {
      if (names.includes(n.name) && !n.args) {
        const prev = found.get(n.name);
        if (!prev) found.set(n.name, { t, weak });
        else if (prev.t === 'int' && t === 'float' && (!fromWant || prev.weak)) found.set(n.name, { t, weak: false });
        else if (prev.t === t && !weak) prev.weak = false;
        return;
      }
      if (n.args && isAggregate(t) && t.template && t.baseName === n.name) {
        n.args.forEach((a, i) => this.bindTypes(a, t.typeArgs[i], names, found, false, fromWant));
      }
    } else if (n.kind === 'SliceType' && isSlice(t)) {
      this.bindTypes(n.elem, t.elem, names, found, false, fromWant);
    } else if (n.kind === 'TupleType' && isTuple(t) && t.fields.length === n.elems.length) {
      n.elems.forEach((q, i) => this.bindTypes(q, t.fields[i].type, names, found, false, fromWant));
    } else if (n.kind === 'FnType' && isFnType(t)) {
      const sig = this.fnSigs.get(t);
      if (!sig || sig.params.length !== n.params.length) return;
      n.params.forEach((q, i) => this.bindTypes(q, sig.params[i], names, found, false, fromWant));
      if (n.ret) this.bindTypes(n.ret, sig.ret, names, found, false, fromWant);
    }
  }

  /** Resolve a type annotation to a scalar type name or a struct symbol. */
  valueType(node, inStruct = false, lazy = false) {
    if (node.kind === 'TupleType') {
      return this.tupleOf(node.elems.map((x) => this.valueType(x, inStruct, lazy)));
    }
    if (node.kind === 'FnType') {
      // A function value holds no struct, just which function: like a slice,
      // a struct may name itself in it.
      const params = node.params.map((p) => this.valueType(p, false, true));
      const ret = node.ret ? this.valueType(node.ret, false, true) : 'void';
      if (params.includes('error') || ret === 'error') return 'error';
      return this.fnType(params, ret);
    }
    if (node.kind === 'SliceType') {
      // A slice doesn't hold its elements, so a struct may hold a slice of itself.
      const elem = this.valueType(node.elem, inStruct, true);
      if (elem === 'str') {
        this.err('slices of strings are not supported, like arrays of strings', node.elem.span);
        return 'error';
      }
      return elem === 'error' ? 'error' : sliceOf(elem);
    }
    if (node.kind === 'ArrayType') {
      if (inStruct === 'enum') this.err("an enum variant's fields can't be arrays", node.span, 'keep the array at top level and store an index in the variant');
      else if (inStruct) this.err("struct fields can't be arrays", node.span, 'use an array of structs instead: var items: [Item; 16];');
      else this.err('array types are only allowed for top-level variables', node.span, 'declare the array outside of any function');
      return 'error';
    }
    if (this.typeEnv?.has(node.name)) {
      if (node.args) {
        this.err(`'${node.name}' is a type parameter, so it takes no type arguments`, node.span);
        return 'error';
      }
      const bound = this.typeEnv.get(node.name);
      this.hover(node.span, () => `type ${node.name} = ${bound}`);
      return bound;
    }
    if (SCALARS.includes(node.name) || isVector(node.name)) {
      if (node.args) this.err(`'${node.name}' takes no type arguments`, node.span);
      return node.name;
    }
    let sym = this.top.get(node.name);
    if (sym && (sym.kind === 'struct' || sym.kind === 'enum')) {
      if (!this.typeArgCount(sym, node)) return 'error';
      if (sym.generic) {
        const args = node.args.map((a) => this.valueType(a, inStruct ? true : false, lazy));
        sym = this.instance(sym, args, node.span);
        if (sym === 'error') return 'error';
      }
    }
    if (sym && (sym.kind === 'struct' || sym.kind === 'enum')) {
      const span = node.args ? { ...node.span, end: node.span.start + node.name.length } : node.span;
      this.hover(span, () => this.typeDef(sym), this.defOf(sym));
    }
    if (lazy && sym && (sym.kind === 'struct' || sym.kind === 'enum') && sym.state === 'busy') return sym;
    if (sym && sym.kind === 'struct') return this.resolveStruct(sym) ? sym : 'error';
    if (sym && sym.kind === 'enum') return this.resolveEnum(sym) ? sym : 'error';
    this.unknownType(node);
    return 'error';
  }

  /** Run f with the type parameters (and error note) of `sym`, an instance of a generic, or none. */
  within(sym, f) {
    const save = [this.typeEnv, this.note, this.origin, this.inside];
    this.typeEnv = sym.typeEnv ?? null;
    this.note = noteFor(sym);
    this.origin = sym.origin;
    this.inside = sym;
    try {
      return f();
    } finally {
      [this.typeEnv, this.note, this.origin, this.inside] = save;
    }
  }

  /**
   * The tuple type of these element types: a struct with no name whose
   * fields are called 0, 1, ..., so t.0 and tuple patterns work like a
   * struct's fields and patterns. One per list of types, so === compares.
   */
  tupleOf(types) {
    if (types.includes('error')) return 'error';
    const key = types.map(String).join(', ');
    let T = this.tuples.get(key);
    if (!T) {
      T = {
        kind: 'struct', tuple: true, name: `(${key})`, fields: types.map((type, i) => ({ name: String(i), type })),
        state: 'done', methods: new Map(), operators: [], origin: 'user',
        toString() {
          return this.name;
        },
      };
      layoutStruct(T);
      this.tuples.set(key, T);
    }
    return T;
  }

  /** The type of functions taking `params` and returning `ret`: one name per signature. */
  fnType(params, ret) {
    const name = fnTypeName(params.map(String), String(ret));
    if (!this.fnSigs.has(name)) this.fnSigs.set(name, { params, ret });
    return name;
  }

  /** A function named without calling it: a value of its function type. */
  fnValue(e, sym) {
    if (sym.params.some((p) => p.type === 'error') || sym.ret === 'error') return 'error';
    sym.asValue = true;
    if (this.fn) this.fn.calls.add(sym);
    else this.fnRefs.add(sym);
    e.fnRef = sym;
    return this.fnType(sym.params.map((p) => p.type), sym.ret);
  }

  resolveStruct(s) {
    if (s.state === 'done') return true;
    if (s.state === 'busy') {
      this.err(`struct '${s.name}' contains itself`, s.decl.nameSpan, "a struct can't contain itself, directly or through another struct");
      return false;
    }
    s.state = 'busy';
    this.within(s, () => {
      const seen = new Set();
      if (!s.decl.fields.length) this.err(`struct '${s.name}' needs at least one field`, s.decl.nameSpan);
      for (const f of s.decl.fields) {
        if (seen.has(f.name)) this.err(`field '${f.name}' is declared twice`, f.span);
        seen.add(f.name);
        const field = { name: f.name, type: this.valueType(f.type, true) };
        s.fields.push(field);
        // in a generic, every copy says the same: what the template says
        const G = s.template;
        this.hover(f.span, () => (G ? `field ${G.name}<${G.typeParams.join(', ')}>.${f.name}: ${typeText(f.type)}` : `field ${s.name}.${f.name}: ${field.type}`), f.span);
      }
    });
    layoutStruct(s);
    s.state = 'done';
    return true;
  }

  resolveEnum(E) {
    if (E.state === 'done') return true;
    if (E.state === 'busy') {
      this.err(`enum '${E.name}' contains itself`, E.decl.nameSpan,
        "a value can't contain itself (there is no heap); keep the parts in an array and store an index instead");
      return false;
    }
    E.state = 'busy';
    this.within(E, () => {
      if (!E.decl.variants.length) this.err(`enum '${E.name}' needs at least one variant`, E.decl.nameSpan);
      const seen = new Set();
      for (const v of E.decl.variants) {
        if (seen.has(v.name)) this.err(`variant '${v.name}' is declared twice`, v.span);
        seen.add(v.name);
        const names = new Set();
        const G = E.template;
        const fields = v.fields.map((f) => {
          if (!f.unnamed && names.has(f.name)) this.err(`field '${f.name}' is declared twice`, f.span);
          names.add(f.name);
          const field = { name: f.name, type: this.valueType(f.type, 'enum'), unnamed: !!f.unnamed };
          if (!f.unnamed) {
            this.hover(f.span, () => (G ? `field ${G.name}<${G.typeParams.join(', ')}>.${v.name}.${f.name}: ${typeText(f.type)}` : `field ${E.name}.${v.name}.${f.name}: ${field.type}`), f.span);
          }
          return field;
        });
        const variant = { name: v.name, fields, span: v.span };
        E.variants.push(variant);
        this.hover(v.span, () => (G ? `${G.name}<${G.typeParams.join(', ')}>.${variantText(v)}` : `${E.name}.${this.variantShape(variant)}`), v.span);
      }
    });
    layoutEnum(E);
    E.state = 'done';
    return true;
  }

  /** Methods are functions named like 'Vec3.length', registered on their struct (or enum). */
  declareImpl(item, origin) {
    const S = this.top.get(item.target);
    if (!S || (S.kind !== 'struct' && S.kind !== 'enum')) {
      if (SCALARS.includes(item.target)) {
        this.err(`methods can only be added to structs and enums, not to ${item.target}`, item.targetSpan);
      } else {
        const s = suggest(item.target, [...this.structs, ...this.enums].map((x) => x.name));
        this.err(`unknown struct or enum '${item.target}'`, item.targetSpan, s ? `did you mean '${s}'?` : undefined);
      }
      return;
    }
    this.hover(item.targetSpan, () => this.typeDef(S), this.defOf(S));
    if (S.generic || item.typeParams || item.targetArgs) {
      this.declareGenericImpl(S, item, origin);
      return;
    }
    for (const m of item.methods) {
      if (m.isOperator) {
        this.declareOperator(S, m, origin);
        continue;
      }
      if (S.methods.has(m.name)) {
        this.err(`${S.name} already has a method named '${m.name}'`, m.nameSpan);
        continue;
      }
      if (S.kind === 'struct' && S.decl.fields.some((f) => f.name === m.name)) {
        this.err(`${S.name} has a field named '${m.name}', so a method can't use that name too`, m.nameSpan);
        continue;
      }
      if (S.kind === 'enum' && S.decl.variants.some((v) => v.name === m.name)) {
        this.err(`${S.name} has a variant named '${m.name}', so a method can't use that name too`, m.nameSpan);
        continue;
      }
      const sym = {
        kind: 'func', name: `${S.name}.${m.name}`, methodName: m.name, owner: S, selfMode: m.self,
        decl: m, origin, exported: false,
        calls: new Set(), imports: new Set(), globals: new Set(), arrays: new Set(),
        locals: [], params: [], ret: 'void', paramLeafCount: 0,
      };
      S.methods.set(m.name, sym);
      this.funcs.push(sym);
    }
  }

  /**
   * impl<T> Box<T> { ... }: methods for every Box. They are checked here
   * once; each instance (Box<int>, Box<Vec2>) gets its own copies.
   */
  declareGenericImpl(G, item, origin) {
    const ps = item.typeParams?.map((p) => p.name) ?? [];
    if (!G.generic) {
      this.err(`'${G.name}' has no type parameters, so its impl takes none`, item.targetSpan, `write impl ${G.name} { ... }`);
      return;
    }
    const args = item.targetArgs ?? [];
    const order = args.map((a) => (a.kind === 'TypeName' && !a.args ? a.name : null));
    const shape = `impl<${G.typeParams.join(', ')}> ${G.name}<${G.typeParams.join(', ')}>`;
    if (args.length !== G.typeParams.length || ps.length !== args.length || !order.every((n) => ps.includes(n)) || new Set(order).size !== order.length) {
      const one = args.length && !item.typeParams;
      this.err(`an impl for ${G.name} must work for every ${G.name}: write ${shape} { ... }`, item.targetSpan,
        one ? `methods for just one kind of ${G.name}, like ${typeText({ kind: 'TypeName', name: G.name, args })}, aren't supported` : undefined);
      return;
    }
    for (const p of item.typeParams) {
      if (SCALARS.includes(p.name) || isVector(p.name)) {
        this.err(`'${p.name}' is a built-in type, so it can't name a type parameter`, p.span);
        return;
      }
    }
    for (const m of item.methods) {
      // look over the signature now, so its mistakes show even before the methods are used
      for (const q of m.params) this.checkTypeNode(q.type, ps);
      if (m.ret) this.checkTypeNode(m.ret, ps);
      if (m.isOperator) {
        G.implOps.push({ m, order, origin });
        continue;
      }
      if (G.implMethods.has(m.name)) {
        this.err(`${G.name} already has a method named '${m.name}'`, m.nameSpan);
        continue;
      }
      if (G.kind === 'struct' && G.decl.fields.some((f) => f.name === m.name)) {
        this.err(`${G.name} has a field named '${m.name}', so a method can't use that name too`, m.nameSpan);
        continue;
      }
      if (G.kind === 'enum' && G.decl.variants.some((v) => v.name === m.name)) {
        this.err(`${G.name} has a variant named '${m.name}', so a method can't use that name too`, m.nameSpan);
        continue;
      }
      G.implMethods.set(m.name, { m, order, origin });
      this.hover(m.nameSpan, () => this.templateFnText(`${G.name}<${G.typeParams.join(', ')}>.${m.name}`, m), m.nameSpan);
    }
  }

  /** fn +(self, o: T) -> T and friends. A struct may define one operator for several operand types. */
  declareOperator(S, m, origin) {
    if (m.self === 'var') this.err(`operators can't take 'var self'; return a new value instead`, m.selfSpan);
    const n = S.operators.filter((o) => o.op === m.name).length;
    const sym = {
      kind: 'func', name: `${S.name}.op${m.name}${n ? `_${n + 1}` : ''}`, op: m.name, isOperator: true,
      owner: S, selfMode: m.self ? 'value' : null, decl: m, origin, exported: false,
      calls: new Set(), imports: new Set(), globals: new Set(), arrays: new Set(),
      locals: [], params: [], ret: 'void', paramLeafCount: 0,
    };
    S.operators.push(sym);
    this.funcs.push(sym);
    return sym;
  }

  checkOperators(S) {
    const seen = new Set();
    for (const o of S.operators) {
      const types = o.params.map((p) => p.type);
      const span = o.decl.nameSpan;
      o.operandTypes = types;
      o.unary = types.length === 1;
      if (types.includes('error') || o.ret === 'error') {
        o.bad = true;
        continue;
      }
      if (types.length === 1) {
        if (o.op !== '-') {
          this.err(`'${o.op}' needs two operands`, span, `write it like fn ${o.op}(self, other: ${S.name}) -> ...`);
          o.bad = true;
        } else if (types[0] !== S) {
          this.err(`unary '-' must take self`, span, `fn -(self) -> ${S.name}`);
          o.bad = true;
        }
      } else if (types.length === 2) {
        if (types[0] !== S && types[1] !== S) {
          this.err(`an operator in impl ${S.name} must take ${article(S.name)} on one side`, span);
          o.bad = true;
        }
      } else {
        this.err(`'${o.op}' takes one or two operands, not ${types.length}`, span);
        o.bad = true;
      }
      if ((COMPARE.has(o.op) || EQUALITY.has(o.op)) && o.ret !== 'bool') {
        this.err(`'${o.op}' must return bool`, span);
        o.bad = true;
      } else if (o.ret === 'void') {
        this.err(`'${o.op}' must return a value`, span);
        o.bad = true;
      }
      const key = `${o.op}(${types.join(', ')})`;
      if (!o.bad && seen.has(key)) {
        this.err(`${S.name} already defines ${key}`, span);
        o.bad = true;
      }
      seen.add(key);
    }
  }

  /**
   * Find a user-defined operator for e.op with these operand types. Derived
   * forms: != is !(==), > is < swapped, <= is !(< swapped), >= is !(<).
   */
  userOperator(e, lt, rt) {
    const cands = [...(lt.operators ?? []), ...(rt !== lt ? rt.operators ?? [] : [])].filter((o) => !o.bad && !o.unary);
    if (!cands.length) return null;
    const fits = (node, t, want) => t === want || (want === 'float' && t === 'int' && this.coercible(node));
    const find = (op, swap) => {
      const [a, at, b, bt] = swap ? [e.right, rt, e.left, lt] : [e.left, lt, e.right, rt];
      const ms = cands.filter((o) => o.op === op);
      const exact = ms.find((o) => o.operandTypes[0] === at && o.operandTypes[1] === bt);
      if (exact) return exact;
      const loose = ms.find((o) => fits(a, at, o.operandTypes[0]) && fits(b, bt, o.operandTypes[1]));
      if (loose) {
        if (loose.operandTypes[0] !== at) this.toFloat(a);
        if (loose.operandTypes[1] !== bt) this.toFloat(b);
      }
      return loose ?? null;
    };
    const op = e.op;
    let sym = find(op, false);
    if (sym) return { sym, swap: false, negate: false };
    if (op === '!=' && (sym = find('==', false))) return { sym, swap: false, negate: true };
    if (op === '>' && (sym = find('<', true))) return { sym, swap: true, negate: false };
    if (op === '<=' && (sym = find('<', true))) return { sym, swap: true, negate: true };
    if (op === '>=' && (sym = find('<', false))) return { sym, swap: false, negate: true };
    return null;
  }

  resolveSignature(f) {
    this.within(f, () => this.resolveSignatureIn(f));
  }

  resolveSignatureIn(f) {
    if (f.selfMode) f.params.push({ name: 'self', type: f.owner });
    const seen = new Set();
    for (const p of f.decl.params) {
      if (seen.has(p.name)) this.err(`parameter '${p.name}' is declared twice`, p.span);
      seen.add(p.name);
      f.params.push({ name: p.name, type: this.valueType(p.type) });
    }
    f.ret = f.decl.ret ? this.valueType(f.decl.ret) : 'void';
    if (f.exported && [...f.params.map((p) => p.type), f.ret].some((t) => leafTypes(t === 'error' ? 'void' : t).some(isVector))) {
      this.err(`exported function '${f.name}' can't take or return SIMD vectors`, f.decl.nameSpan ?? f.decl.span,
        "JavaScript has no v128 values; pass the lanes as separate floats or ints instead");
    }
    if (f.exported && [...f.params.map((p) => p.type), f.ret].some((t) => leafTypes(t === 'error' ? 'void' : t).some(isFnType))) {
      this.err(`exported function '${f.name}' can't take or return function values`, f.decl.nameSpan ?? f.decl.span,
        'JavaScript calls it with plain numbers; pick the function inside Kiln instead, from an int');
    }
  }

  inConstContext(origin, f) {
    const save = [this.fn, this.scopes, this.loops, this.origin];
    this.fn = null;
    this.scopes = [];
    this.loops = []; // the loops around: { label, span }
    this.origin = origin;
    try {
      return f();
    } finally {
      [this.fn, this.scopes, this.loops, this.origin] = save;
    }
  }

  resolveConst(sym) {
    if (sym.state === 'done') return;
    if (sym.state === 'busy') {
      this.err(`constant '${sym.name}' depends on itself`, sym.decl.span);
      sym.state = 'done';
      return;
    }
    sym.state = 'busy';
    this.inConstContext(sym.origin, () => {
      const d = sym.decl;
      if (!d.init) {
        this.err(`top-level 'let ${sym.name}' needs a value`, d.span, `use 'var ${sym.name}: type;' for a mutable global that starts at zero`);
        return;
      }
      const want = d.type ? this.valueType(d.type) : null;
      // let (a, b) = ...; is a hidden constant holding the tuple: name it by the pattern
      const what = d.pattern ? `'${d.pattern}'` : `constant '${sym.name}'`;
      let t = this.expr(d.init, want);
      if (want) t = this.coerce(d.init, t, want, what);
      if (t === 'void') {
        this.err(`${what} has no value`, d.init.span);
        t = 'error';
      }
      if (t !== 'error' && d.init.constValue === undefined) {
        this.err(`the value of '${d.pattern ?? sym.name}' must be known at compile time`, d.init.span, "use 'var' and assign it inside main() instead");
        t = 'error';
      }
      t = this.checkUnpack(d, t);
      sym.type = t;
      sym.value = d.init.constValue;
      sym.untyped = !d.type && t === 'int';
      if (!sym.name.includes('#')) this.hover(d.span, () => this.symText(sym), this.defOf(sym));
    });
    sym.state = 'done';
  }

  /**
   * let (a, b) = value; (a, b) = value; for (a, b) in items:  the value, or
   * each item, must be a tuple of that many.
   */
  checkUnpack(s, t, each = false) {
    if (!s.unpack || t === 'error' || (isTuple(t) && t.fields.length === s.unpack)) return t;
    const sketch = (n) => `(${Array.from({ length: n }, (_, i) => 'abcdefgh'[i] ?? '_').join(', ')})`;
    const span = each ? s.iter.span : s.init.span;
    if (isTuple(t)) {
      this.err(`${each ? 'each element is a tuple of' : 'this tuple has'} ${t.fields.length}${each ? '' : ' elements'}, but ${s.unpack} names take it apart`, span,
        `write a name or _ for each element: ${sketch(t.fields.length)}`);
    } else if (each) {
      this.err(`each element here is ${article(t)}, which can't be taken apart into ${sketch(s.unpack)}`, span,
        t === 'int' || t === 'float' ? 'to count the elements as you go, loop over 0..len(items) and index' : undefined);
    } else {
      this.err(`only a tuple can be taken apart into ${sketch(s.unpack)}, not ${article(t)}`, span);
    }
    return 'error';
  }

  resolveGlobal(sym) {
    this.inConstContext(sym.origin, () => {
      const d = sym.decl;
      this.hover(d.span, () => this.symText(sym), this.defOf(sym));
      let t = d.type ? this.valueType(d.type) : null;
      if (d.init) {
        const it = this.expr(d.init, t);
        t = t ? this.coerce(d.init, it, t, `global '${sym.name}'`) : it;
        if (t !== 'error' && it !== 'error' && d.init.constValue === undefined) {
          this.err(`the initial value of global '${sym.name}' must be known at compile time`, d.init.span, 'assign it inside main() instead');
          t = 'error';
        }
        sym.value = d.init.constValue;
      } else if (!t) {
        this.err(`global '${sym.name}' needs a type or a value`, d.span, `e.g. 'var ${sym.name}: int;' or 'var ${sym.name} = 0;'`);
        t = 'error';
      } else {
        sym.value = zeroValue(t);
      }
      if (t === 'void') t = 'error';
      sym.type = t;
    });
  }

  /** Resolve an array's type and size (on demand, so declaration order doesn't matter). */
  resolveArray(sym) {
    if (sym.state === 'done') return sym.elem !== 'error';
    if (sym.state === 'pending') this.hover(sym.decl.span, () => this.symText(sym), this.defOf(sym));
    if (sym.state === 'busy') {
      this.err(`the size of array '${sym.name}' depends on itself`, sym.decl.span);
      return false;
    }
    sym.state = 'busy';
    this.resolveArrayNow(sym);
    sym.state = 'done';
    return sym.elem !== 'error';
  }

  resolveArrayNow(sym) {
    this.inConstContext(sym.origin, () => {
      const d = sym.decl;
      let elem = null;
      let size = null;
      if (d.type) {
        if (d.type.kind !== 'ArrayType') {
          this.err(`'${sym.name}' is initialized with an array but declared as ${d.type.name}`, d.type.span, `write the type as [${d.type.name}; N]`);
          return;
        }
        elem = this.valueType(d.type.elem);
        if (elem === 'str') {
          this.err('arrays of strings are not supported', d.type.elem.span);
          elem = 'error';
        }
        const st = this.expr(d.type.size);
        if (st !== 'int' || d.type.size.constValue === undefined) {
          if (st !== 'error') this.err('array size must be a constant int', d.type.size.span);
          return;
        }
        size = d.type.size.constValue;
        if (size <= 0) {
          this.err(`array size must be positive, found ${size}`, d.type.size.span);
          return;
        }
      }
      let init = null;
      if (d.init) {
        if (d.init.kind !== 'ArrayLit') {
          this.err(`arrays are initialized with a list like [1, 2, 3]`, d.init.span);
          return;
        }
        const els = d.init.elements;
        if (!els.length && !d.type) {
          this.err(`can't infer the type of an empty array`, d.init.span, `write it like 'var ${sym.name}: [int; 16];'`);
          return;
        }
        const types = els.map((e) => this.expr(e));
        if (!elem) {
          elem = types.includes('float') && !types.some(isStruct) ? 'float' : types[0];
          if (elem === 'str') {
            this.err('arrays of strings are not supported', d.init.span);
            return;
          }
        }
        init = [];
        els.forEach((e, i) => {
          const t = this.coerce(e, types[i], elem, 'array element');
          if (t !== 'error' && types[i] !== 'error' && e.constValue === undefined) this.err('array elements must be compile-time constants', e.span);
          init.push(e.constValue ?? 0);
        });
        if (size === null) size = els.length;
        else if (els.length > size) this.err(`array '${sym.name}' has room for ${size} elements but ${els.length} were given`, d.init.span);
      }
      if (elem === 'error' || elem === null || size === null) return;
      const bytes = size * sizeOf(elem);
      if (bytes > MAX_MEMORY) {
        this.err(`array '${sym.name}' is too large (${bytes} bytes; the limit is ${MAX_MEMORY})`, d.span);
        return;
      }
      sym.elem = elem;
      sym.size = size;
      sym.init = init;
    });
  }

  checkEntryPoints() {
    const main = this.top.get('main');
    const frame = this.top.get('frame');
    if (main && main.origin === 'user' && main.kind === 'func') {
      if (main.params.length || main.ret !== 'void') {
        this.err("'main' must take no parameters and return nothing: fn main() { ... }", main.decl.span);
      }
      this.main = main;
    }
    if (frame && frame.origin === 'user' && frame.kind === 'func') {
      const ok = frame.ret === 'void' && (frame.params.length === 0 || (frame.params.length === 1 && frame.params[0].type === 'float'));
      if (!ok) this.err("'frame' must look like: fn frame(t: float) { ... }", frame.decl.span, 't is the time in seconds since the program started');
      this.frame = frame;
    }
    const audio = this.top.get('audio');
    if (audio && audio.origin === 'user' && audio.kind === 'func') {
      const ok = audio.ret === 'float' && audio.params.length === 1 && audio.params[0].type === 'float';
      if (!ok) {
        this.err("'audio' must look like: fn audio(t: float) -> float", audio.decl.span,
          "it's called for every audio sample with the time in seconds, and returns the sample, from -1 to 1");
      }
      this.audio = audio;
    }
    const exported = this.funcs.some((f) => f.exported);
    if (!this.main && !this.frame && !this.audio && !exported && this.errors.length === 0) {
      this.err('nothing to run: define fn main() or fn frame(t: float)', { start: 0, end: 1, line: 1, col: 1 },
        'main() runs once at startup; frame(t) runs every animation frame');
    }
  }

  // --------------------------------------------------------------- functions

  checkFn(sym) {
    this.fn = sym;
    this.inside = null;
    this.origin = sym.origin;
    this.typeEnv = sym.typeEnv ?? null;
    this.note = noteFor(sym);
    this.scopes = [new Map()];
    this.scopeEnd = [sym.decl.body.endSpan?.start];
    this.loops = []; // the loops around: { label, span }
    let first = 0;
    sym.paramSyms = [];
    if (sym.selfMode) {
      const self = this.declareLocal('self', sym.owner, sym.selfMode === 'var', false);
      self.isSelf = true;
      sym.paramSyms.push(self);
      first = 1;
    }
    sym.decl.params.forEach((p, i) => {
      const ps = this.declareLocal(p.name, sym.params[first + i].type, false, false);
      ps.isParam = true;
      sym.paramSyms.push(ps);
      this.declHover(ps, p.span);
    });
    if (sym.selfMode) this.declHover(sym.paramSyms[0], sym.decl.selfSpan);
    // a generic's copies share its name; the template says what it is (see typeDef)
    if (!sym.template && !sym.owner?.template) this.hover(sym.decl.nameSpan, () => this.fnText(sym), this.defOf(sym));
    sym.paramLeafCount = sym.locals.length;
    this.block(sym.decl.body);
    if (sym.ret !== 'void' && sym.ret !== 'error' && !returns(sym.decl.body)) {
      this.err(`${sym.decl.anonymous ? 'this function' : `function '${sym.name}'`} must return ${article(sym.ret)} on every path`, sym.decl.endSpan,
        `add 'return <${sym.ret}>;' before the closing brace`);
    }
    this.fn = null;
    this.typeEnv = null;
    this.note = null;
  }

  declareLocal(name, type, mutable, loopVar) {
    const sym = { kind: 'local', name, type, mutable, loopVar, index: this.fn.locals.length };
    // A struct local occupies one wasm local per leaf: v.x, v.y, v.z ...
    if (isAggregate(type)) type.leafTypes.forEach((t, i) => this.fn.locals.push({ name: `${name}.${type.leafPaths[i]}`, type: t }));
    else this.fn.locals.push({ name, type });
    this.scopes[this.scopes.length - 1].set(name, sym);
    return sym;
  }

  lookupLocal(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    return null;
  }

  lookup(name) {
    return this.lookupLocal(name) ?? this.top.get(name) ?? null;
  }

  visibleNames() {
    const names = new Set(this.top.keys());
    for (const s of this.scopes) for (const k of s.keys()) names.add(k);
    return names;
  }

  // -------------------------------------------------------------- statements

  block(b) {
    this.scopes.push(new Map());
    this.scopeEnd.push(b.endSpan?.start ?? this.scopeEnd.at(-1));
    for (const s of b.body) this.stmt(s);
    this.scopes.pop();
    this.scopeEnd.pop();
  }

  cond(e, what) {
    const t = this.expr(e);
    if (t !== 'bool' && t !== 'error') {
      let hint = t === 'int' ? 'compare explicitly, e.g. x != 0' : undefined;
      let fix = t === 'int' ? appendFix(e, ' != 0', "Compare with '!= 0'") : undefined;
      if (isMask(t)) {
        hint = what === 'conditional'
          ? 'a vector comparison gives one bool per lane; choose lane by lane with select(mask, a, b)'
          : 'a vector comparison gives one bool per lane; test them with any(mask) or all(mask)';
      }
      if (isMask(t)) fix = undefined;
      this.err(`${what} condition must be a bool, found ${t}`, e.span, hint, fix);
    }
  }

  stmt(s) {
    switch (s.kind) {
      case 'Let': {
        let t;
        if (s.type) {
          t = this.valueType(s.type);
          if (s.init) this.coerce(s.init, this.expr(s.init, t), t, `'${s.pattern ?? s.name}'`);
          else if (!s.mutable) this.err(`'let ${s.name}' needs a value`, s.span, `use 'var ${s.name}: ${t};' for a variable that starts at zero`);
        } else if (s.init) {
          t = this.expr(s.init);
        } else {
          this.err(`'${s.name}' needs a type or a value`, s.span, `e.g. 'var ${s.name} = 0;' or 'var ${s.name}: float;'`);
          t = 'error';
        }
        if (t === 'void') {
          this.err(`can't store the result of a function that returns nothing`, s.init.span);
          t = 'error';
        }
        t = this.checkUnpack(s, t);
        s.sym = this.declareLocal(s.name, t, s.mutable, false);
        s.sym.kw = s.kw;
        if (!s.name.includes('#')) this.declHover(s.sym, s.span);
        return;
      }
      case 'Assign':
        return this.assign(s);
      case 'If':
        this.cond(s.cond, 'if');
        this.block(s.then);
        if (s.else) s.else.kind === 'If' ? this.stmt(s.else) : this.block(s.else);
        return;
      case 'While':
        this.cond(s.cond, 'while');
        this.enterLoop(s);
        this.block(s.body);
        this.loops.pop();
        return;
      case 'For': {
        for (const e of [s.start, s.end]) {
          const t = this.expr(e);
          if (t !== 'int' && t !== 'error') this.err(`for loop bounds must be ints, found ${t}`, e.span, t === 'float' ? "convert with 'as int'" : undefined);
        }
        this.scopes.push(new Map());
        this.scopeEnd.push(s.body.endSpan?.start);
        s.sym = this.declareLocal(s.name, 'int', false, true);
        this.declHover(s.sym, s.nameSpan);
        s.endLocal = this.declareLocal(`${s.name}.end`, 'int', false, true);
        this.scopes[this.scopes.length - 1].delete(`${s.name}.end`);
        this.enterLoop(s);
        this.block(s.body);
        this.loops.pop();
        this.scopes.pop();
        this.scopeEnd.pop();
        return;
      }
      case 'ForEach': {
        // `for x in items`: an array (even a let one: the loop only reads) or a slice
        let elem = 'error';
        const sym = s.iter.kind === 'Ident' ? this.lookup(s.iter.name) : null;
        if (sym && sym.kind === 'array') {
          this.hover(s.iter.span, () => this.symText(sym), this.defOf(sym));
          if (this.resolveArray(sym)) {
            this.fn.arrays.add(sym);
            s.iterArray = sym;
            elem = sym.elem;
          }
        } else {
          const t = this.expr(s.iter);
          if (isSlice(t)) elem = t.elem;
          else if (t !== 'error') this.err(`can't loop over ${article(t)}`, s.iter.span, t === 'int' ? `loop over a range: for ${s.unpack ? 'i' : s.name} in 0..n` : 'loop over an array or a slice');
        }
        elem = this.checkUnpack(s, elem, true);
        this.scopes.push(new Map());
        this.scopeEnd.push(s.body.endSpan?.start);
        s.sym = this.declareLocal(s.name, elem, false, true);
        if (!s.unpack) this.declHover(s.sym, s.nameSpan);
        s.itemsLocal = this.declareLocal(`${s.name}.items`, sliceOf(elem === 'error' ? 'int' : elem), false, true);
        s.indexLocal = this.declareLocal(`${s.name}.i`, 'int', false, true);
        this.scopes[this.scopes.length - 1].delete(`${s.name}.items`);
        this.scopes[this.scopes.length - 1].delete(`${s.name}.i`);
        this.enterLoop(s);
        this.block(s.body);
        this.loops.pop();
        this.scopes.pop();
        this.scopeEnd.pop();
        return;
      }
      case 'Break':
      case 'Continue': {
        const what = s.kind.toLowerCase();
        if (!this.loops.length) {
          this.err(`'${what}' can only be used inside a loop`, s.span);
        } else if (s.label) {
          const loop = this.loops.findLast((l) => l.label === s.label);
          if (loop) {
            this.hover(s.labelSpan, () => loop.text, loop.span);
          } else {
            const names = this.loops.map((l) => l.label).filter(Boolean);
            const sug = suggest(s.label, names);
            this.err(`no loop around this '${what}' is called '${s.label}'`, s.labelSpan,
              sug ? `did you mean '${sug}'?` : names.length ? `the loops around it are called ${listText(names.map((n) => `'${n}'`))}` : `name a loop like this: ${s.label}: for i in 0..n { ... }`);
          }
        }
        return;
      }
      case 'Return': {
        const ret = this.fn.ret;
        if (s.value) {
          const t = this.expr(s.value, ret);
          if (ret === 'void') {
            if (t !== 'error') this.err(`'${this.fn.name}' doesn't return a value`, s.value.span, `remove the value, or declare a return type like 'fn ${this.fn.name}(...) -> ${t}'`);
          } else {
            this.coerce(s.value, t, ret, 'return value');
          }
        } else if (ret !== 'void' && ret !== 'error') {
          this.err(`'${this.fn.name}' must return ${article(ret)}`, s.span);
        }
        return;
      }
      case 'ExprStmt':
        this.expr(s.expr);
        return;
      case 'Block':
        this.block(s);
        return;
      case 'Match':
        this.match(s, false);
        return;
      default:
        throw new Error(`unknown statement ${s.kind}`);
    }
  }

  assign(s) {
    const tgt = s.target;
    let targetType = 'error';
    if (tgt.kind === 'Ident') {
      const sym = this.lookup(tgt.name);
      tgt.sym = sym;
      if (sym && !tgt.name.includes('#')) this.hover(tgt.span, () => this.symText(sym), this.defOf(sym), this.valueOf(sym));
      if (!sym) {
        this.unknownName(tgt.name, tgt.span);
      } else if (sym.kind === 'local') {
        if (sym.loopVar) this.err(`can't assign to loop variable '${sym.name}'`, tgt.span);
        else if (!sym.mutable) this.err(`can't assign twice to immutable variable '${sym.name}'`, tgt.span, `declare it with 'var ${sym.name}' to make it mutable`, letToVar(sym));
        targetType = sym.type;
      } else if (sym.kind === 'global') {
        this.fn.globals.add(sym);
        targetType = sym.type;
      } else if (sym.kind === 'const') {
        this.err(`can't assign to constant '${sym.name}'`, tgt.span, sym.decl.kind === 'Global' ? `declare it with 'var ${sym.name}' to make it mutable` : undefined, letToVar(sym));
      } else if (sym.kind === 'array') {
        this.err(`can't assign to a whole array`, tgt.span, `assign one element at a time: ${sym.name}[i] = ...`);
      } else {
        this.err(`can't assign to function '${sym.name}'`, tgt.span);
      }
      tgt.type = targetType;
    } else {
      targetType = this.expr(tgt);
      if (targetType !== 'error' && !this.assignable(tgt)) targetType = 'error';
    }
    s.targetType = targetType;
    const vt = this.expr(s.value, s.op === '=' ? targetType : null);
    if (s.op === '=') {
      this.coerce(s.value, vt, targetType, `assignment to '${describeTarget(tgt)}'`);
      // (one that comes back from a function is caught while the program runs)
      if (s.value.kind === 'FStr' && s.value.constValue === undefined && vt === 'str') {
        let root = tgt;
        while (root.kind === 'Field' || root.kind === 'Index') root = root.target;
        const where = root.kind === 'Ident' ? root.sym?.kind : null;
        if (where === 'global' || where === 'array') {
          this.err(`a formatted string lasts until the frame ends, so it can't be kept in '${describeTarget(tgt)}'`, s.value.span,
            'keep the values it shows instead, and make the string where it\'s drawn or printed');
        }
      }
    } else {
      const fake = { kind: 'Binary', op: s.op, left: { kind: 'Placeholder', type: targetType, span: tgt.span }, right: s.value, span: s.span, opSpan: s.span };
      const rt = this.binaryType(fake, targetType, vt);
      if (rt !== 'error' && targetType !== 'error' && rt !== targetType) {
        this.err(`'${s.op}=' would change the type of '${describeTarget(tgt)}' from ${targetType} to ${rt}`, s.span);
      }
      s.checkZero = fake.checkZero;
      s.opMethod = fake.opMethod;
      s.splatSide = fake.splatSide;
    }
  }

  /** Can this element/field chain be assigned to? Reports why not. */
  /**
   * Can this place be changed? Reports why not. `verb` customizes the message
   * for method calls ("call 'grow' on").
   */
  assignable(tgt, verb) {
    let root = tgt;
    while (root.kind === 'Field') root = root.target;
    const what = describeTarget(tgt);
    const act = `${verb ?? 'modify'} '${what}'`;
    if (root.kind === 'Index') {
      if (root.indexKind === 'str') {
        this.err('strings are immutable', tgt.span);
        return false;
      }
      if (root.indexKind === 'slice') return true; // slices only ever view var arrays
      if (root.indexKind === 'array' && !root.sym.mutable) {
        this.err(`can't ${act} because '${root.sym.name}' was declared with 'let'`, tgt.span, `declare it with 'var ${root.sym.name}' to make it mutable`, letToVar(root.sym));
        return false;
      }
      return true;
    }
    if (root.kind === 'Ident' && root.sym) {
      const sym = root.sym;
      if (sym.kind === 'global') return true;
      if (sym.kind === 'local' && sym.mutable && !sym.loopVar) return true;
      if (sym.kind === 'local' && sym.isSelf) {
        const at = this.fn?.decl?.selfSpan;
        const fix = at && { title: "Declare the method with 'var self'", edits: [{ start: at.start, end: at.end, old: 'self', text: 'var self' }] };
        this.err(`can't ${act} because 'self' is a copy here`, tgt.span, "declare the method with 'var self' to let it change the value it's called on", fix);
      } else if (sym.kind === 'local') {
        this.err(`can't ${act} because '${sym.name}' is immutable`, tgt.span, `declare it with 'var ${sym.name}' to make it mutable`, letToVar(sym));
      } else {
        this.err(`can't ${act} because '${sym.name}' is a constant`, tgt.span);
      }
      return false;
    }
    if (verb) {
      this.err(`can't ${verb} a temporary value`, tgt.span, 'this method changes the value it is called on (var self), so it needs a variable');
    } else {
      this.err(`can't assign to a field of a temporary value`, tgt.span, 'store it in a variable first');
    }
    return false;
  }

  // ------------------------------------------------------------- expressions

  /** The type of expression e. `want` is the type the context expects, if known: it settles Option.None. */
  expr(e, want = null) {
    const t = this.exprInner(e, want === 'error' ? null : want);
    e.type = t;
    if (t !== 'error' && t !== 'void') this.fold(e);
    return t;
  }

  unknownName(name, span) {
    if (isBuiltinName(name)) {
      const o = INTRINSICS[name]?.[0];
      const sig = IMPORTS[name] ?? (o ? { params: o[0], ret: o[1] } : null);
      const ps = sig ? sig.params.map((t, i) => `${'xyzw'[i] ?? `a${i}`}: ${t}`) : null;
      const wrap = sig ? `fn my_${name}(${ps.join(', ')})${sig.ret === 'void' ? '' : ` -> ${sig.ret}`} { ${sig.ret === 'void' ? '' : 'return '}${name}(${ps.map((p) => p.split(':')[0]).join(', ')}); }` : null;
      this.err(`'${name}' is built in, so it can't be used as a value`, span, wrap ? `call it, or wrap it in a function of your own: ${wrap}` : 'call it, or wrap the call in a function of your own');
      return;
    }
    if (this.fn?.decl?.anonymous && this.siteLocals.get(this.fn.name)?.has(name)) {
      const what = name === 'self' ? "'self' belongs to the method" : `'${name}' is a local of the function`;
      this.err(`${what} this one is written in, and Kiln has no closures`, span,
        `pass it in as a parameter, or keep it in a global`);
      return;
    }
    const v = this.variantOwner(name);
    const s = v ? `${v.name}.${name}` : suggest(name, [...this.visibleNames(), ...Object.keys(INTRINSICS), ...SPECIAL, ...Object.keys(IMPORTS)]);
    this.err(`unknown name '${name}'`, span, s ? `did you mean '${s}'?` : undefined);
  }

  /** Going into a loop's body: its label, if it has one, is what 'break label' and 'continue label' name. */
  enterLoop(s) {
    if (!s.label) return this.loops.push({ label: null });
    const text = `label ${s.label}: a ${s.kind === 'While' ? 'while' : 'for'} loop`;
    if (this.loops.some((l) => l.label === s.label)) {
      this.err(`this loop is inside another loop called '${s.label}'`, s.labelSpan, 'give it a name of its own, so break and continue say which they mean');
    }
    this.hover(s.labelSpan, () => text, s.labelSpan);
    this.loops.push({ label: s.label, span: s.labelSpan, text });
  }

  /** The enum with a variant called `name`, for hints when the 'Enum.' prefix is missing. */
  variantOwner(name) {
    return [...this.top.values()].find((E) => E.kind === 'enum' && E.decl.variants.some((v) => v.name === name)) ?? null;
  }

  exprInner(e, want) {
    switch (e.kind) {
      case 'Int':
        return 'int';
      case 'Float':
        return 'float';
      case 'Bool':
        return 'bool';
      case 'Str':
        return 'str';
      case 'FStr':
        return this.fstring(e);
      case 'Placeholder':
        return e.type;
      case 'Tuple':
        return this.tupleLit(e, want);
      case 'Ident': {
        const sym = this.lookup(e.name);
        e.sym = sym;
        if (!sym) {
          this.unknownName(e.name, e.span);
          return 'error';
        }
        if (!e.name.includes('#')) this.hover(e.span, () => this.symText(sym), this.defOf(sym), this.valueOf(sym));
        if (e.lambda && sym.kind === 'func') {
          // fn(...) { ... } written here: its tip is on 'fn', and it can't see the locals around it
          this.hover(e.span, () => this.fnLine(sym));
          if (this.fn && !this.siteLocals.has(e.name)) {
            const seen = new Set();
            for (const scope of this.scopes) for (const [k, v] of scope) if (v.kind === 'local' && !k.includes('#')) seen.add(k);
            this.siteLocals.set(e.name, seen);
          }
        }
        if (sym.generic) {
          const what = sym.kind === 'func' ? 'function' : sym.kind;
          this.err(`'${sym.name}' is a generic ${what}, so it can't be used as a value`, e.span,
            sym.kind === 'func' ? `call it, or wrap one use of it in a plain function` : `make a value of it, like ${sym.name}${sym.kind === 'enum' ? `.${sym.decl.variants[0]?.name}` : '(...)'}`);
          return 'error';
        }
        switch (sym.kind) {
          case 'local':
            return sym.type;
          case 'const':
            this.resolveConst(sym);
            return sym.type;
          case 'global':
            if (this.fn) this.fn.globals.add(sym);
            else {
              this.err(`global variable '${sym.name}' can't be used in a constant expression`, e.span);
              return 'error';
            }
            return sym.type;
          case 'array':
            return this.arraySlice(e, sym);
          case 'func':
            return this.fnValue(e, sym);
          case 'struct':
            this.err(`'${sym.name}' is a struct type; create a value like ${sym.name}(${sym.fields.map((f) => f.name).join(', ')})`, e.span);
            return 'error';
          case 'enum':
            this.err(`'${sym.name}' is an enum type; make a value with one of its variants, like ${sym.variants[0] ? variantSketch(sym.variants[0], false, sym.name) : `${sym.name}.Variant`}`, e.span);
            return 'error';
        }
        return 'error';
      }
      case 'Match':
        return this.match(e, true, want);
      case 'Unary': {
        const t = this.expr(e.operand);
        if (t === 'error') return t;
        if (isVector(t)) {
          if ((e.op === '-' && !isMask(t)) || (e.op === '!' && isMask(t)) || (e.op === '~' && t === 'i32x4')) return t;
          const hint = e.op === '!' ? "'!' flips the lanes of a mask (boolx4 or boolx2)" : e.op === '~' ? "'~' works on i32x4" : undefined;
          this.err(`can't apply '${e.op}' to ${t}`, e.span, hint);
          return 'error';
        }
        if (e.op === '-' && isAggregate(t)) {
          const neg = t.operators?.find((o) => o.op === '-' && o.unary && !o.bad);
          if (neg) {
            if (!this.fn) {
              this.err(`operators defined in an impl can't be used in constant expressions`, e.span);
              return 'error';
            }
            this.fn.calls.add(neg);
            e.opMethod = { sym: neg };
            return neg.ret;
          }
        }
        if (e.op === '-' && (t === 'int' || t === 'float' || numericKind(t))) return t;
        if (e.op === '!' && t === 'bool') return t;
        if (e.op === '~' && t === 'int') return t;
        const hint = e.op === '!' && t === 'int' ? "for ints use '~' (bitwise not) or compare with '== 0'" : undefined;
        this.err(`can't apply '${e.op}' to ${t}`, e.span, hint);
        return 'error';
      }
      case 'Binary': {
        const lt = this.expr(e.left);
        const rt = this.expr(e.right, EQUALITY.has(e.op) && isAggregate(lt) ? lt : null);
        return this.binaryType(e, lt, rt);
      }
      case 'Cast': {
        const from = this.expr(e.expr);
        const to = this.valueType(e.to);
        if (from === 'error' || to === 'error') return 'error';
        if (isVector(from) || isVector(to)) {
          if (isVector(from) && isVector(to) && laneCount(from) === laneCount(to)) return to;
          let hint;
          if (isVector(to) && from === laneType(to)) hint = `put it in all ${inWords(laneCount(to))} lanes with ${to}(x), or build one from ${inWords(laneCount(to))} values`;
          else if (isVector(from) && to === laneType(from)) hint = `read one lane with ${laneNames(from).map((n) => `v.${n}`).join(', ')}`;
          else if (isVector(from) && isVector(to)) hint = `${from} has ${laneCount(from)} lanes and ${to} has ${laneCount(to)}; read the lanes and build ${article(to)} from them`;
          this.err(`can't convert ${from} to ${to}`, e.span, hint);
          return 'error';
        }
        if (isEnum(from) && to === 'int') {
          if (isPlainEnum(from)) return 'int'; // its tag: 0 for the first variant, 1 for the next...
          this.err(`can't convert ${from} to int, because its variants carry fields`, e.span, 'only enums whose variants have no fields convert to int; match on it instead');
          return 'error';
        }
        if (isFnType(from) || isFnType(to)) {
          this.err(`can't convert ${from} to ${to}`, e.span, 'a function value can be called, passed around, and compared with == and !=');
          return 'error';
        }
        if (from === 'str' || to === 'str' || from === 'void' || isAggregate(from) || isAggregate(to)) {
          this.err(`can't convert ${from} to ${to}`, e.span, isEnum(to) ? `make ${article(to)} with one of its variants, like ${to}.${to.variants[0]?.name}` : undefined);
          return 'error';
        }
        return to;
      }
      case 'Ternary': {
        this.cond(e.cond, 'conditional');
        const a = this.expr(e.then, want);
        const b = this.expr(e.else, want ?? (isAggregate(a) ? a : null));
        if (a === 'error' || b === 'error') return 'error';
        const t = this.unify(e.then, a, e.else, b);
        if (!t || t === 'void') {
          this.err(`both sides of '? :' must have the same type, found ${a} and ${b}`, e.span);
          return 'error';
        }
        return t;
      }
      case 'Call':
        return this.call(e, want);
      case 'CallValue': {
        const t = this.expr(e.fnExpr);
        if (t === 'error') {
          e.args.forEach((a) => this.expr(a));
          return 'error';
        }
        if (!isFnType(t)) {
          e.args.forEach((a) => this.expr(a));
          this.err(`${t} values can't be called`, e.fnExpr.span, 'only functions and function values can be called');
          return 'error';
        }
        return this.callValue(e, e.fnExpr, t);
      }
      case 'MethodCall':
        return this.methodCall(e, want);
      case 'Field': {
        if (e.target.kind === 'Ident' && !this.lookupLocal(e.target.name)) {
          const E = this.top.get(e.target.name);
          if (E && E.generic && E.kind === 'enum') return this.genericUnit(e, E, want);
          if (e.target.typeArgs && E && (E.kind === 'struct' || E.kind === 'enum') && !this.typeArgCount(E, e.target)) return 'error';
          if (E && E.kind === 'enum' && !E.methods.has(e.name)) return this.unitVariant(e, E);
          const m = E && (E.kind === 'struct' || E.kind === 'enum') ? E.methods.get(e.name) : null;
          if (m) {
            const ps = m.params.map((p) => (p.name === 'self' ? `v: ${E.name}` : `${p.name}: ${p.type}`));
            const args = m.params.map((p) => p.name).filter((n) => n !== 'self');
            const call = m.selfMode ? `v.${e.name}(${args.join(', ')})` : `${E.name}.${e.name}(${args.join(', ')})`;
            this.err(`methods can't be used as values`, e.span,
              `wrap it in a function: fn ${e.name}_of(${ps.join(', ')})${m.ret === 'void' ? '' : ` -> ${m.ret}`} { ${m.ret === 'void' ? '' : 'return '}${call}; }`);
            return 'error';
          }
        }
        const t = this.expr(e.target);
        if (t === 'error') return t;
        if (isVector(t)) {
          const names = laneNames(t);
          const lane = names.indexOf(e.name);
          if (lane < 0) {
            this.err(`${t} has no lane '${e.name}'`, e.nameSpan, `its lanes are ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
            return 'error';
          }
          e.lane = lane;
          this.hover(e.nameSpan, () => `lane ${e.name}: ${laneType(t)}    (of ${t})`, null, laneType(t));
          return laneType(t);
        }
        if (isEnum(t)) {
          const v = t.variants.find((x) => x.fields.some((f) => f.name === e.name));
          this.err(`${t} values don't have fields`, e.nameSpan,
            v ? `match on it to read its fields: match ${describeTarget(e.target)} { ${variantSketch(v, true)} => ..., _ => ... }` : undefined);
          return 'error';
        }
        if (!isStruct(t)) {
          this.err(`${t} values don't have fields`, e.nameSpan, isSlice(t) && e.name === 'len' ? 'its length is len(...)' : undefined);
          return 'error';
        }
        const i = t.fields.findIndex((f) => f.name === e.name);
        if (i < 0 && t.tuple) {
          const n = t.fields.length;
          this.err(`this tuple has no element ${e.name}`, e.nameSpan, `it has ${n}: ${t.fields.map((f) => `.${f.name}`).join(', ')}`);
          return 'error';
        }
        if (i < 0) {
          const names = t.fields.map((f) => f.name);
          const s = suggest(e.name, names);
          this.err(`struct '${t.name}' has no field '${e.name}'`, e.nameSpan, s ? `did you mean '${s}'?` : `its fields are: ${names.join(', ')}`);
          return 'error';
        }
        e.fieldIndex = i;
        if (!(e.target.kind === 'Ident' && e.target.name.includes('#'))) {
          this.hover(e.nameSpan, () => (t.tuple ? `element ${e.name}: ${t.fields[i].type}    (of ${t})` : `field ${t.name}.${e.name}: ${t.fields[i].type}`), this.fieldDef(t, i), t.fields[i].type);
        }
        return t.fields[i].type;
      }
      case 'Index': {
        const idxType = this.expr(e.index);
        if (idxType !== 'int' && idxType !== 'error') {
          this.err(`array index must be an int, found ${idxType}`, e.index.span, idxType === 'float' ? "convert with 'as int'" : undefined);
        }
        const sym = e.target.kind === 'Ident' ? this.lookup(e.target.name) : null;
        if (sym && sym.kind === 'array') {
          this.hover(e.target.span, () => this.symText(sym), this.defOf(sym));
          e.sym = sym;
          e.indexKind = 'array';
          if (this.fn) {
            this.fn.arrays.add(sym);
            this.fn.imports.add('__trap');
          } else {
            this.err('arrays can\'t be read in constant expressions', e.span);
            return 'error';
          }
          return sym.elem;
        }
        const t = this.expr(e.target);
        if (t === 'error') return t;
        if (isSlice(t)) {
          e.indexKind = 'slice';
          if (this.fn) this.fn.imports.add('__trap_bounds');
          return t.elem;
        }
        if (isVector(t)) {
          this.err(`can't index into ${article(t)}`, e.target.span, `read a lane with ${laneNames(t).map((n) => `v.${n}`).join(', ')}`);
          return 'error';
        }
        if (t === 'str') {
          e.indexKind = 'str';
          if (this.fn) this.fn.imports.add('__trap');
          return 'int';
        }
        this.err(isStruct(t) ? `can't index into ${article(t)}; use a field like value.${t.fields[0]?.name}` : `can't index into a value of type ${t}`, e.target.span);
        return 'error';
      }
      case 'Slice': {
        for (const b of [e.lo, e.hi]) {
          if (!b) continue;
          const bt = this.expr(b);
          if (bt !== 'int' && bt !== 'error') this.err(`slice bounds must be ints, found ${bt}`, b.span, bt === 'float' ? "convert with 'as int'" : undefined);
        }
        const t = this.expr(e.target);
        if (t === 'error') return t;
        if (!isSlice(t)) {
          this.err(t === 'str' ? "strings can't be sliced" : `can't slice ${article(t)}`, e.target.span, t === 'str' ? 'read one byte with s[i]' : 'only arrays and slices can be sliced');
          return 'error';
        }
        // Bounds known at compile time are checked now.
        const lo = e.lo ? e.lo.constValue : 0;
        const hi = e.hi ? (e.hi.constValue === undefined ? undefined : e.hi.constValue + (e.inclusive ? 1 : 0)) : undefined;
        const size = e.target.arrayRef?.size;
        if (lo !== undefined && lo < 0) this.err(`a slice can't start before 0 (it starts at ${lo})`, e.lo.span);
        else if (lo !== undefined && hi !== undefined && lo > hi) this.err(`this slice ends (at ${hi}) before it starts (at ${lo})`, e.span);
        else if (hi !== undefined && size !== undefined && hi > size) this.err(`'${e.target.arrayRef.name}' has ${size} elements, so a slice of it can't end at ${hi}`, e.hi.span);
        if (this.fn) this.fn.imports.add('__trap_bounds');
        return t;
      }
      case 'ArrayLit':
        this.err('array literals can only initialize top-level arrays', e.span, "declare it at top level: let values = [1, 2, 3];");
        return 'error';
    }
    throw new Error(`unknown expression ${e.kind}`);
  }

  binaryType(e, lt, rt) {
    const op = e.op;
    if (lt === 'error' || rt === 'error') return 'error';
    const bad = (hint, fix) => {
      this.err(`can't apply '${op}' to ${lt} and ${rt}`, e.opSpan ?? e.span, hint, fix);
      return 'error';
    };
    if (isAggregate(lt) || isAggregate(rt)) {
      const u = this.userOperator(e, lt, rt);
      if (u) {
        if (!this.fn) {
          this.err(`operators defined in an impl can't be used in constant expressions`, e.opSpan ?? e.span);
          return 'error';
        }
        this.fn.calls.add(u.sym);
        e.opMethod = u;
        if (e.left.kind !== 'Placeholder') this.hover(e.opSpan, () => this.fnText(u.sym), this.defOf(u.sym)); // not for '+='
        return u.negate || u.swap ? 'bool' : u.sym.ret;
      }
      return this.structBinary(e, lt, rt, bad);
    }
    if (isVector(lt) || isVector(rt)) return this.vectorBinary(e, lt, rt, bad);
    if (op === '&&' || op === '||') {
      if (lt === 'bool' && rt === 'bool') return 'bool';
      return bad(`'${op}' works on bools; compare ints explicitly, e.g. x != 0`);
    }
    if (ARITH.has(op) || COMPARE.has(op)) {
      const t = this.unify(e.left, lt, e.right, rt);
      if (t !== 'int' && t !== 'float') {
        if ((lt === 'int' && rt === 'float') || (lt === 'float' && rt === 'int')) {
          // the usual intent: do it in floats
          return bad(`Kiln never converts silently; write 'x as float' or 'x as int'`, castFix(lt === 'int' ? e.left : e.right, 'float'));
        }
        return bad();
      }
      if (t === 'int' && (op === '/' || op === '%')) {
        const d = e.right.constValue;
        if (d === 0) {
          this.err('division by zero', e.right.span);
          return 'error';
        }
        if (d === undefined) {
          e.checkZero = true;
          if (this.fn) this.fn.imports.add('__trap');
        }
      }
      return COMPARE.has(op) ? 'bool' : t;
    }
    if (EQUALITY.has(op)) {
      const t = this.unify(e.left, lt, e.right, rt);
      if (!t) return bad();
      if (t === 'str') return bad('strings can\'t be compared; compare characters with s[i] instead');
      if (t === 'void') return bad();
      return 'bool';
    }
    if (BITWISE.has(op)) {
      if (lt === 'int' && rt === 'int') return 'int';
      if (lt === 'bool' && rt === 'bool') return 'bool';
      return bad(`'${op}' works on two ints or two bools`);
    }
    if (SHIFT.has(op)) {
      if (lt === 'int' && rt === 'int') return 'int';
      return bad('shifts work on ints');
    }
    throw new Error(`unknown operator ${op}`);
  }

  // Vectors work lane by lane, with another vector of the same type or with a
  // scalar of the lane type, which fills all four lanes (e.splatSide).
  vectorBinary(e, lt, rt, bad) {
    const op = e.op;
    const V = isVector(lt) ? lt : rt;
    const lane = laneType(V);
    if (SHIFT.has(op)) {
      if (lt !== 'i32x4') return bad(V === 'i32x4' ? undefined : 'shifts work on i32x4');
      if (rt !== 'int') return bad(isVector(rt) ? 'every lane is shifted by the same amount, so the right side must be an int' : undefined);
      return V;
    }
    for (const [side, t] of [['left', lt], ['right', rt]]) {
      if (t === V) continue;
      if (isVector(t)) return bad(`both sides must be the same kind of vector; convert with 'as ${V}'`);
      if (t !== lane) {
        if (lane === 'float' && t === 'int' && this.coercible(e[side])) this.toFloat(e[side]);
        else return bad(`${article(V)} can be combined with another ${V} or with ${article(lane)} (which fills all ${inWords(laneCount(V))} lanes), not ${article(t)}`);
      }
      e.splatSide = side;
    }
    if (op === '&&' || op === '||') return bad(isMask(V) ? `use '${op[0]}' to combine masks lane by lane` : undefined);
    if (ARITH.has(op)) {
      if (isMask(V)) return bad();
      if (V === 'i32x4' && (op === '/' || op === '%')) {
        return bad("WebAssembly SIMD can't divide integer lanes; convert with 'as f32x4' first, or divide one lane at a time");
      }
      return V;
    }
    if (COMPARE.has(op)) return isMask(V) ? bad() : maskOf(V);
    if (EQUALITY.has(op)) return maskOf(V);
    if (BITWISE.has(op)) return lane === 'float' ? bad(`'${op}' works on i32x4 and on masks`) : V;
    throw new Error(`unknown operator ${op}`);
  }

  // Structs whose leaves are all floats (or all ints) get component-wise
  // arithmetic, with another value of the same struct or with a scalar.
  structBinary(e, lt, rt, bad) {
    const op = e.op;
    if (EQUALITY.has(op)) {
      if (lt === rt && holdsSlice(lt)) return bad(isSlice(lt) ? 'slices have no ==; compare their lengths and elements' : `${lt} holds a slice, and slices have no ==`);
      return lt === rt ? 'bool' : bad();
    }
    if (isEnum(lt) || isEnum(rt)) {
      const E = isEnum(lt) ? lt : rt;
      return bad(COMPARE.has(op) ? `define it: impl ${E} { fn <(self, o: ${E}) -> bool { ... } } gives < > <= >=` : `enums only have == and != built in; match on them to work with their fields`);
    }
    const S0 = isStruct(lt) ? lt : rt;
    if (isTuple(lt) || isTuple(rt)) {
      const T = isTuple(lt) ? lt : rt;
      return bad(EQUALITY.has(op) ? undefined : `tuples have no '${op}' built in; work on their elements, like (${T.fields.map((f) => `a.${f.name} ${op} b.${f.name}`).join(', ')})`);
    }
    if (!ARITH.has(op)) return bad(COMPARE.has(op) ? `define it: impl ${S0} { fn <(self, o: ${S0}) -> bool { ... } } gives < > <= >=` : `'${op}' doesn't work on structs`);
    const S = isStruct(lt) ? lt : rt;
    const kind = numericKind(S);
    if (!kind) {
      const why = holdsEnum(S) ? `${S} holds an enum, and adding or scaling enum values isn't defined` : `built-in arithmetic only covers structs whose fields are all floats or all ints`;
      return bad(`${why}; define it: impl ${S} { fn ${op}(self, o: ${S}) -> ${S} { ... } }`);
    }
    if (isStruct(lt) && isStruct(rt)) {
      if (lt !== rt) return bad();
    } else {
      const [scalar, st] = isStruct(lt) ? [e.right, rt] : [e.left, lt];
      const lane = isVector(kind) ? laneType(kind) : null;
      if (st !== kind) {
        if ((kind === 'float' || lane === 'float') && st === 'int' && this.coercible(scalar)) this.toFloat(scalar);
        else if (st !== lane) return bad(`${article(S)} can be combined with ${article(kind)}${lane ? ` or ${article(lane)}` : ''}, not ${article(st)}`);
      }
    }
    if (kind === 'i32x4' && (op === '/' || op === '%')) {
      return bad("WebAssembly SIMD can't divide integer lanes; convert the fields with 'as f32x4' first");
    }
    if (kind === 'int' && (op === '/' || op === '%')) {
      e.checkZero = true;
      if (this.fn) this.fn.imports.add('__trap');
    }
    e.structOp = true;
    return S;
  }

  // Integer literals (and untyped integer constants) adapt to float contexts:
  // `x * 2` works when x is a float. Everything else needs an explicit `as`.
  coercible(e) {
    switch (e.kind) {
      case 'Int':
        return true;
      case 'Ident':
        return e.sym?.kind === 'const' && e.sym.untyped;
      case 'Unary':
        return e.op === '-' && this.coercible(e.operand);
      case 'Binary':
        return (e.op === '+' || e.op === '-' || e.op === '*') && this.coercible(e.left) && this.coercible(e.right);
    }
    return false;
  }

  floatValue(e) {
    switch (e.kind) {
      case 'Int':
        return e.raw ?? e.value;
      case 'Ident':
        return e.sym.value;
      case 'Unary':
        return -this.floatValue(e.operand);
      case 'Binary': {
        const a = this.floatValue(e.left);
        const b = this.floatValue(e.right);
        return e.op === '+' ? a + b : e.op === '-' ? a - b : a * b;
      }
    }
    throw new Error('not coercible');
  }

  toFloat(e) {
    const v = this.floatValue(e);
    for (const k of Object.keys(e)) if (k !== 'span') delete e[k];
    Object.assign(e, { kind: 'Float', value: v, type: 'float', constValue: v });
  }

  unify(a, ta, b, tb) {
    if (ta === tb) return ta;
    if (ta === 'float' && tb === 'int' && this.coercible(b)) {
      this.toFloat(b);
      return 'float';
    }
    if (ta === 'int' && tb === 'float' && this.coercible(a)) {
      this.toFloat(a);
      return 'float';
    }
    return null;
  }

  coerce(e, t, want, ctx) {
    if (t === 'error' || want === 'error' || t === want) return want;
    if (want === 'float' && t === 'int' && this.coercible(e)) {
      this.toFloat(e);
      return want;
    }
    let hint;
    let fix;
    if ((t === 'int' && want === 'float') || (t === 'float' && want === 'int')) {
      hint = `convert it with 'as ${want}'`;
      fix = castFix(e, want);
    }
    if (t === 'void') {
      this.err(`${ctx}: expected ${want}, but this expression has no value`, e.span);
    } else {
      this.err(`${ctx}: expected ${want}, found ${t}`, e.span, hint, fix);
    }
    return want;
  }

  /** (a, b): a tuple. From here on it is a constructor call, as for a struct. */
  tupleLit(e, want) {
    const wanted = isTuple(want) && want.fields.length === e.args.length ? want.fields.map((f) => f.type) : [];
    const types = e.args.map((a, i) => this.expr(a, wanted[i] ?? null));
    let bad = false;
    types.forEach((t, i) => {
      if (t === 'void') {
        this.err('this has no value, so it can\'t go in a tuple', e.args[i].span);
        bad = true;
      } else if (t === 'int' && wanted[i] === 'float' && this.coercible(e.args[i])) {
        this.toFloat(e.args[i]);
        types[i] = 'float';
      }
    });
    if (bad || types.includes('error')) return 'error';
    const T = this.tupleOf(types);
    e.kind = 'Call';
    e.callee = T.name;
    e.ctor = T;
    return T;
  }

  // ------------------------------------------------------------------ calls

  /** Report a call with the wrong number of arguments; true if the number is right. */
  argCount(e, n, sigText) {
    const m = e.args.length;
    if (m === n) return true;
    this.err(`'${e.callee}' takes ${n} argument${n === 1 ? '' : 's'} but ${m} ${m === 1 ? 'was' : 'were'} given`, e.span, `signature: ${sigText}`);
    return false;
  }

  /** Box(5): a generic struct's types come from its fields' values, or the type wanted. */
  genericCtor(e, G, want) {
    const types = e.args.map((a) => this.expr(a));
    const fields = G.decl.fields;
    const sig = signatureText(G.name, fields.map((f) => `${f.name}: ${typeText(f.type)}`), typeText(selfTypeNode(G)));
    if (!this.argCount(e, fields.length, sig)) return 'error';
    const args = e.typeArgs ? this.explicitTypeArgs(G, e.typeArgs, e.calleeSpan)
      : want?.template === G ? want.typeArgs
      : this.inferTypes(G.typeParams, fields.map((f) => f.type), e.args, types, want, selfTypeNode(G), e.calleeSpan, `this ${G.name}`);
    if (!args) return 'error';
    const inst = this.instance(G, args, e.calleeSpan);
    if (inst === 'error' || inst.state !== 'done') return 'error';
    this.checkArgs(e, inst.fields.map((f) => f.type), sig, types);
    e.ctor = inst;
    this.hover(e.calleeSpan, () => this.typeDef(inst), this.defOf(inst), inst);
    return inst;
  }

  /** first(xs): a call of a generic function, made for the types of its arguments. */
  genericCall(e, G, want) {
    if (!this.fn) {
      e.args.forEach((a) => this.expr(a));
      this.err(`functions can't be called in constant expressions`, e.span);
      return 'error';
    }
    const types = e.args.map((a) => this.expr(a));
    const d = G.decl;
    const sig = signatureText(`${G.name}<${G.typeParams.join(', ')}>`, d.params.map((p) => `${p.name}: ${typeText(p.type)}`), d.ret ? typeText(d.ret) : 'void');
    if (!this.argCount(e, d.params.length, sig)) return 'error';
    const args = e.typeArgs ? this.explicitTypeArgs(G, e.typeArgs, e.calleeSpan)
      : this.inferTypes(G.typeParams, d.params.map((p) => p.type), e.args, types, want, d.ret, e.calleeSpan, `this call of '${G.name}'`);
    if (!args || args.includes('error')) return 'error';
    const inst = this.fnInstance(G, args, e.calleeSpan);
    if (!inst) return 'error';
    this.checkArgs(e, inst.params.map((p) => p.type), sig, types);
    this.fn.calls.add(inst);
    e.sym = inst;
    this.hover(e.calleeSpan, () => this.fnText(inst), this.defOf(inst), inst.ret);
    return inst.ret;
  }

  /** Option.Some(5), Stack.new(): a variant or method without self of a generic enum or struct. */
  genericStatic(e, G, want) {
    const r = e.receiver;
    const bail = () => {
      e.args.forEach((a) => this.expr(a));
      return 'error';
    };
    const v = G.kind === 'enum' ? G.decl.variants.find((x) => x.name === e.name) : null;
    const entry = v ? null : G.implMethods.get(e.name);
    e.callee = `${G.name}.${e.name}`;
    if (!v && !entry) {
      const names = [...(G.kind === 'enum' ? G.decl.variants.map((x) => x.name) : []), ...G.implMethods.keys()];
      const s = suggest(e.name, names);
      this.err(`${G.name} has no ${G.kind === 'enum' ? 'variant or ' : ''}method '${e.name}'`, e.nameSpan,
        s ? `did you mean '${s}'?` : names.length ? `it has: ${names.join(', ')}` : undefined);
      return bail();
    }
    if (entry?.m.self) {
      this.err(`'${e.callee}' works on a value; call it like value.${e.name}(...)`, e.nameSpan);
      return bail();
    }
    if (entry && !this.fn) {
      this.err(`methods can't be called in constant expressions`, e.span);
      return bail();
    }
    if (v && !v.fields.length) {
      e.args.forEach((a) => this.expr(a));
      this.err(`${e.callee} has no fields`, e.span, `write it without parentheses: ${e.callee}`);
      return 'error';
    }
    const types = e.args.map((a) => this.expr(a));
    let args;
    if (r.typeArgs) {
      args = this.explicitTypeArgs(G, r.typeArgs, r.span);
    } else if (want?.template === G) {
      // let o: Option<float> = Option.Some(1): the 1 becomes 1.0
      args = want.typeArgs;
    } else if (v) {
      const sig = signatureText(e.callee, v.fields.map((f) => (f.unnamed ? typeText(f.type) : `${f.name}: ${typeText(f.type)}`)), typeText(selfTypeNode(G)));
      if (!this.argCount(e, v.fields.length, sig)) return 'error';
      args = this.inferTypes(G.typeParams, v.fields.map((f) => f.type), e.args, types, want, selfTypeNode(G), r.span, `this ${G.name}`);
    } else {
      const { m, order } = entry;
      const sig = signatureText(e.callee, m.params.map((p) => `${p.name}: ${typeText(p.type)}`), m.ret ? typeText(m.ret) : 'void');
      if (!this.argCount(e, m.params.length, sig)) return 'error';
      args = this.inferTypes(order, m.params.map((p) => p.type), e.args, types, want, m.ret, r.span, `this call of '${e.callee}'`);
    }
    if (!args) return 'error';
    const inst = this.instance(G, args, r.span);
    if (inst === 'error' || inst.state !== 'done') return 'error';
    this.qualifierHover(r, inst);
    if (v) return this.variantCtor(e, inst, inst.variants.find((x) => x.name === v.name), types);
    const m = inst.methods.get(e.name);
    e.callee = `${inst.name}.${e.name}`;
    this.checkArgs(e, m.params.map((p) => p.type), this.methodSignature(m), types);
    this.fn.calls.add(m);
    e.method = m;
    e.isStatic = true;
    this.hover(e.nameSpan, () => this.fnText(m), this.defOf(m), m.ret);
    return m.ret;
  }

  /** Option.None: which Option comes from the types given, or the type wanted. */
  genericUnit(e, G, want) {
    const v = G.decl.variants.find((x) => x.name === e.name);
    if (!v) {
      if (G.implMethods.has(e.name)) {
        this.err(`'${G.name}.${e.name}' is a method`, e.nameSpan, `call it: ${G.name}.${e.name}(...)`);
        return 'error';
      }
      const names = G.decl.variants.map((x) => x.name);
      const s = suggest(e.name, names);
      this.err(`enum '${G.name}' has no variant '${e.name}'`, e.nameSpan, s ? `did you mean '${s}'?` : `its variants are: ${names.join(', ')}`);
      return 'error';
    }
    let args = null;
    if (e.target.typeArgs) {
      args = this.explicitTypeArgs(G, e.target.typeArgs, e.target.span);
      if (!args) return 'error';
    } else if (isEnum(want) && want.template === G) {
      args = want.typeArgs;
    } else if (v.fields.length) {
      this.err(`${G.name}.${v.name} needs its fields`, e.span, `like ${G.name}.${v.name}(${v.fields.map((f) => (f.unnamed ? '...' : f.name)).join(', ')})`);
      return 'error';
    } else {
      const ex = `${G.name}<${G.typeParams.map(() => 'int').join(', ')}>`;
      this.err(`can't tell which ${G.name} this is`, e.span, `name its types, like ${ex}.${v.name}, or give the variable a type: let x: ${ex} = ${G.name}.${v.name};`);
      return 'error';
    }
    const inst = this.instance(G, args, e.span);
    if (inst === 'error' || inst.state !== 'done') return 'error';
    return this.unitVariant(e, inst);
  }

  call(e, want = null) {
    const name = e.callee;
    const local = this.lookupLocal(name);
    const sym = this.top.get(name);
    if (local || (sym && (sym.kind === 'global' || sym.kind === 'const'))) {
      // a variable or constant holding a function
      const callee = { kind: 'Ident', name, span: e.calleeSpan };
      const t = this.expr(callee);
      if (isFnType(t)) return this.callValue(e, callee, t);
      e.args.forEach((a) => this.expr(a));
      if (t !== 'error') this.err(local ? `'${name}' is a variable, not a function` : `'${name}' is not a function`, e.calleeSpan);
      return 'error';
    }
    if (isVector(name)) return this.vectorCtor(e, name);
    if (sym && sym.generic && sym.kind === 'struct') return this.genericCtor(e, sym, want);
    if (sym && sym.generic && sym.kind === 'func') return this.genericCall(e, sym, want);
    if (e.typeArgs && sym && (sym.kind === 'func' || sym.kind === 'struct')) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'${name}' takes no type arguments`, e.calleeSpan, `call it as ${name}(...)`);
      return 'error';
    }
    if (sym && sym.kind === 'struct') {
      this.checkArgs(e, sym.fields.map((f) => f.type), signatureText(name, sym.fields.map((f) => `${f.name}: ${f.type}`), name));
      e.ctor = sym;
      this.hover(e.calleeSpan, () => this.typeDef(sym), this.defOf(sym), sym);
      return sym;
    }
    if (sym && sym.kind === 'enum') {
      e.args.forEach((a) => this.expr(a));
      const v = sym.variants.find((x) => x.fields.length) ?? sym.variants[0];
      this.err(`'${name}' is an enum; make a value with one of its variants`, e.calleeSpan, v ? `e.g. ${variantSketch(v, false, name)}` : undefined);
      return 'error';
    }
    if (sym) {
      if (sym.kind !== 'func') {
        e.args.forEach((a) => this.expr(a));
        this.err(`'${name}' is not a function`, e.calleeSpan);
        return 'error';
      }
      if (!this.fn) {
        this.err(`functions can't be called in constant expressions`, e.span);
        return 'error';
      }
      this.checkArgs(e, sym.params.map((p) => p.type), signatureText(sym.decl.anonymous ? 'fn' : name, sym.params.map((p) => `${p.name}: ${p.type}`), sym.ret));
      this.fn.calls.add(sym);
      e.sym = sym;
      this.hover(e.calleeSpan, () => this.fnText(sym), this.defOf(sym), sym.ret);
      return sym.ret;
    }
    if (name === 'sprite') return this.spriteCall(e);
    if (name === 'tune') return this.tuneCall(e);
    if (name === 'tilemap') return this.mapCall(e);
    if (name === 'print' || name === 'select' || name === 'len') {
      const t = name === 'print' ? this.printCall(e) : name === 'select' ? this.selectCall(e) : this.lenCall(e);
      if (t !== 'error') {
        const args = e.args.map((a) => (e.lenOf && a.kind === 'Ident' ? `[${e.lenOf.elem}; ${e.lenOf.size}]` : `${a.type}`));
        this.hover(e.calleeSpan, () => `fn ${signatureText(name, args, t)}    (built in)`, null, t);
      }
      return t;
    }
    // "__" intrinsics are the prelude's, like "__" imports
    if (name in INTRINSICS && (!name.startsWith('__') || this.origin === 'prelude')) return this.intrinsicCall(e, INTRINSICS[name]);
    // "__" imports are internal: only the prelude may call them directly.
    if (name in IMPORTS && (!name.startsWith('__') || this.origin === 'prelude')) {
      const sig = IMPORTS[name];
      if (!this.fn && !(name in FOLDABLE)) {
        this.err(`'${name}' can't be used in a constant expression`, e.span);
        return 'error';
      }
      this.checkArgs(e, sig.params, signatureText(name, sig.params, sig.ret));
      this.hover(e.calleeSpan, () => `fn ${signatureText(name, sig.params, sig.ret)}    (built in)`, null, sig.ret);
      if (this.fn) this.fn.imports.add(name);
      if (name === 'key_down' && this.fn) {
        // which keys the program reads, so a page can offer buttons for them on touch screens
        const code = e.args[0]?.constValue;
        if (typeof code === 'number') (this.fn.keys ??= new Set()).add(code);
        else this.fn.anyKey = true;
      }
      e.builtin = 'import';
      return sig.ret;
    }
    e.args.forEach((a) => this.expr(a));
    const owner = this.structs.find((st) => st.methods.has(name));
    if (owner) {
      this.err(`unknown function '${name}'`, e.calleeSpan, `'${name}' is a method of ${owner.name}; call it on a value: value.${name}(...)`);
      return 'error';
    }
    const E = this.variantOwner(name);
    if (E) {
      this.err(`unknown function '${name}'`, e.calleeSpan, `'${name}' is a variant of ${E.name}; write ${E.name}.${name}(...)`,
        { title: `Change to '${E.name}.${name}'`, edits: [{ start: e.calleeSpan.start, end: e.calleeSpan.end, old: name, find: true, text: `${E.name}.${name}` }] });
      return 'error';
    }
    const s = suggest(name, [...this.top.keys(), ...Object.keys(INTRINSICS), ...SPECIAL, ...Object.keys(IMPORTS)]);
    this.err(`unknown function '${name}'`, e.calleeSpan, s ? `did you mean '${s}'?` : undefined);
    return 'error';
  }

  /**
   * Call a function value: `fnExpr` gives it and `t` is its type. A value the
   * checker knows (a constant naming a function) becomes a plain call.
   */
  callValue(e, fnExpr, t) {
    const sig = this.fnSigs.get(t);
    e.callee = calleeText(fnExpr);
    if (!this.fn) {
      e.args.forEach((a) => this.expr(a));
      this.err(`functions can't be called in constant expressions`, e.span);
      return 'error';
    }
    this.checkArgs(e, sig.params, t);
    const known = fnExpr.constValue?.fnRef;
    if (known) {
      e.sym = known;
      this.fn.calls.add(known);
      return sig.ret;
    }
    e.fnExpr = fnExpr;
    e.callSig = sig;
    this.fn.imports.add('__trap');
    return sig.ret;
  }

  /** Enum.Variant(fields...): a value of the enum. */
  variantCtor(e, E, v, types = null) {
    e.callee = `${E.name}.${v.name}`;
    if (!v.fields.length) {
      if (!types) e.args.forEach((a) => this.expr(a));
      this.err(`${e.callee} has no fields`, e.span, `write it without parentheses: ${e.callee}`);
      return 'error';
    }
    this.checkArgs(e, v.fields.map((f) => f.type), signatureText(e.callee, v.fields.map((f) => (f.unnamed ? `${f.type}` : `${f.name}: ${f.type}`)), E.name), types);
    e.variant = { E, v };
    this.hover(e.nameSpan, () => `${E.name}.${this.variantShape(v)}`, this.variantDef(E, v.name), E);
    this.qualifierHover(e.receiver, E);
    return E;
  }

  /** The 'Shape' in Shape.Circle(...): the enum. */
  qualifierHover(q, E) {
    if (q?.kind !== 'Ident') return;
    this.hover({ ...q.span, end: q.span.start + q.name.length }, () => this.typeDef(E), this.defOf(E));
  }

  /** Enum.Variant for a variant without fields. */
  unitVariant(e, E) {
    if (!this.resolveEnum(E)) return 'error';
    const v = E.variants.find((x) => x.name === e.name);
    if (!v) {
      const m = E.methods.get(e.name);
      if (m) {
        this.err(`'${E.name}.${e.name}' is a method`, e.nameSpan, m.selfMode ? `call it on a value: value.${e.name}(...)` : `call it: ${E.name}.${e.name}(...)`);
        return 'error';
      }
      const names = E.variants.map((x) => x.name);
      const s = suggest(e.name, names);
      this.err(`enum '${E.name}' has no variant '${e.name}'`, e.nameSpan, s ? `did you mean '${s}'?` : `its variants are: ${names.join(', ')}`);
      return 'error';
    }
    if (v.fields.length) {
      this.err(`${E.name}.${v.name} needs its fields`, e.span, `e.g. ${variantSketch(v, false, E.name)}`);
      return 'error';
    }
    e.variant = { E, v };
    this.hover(e.nameSpan, () => `${E.name}.${v.name}`, this.variantDef(E, v.name), E);
    this.qualifierHover(e.target, E);
    return E;
  }

  /** f32x4(a, b, c, d) builds a vector from its lanes; f32x4(a) puts a in all of them. */
  vectorCtor(e, V) {
    const lane = laneType(V);
    const types = e.args.map((a) => this.expr(a));
    const n = e.args.length;
    const count = laneCount(V);
    if (n !== 1 && n !== count) {
      const ex = { f32x4: '1.0, 2.0, 3.0, 4.0', i32x4: '1, 2, 3, 4', boolx4: 'true, false, true, false', f64x2: '1.0, 2.0', boolx2: 'true, false' }[V];
      this.err(`'${V}' takes 1 value (for all ${inWords(count)} lanes) or ${count} values (one per lane), but ${n} ${n === 1 ? 'was' : 'were'} given`, e.span, `e.g. ${V}(${ex})`);
      return 'error';
    }
    e.args.forEach((a, i) => this.coerce(a, types[i], lane, n === 1 ? `the value of '${V}'` : `lane ${laneNames(V)[i]} of '${V}'`));
    e.vecCtor = V;
    return V;
  }

  methodSignature(m) {
    const params = m.params.map((p) => (p.name === 'self' ? (m.selfMode === 'var' ? 'var self' : 'self') : `${p.name}: ${p.type}`));
    return signatureText(m.name, params, m.ret);
  }

  noMethod(S, e) {
    if (S.kind === 'struct' && S.fields.some((f) => f.name === e.name)) {
      this.err(`'${e.name}' is a field of ${S.name}, not a method`, e.nameSpan, `read it without parentheses: value.${e.name}`);
      return;
    }
    const names = [...S.methods.keys()];
    const s = suggest(e.name, names);
    const hint = s ? `did you mean '${s}'?` : names.length ? `its methods are: ${names.join(', ')}` : `add one: impl ${S.name} { fn ${e.name}(self) { ... } }`;
    this.err(`${S.name} has no method '${e.name}'`, e.nameSpan, hint);
  }

  /** value.method(args), or Type.method(args) for a method without self. */
  methodCall(e, want = null) {
    const r = e.receiver;
    const bail = () => {
      e.args.forEach((a) => this.expr(a));
      return 'error';
    };
    if (r.kind === 'Ident' && !this.lookupLocal(r.name)) {
      const S = this.top.get(r.name);
      if (S && S.generic && (S.kind === 'struct' || S.kind === 'enum')) return this.genericStatic(e, S, want);
      if (r.typeArgs && S && (S.kind === 'struct' || S.kind === 'enum') && !this.typeArgCount(S, r)) return bail();
      if (S && S.kind === 'enum' && this.resolveEnum(S)) {
        const v = S.variants.find((x) => x.name === e.name);
        if (v) return this.variantCtor(e, S, v);
      }
      if (S && (S.kind === 'struct' || S.kind === 'enum')) {
        this.qualifierHover(r, S);
        e.callee = `${S.name}.${e.name}`;
        const m = S.methods.get(e.name);
        if (!m) {
          this.noMethod(S, e);
          return bail();
        }
        if (m.selfMode) {
          this.err(`'${e.callee}' works on a value; call it like value.${e.name}(...)`, e.nameSpan);
          return bail();
        }
        if (!this.fn) {
          this.err(`methods can't be called in constant expressions`, e.span);
          return bail();
        }
        this.checkArgs(e, m.params.map((p) => p.type), this.methodSignature(m));
        this.fn.calls.add(m);
        e.method = m;
        e.isStatic = true;
        this.hover(e.nameSpan, () => this.fnText(m), this.defOf(m), m.ret);
        return m.ret;
      }
    }
    const t = this.expr(r);
    if (t === 'error') return bail();
    if (!isAggregate(t) || isSlice(t)) {
      this.err(`${t} values don't have methods`, e.nameSpan, isSlice(t) && e.name === 'len' ? 'its length is len(...)' : undefined);
      return bail();
    }
    e.callee = `${t.name}.${e.name}`;
    const m = t.methods.get(e.name);
    const fi = !m && isStruct(t) ? t.fields.findIndex((f) => f.name === e.name && isFnType(f.type)) : -1;
    if (fi >= 0) {
      // a field holding a function: call it
      const field = { kind: 'Field', target: r, name: e.name, nameSpan: e.nameSpan, span: { ...r.span, end: e.nameSpan.end }, fieldIndex: fi };
      field.type = t.fields[fi].type;
      this.fold(field);
      return this.callValue(e, field, field.type);
    }
    if (!m) {
      this.noMethod(t, e);
      return bail();
    }
    if (!m.selfMode) {
      this.err(`'${e.callee}' doesn't take self; call it as ${e.callee}(...)`, e.nameSpan);
      return bail();
    }
    if (!this.fn) {
      this.err(`methods can't be called in constant expressions`, e.span);
      return bail();
    }
    if (m.selfMode === 'var' && !this.assignable(r, `call '${e.name}' on`)) return bail();
    this.checkArgs(e, m.params.slice(1).map((p) => p.type), this.methodSignature(m));
    this.fn.calls.add(m);
    e.method = m;
    this.hover(e.nameSpan, () => this.fnText(m), this.defOf(m), m.ret);
    return m.ret;
  }

  checkArgs(e, params, sigText, types = null) {
    types ??= e.args.map((a, i) => this.expr(a, params[i]));
    const who = e.callee.includes('#') ? 'this function' : `'${e.callee}'`;
    if (types.length !== params.length) {
      this.err(`${who} takes ${params.length} argument${params.length === 1 ? '' : 's'} but ${types.length} ${types.length === 1 ? 'was' : 'were'} given`, e.span, `signature: ${sigText}`);
      return;
    }
    e.args.forEach((a, i) => this.coerce(a, types[i], params[i], `argument ${i + 1} of ${who}`));
  }

  printCall(e) {
    if (!this.fn) {
      this.err(`'print' can't be used in a constant expression`, e.span);
      return 'error';
    }
    for (const a of e.args) {
      const t = this.expr(a);
      if (t === 'void') this.err(`can't print something that has no value`, a.span);
      else if (holdsSlice(t)) this.err(isSlice(t) ? "can't print a whole slice" : `can't print ${article(t)}, which holds a slice`, a.span, isSlice(t) ? 'print its elements, or its length with len(...)' : undefined);
      else if (leafTypes(t === 'error' ? 'void' : t).some(isFnType)) this.err(isFnType(t) ? "can't print a function" : `can't print ${article(t)}, which holds a function`, a.span, isFnType(t) ? 'compare it with == to tell which one it is' : undefined);
      else if (t !== 'error') {
        for (const lt of leafTypes(t)) this.fn.imports.add(printImport(lt));
        if (isAggregate(t) || isVector(t)) this.fn.imports.add('__print_s');
      }
    }
    if (e.args.length > 1) this.fn.imports.add('__print_s');
    this.fn.imports.add('__print_end');
    e.builtin = 'print';
    return 'void';
  }

  selectCall(e) {
    if (e.args.length !== 3) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'select' takes 3 arguments (cond, a, b) but ${e.args.length} were given`, e.span);
      return 'error';
    }
    const ct = this.expr(e.args[0]);
    if (isMask(ct)) return this.vectorSelect(e, ct);
    if (ct !== 'bool' && ct !== 'error') {
      this.err(`select condition must be a bool (or a mask), found ${ct}`, e.args[0].span);
    }
    const a = this.expr(e.args[1]);
    const b = this.expr(e.args[2]);
    if (a === 'error' || b === 'error') return 'error';
    if (isVector(a) || isVector(b)) {
      this.err(`'select' with vectors needs a mask to choose lane by lane, found ${ct}`, e.args[0].span, 'compare vectors to get one, e.g. select(v < 0.0, -v, v)');
      return 'error';
    }
    const t = this.unify(e.args[1], a, e.args[2], b);
    if (!t || t === 'void') {
      this.err(`both values given to 'select' must have the same type, found ${a} and ${b}`, e.span);
      return 'error';
    }
    if (isAggregate(t)) {
      this.err(`'select' works on single values, not ${isEnum(t) ? 'enums' : isSlice(t) ? 'slices' : 'structs'}`, e.span, 'use cond ? a : b instead');
      return 'error';
    }
    e.builtin = 'select';
    return t;
  }

  /** select(mask, a, b): lane i comes from a where mask lane i is true, else from b. */
  vectorSelect(e, mask) {
    const [, A, B] = e.args;
    const a = this.expr(A);
    const b = this.expr(B);
    if (a === 'error' || b === 'error') return 'error';
    let V = isVector(a) ? a : isVector(b) ? b : null;
    if (!V) {
      const t = this.unify(A, a, B, b);
      V = t ? vectorOf(t, laneCount(mask)) : null;
      // There's no two-lane int vector, but int literals adapt to floats.
      if (!V && t === 'int' && mask === 'boolx2' && this.coercible(A) && this.coercible(B)) {
        this.toFloat(A);
        this.toFloat(B);
        V = 'f64x2';
      }
    }
    if (V && laneCount(V) !== laneCount(mask)) {
      this.err(`a ${mask} mask chooses between values with ${laneCount(mask)} lanes, not ${V}`, e.span);
      return 'error';
    }
    e.splatArgs = [false, false];
    for (const [i, node] of [[0, A], [1, B]]) {
      const t = node.type; // unify() may have turned an int literal into a float
      if (V && t === V) continue;
      if (V && t === laneType(V)) {
        e.splatArgs[i] = true;
        continue;
      }
      if (V && laneType(V) === 'float' && t === 'int' && this.coercible(node)) {
        this.toFloat(node);
        e.splatArgs[i] = true;
        continue;
      }
      const hint = mask === 'boolx2' ? 'a boolx2 mask chooses between f64x2 values or floats' : undefined;
      this.err(`both values given to 'select' must be the same vector type (or one of its lanes), found ${a} and ${b}`, e.span, hint);
      return 'error';
    }
    e.builtin = 'select';
    e.vecSelect = V;
    return V;
  }

  /** An array's name used as a value: a slice of the whole array. */
  arraySlice(e, sym) {
    if (!this.resolveArray(sym)) return 'error';
    if (!this.fn) {
      this.err(`'${sym.name}' is an array, and can't be used in a constant expression`, e.span, 'a global slice starts out empty; point it at the array in main()');
      return 'error';
    }
    if (!sym.mutable) {
      this.err(`'${sym.name}' was declared with 'let', so it can't be passed around or sliced`, e.span, `declare it with 'var ${sym.name}' to use it as a slice, or read an element like ${sym.name}[i]`);
      return 'error';
    }
    this.fn.arrays.add(sym);
    e.arrayRef = sym;
    return sliceOf(sym.elem);
  }

  /**
   * sprite(`rows`) or sprite(`rows`, palette): pixel art, turned into a
   * Sprite(w, h, at) while compiling (see sprites.js), so it's a constant.
   */
  spriteCall(e) {
    e.builtin = 'sprite';
    const Sp = this.top.get('Sprite');
    const sig = 'sprite(pixels: str, palette: [int]) -> Sprite';
    this.hover(e.calleeSpan, () => `fn ${sig}    (built in)`, null, Sp);
    if (e.args.length < 1 || e.args.length > 2) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'sprite' takes 1 or 2 arguments but ${e.args.length} ${e.args.length === 1 ? 'was' : 'were'} given`, e.span, 'sprite(`..7..`), or with a palette of your own: sprite(`..1..`, [0x000000, 0xffffff])');
      return 'error';
    }
    const [lit, pal] = e.args;
    const t = this.expr(lit);
    let ok = t !== 'error';
    if (ok && (t !== 'str' || typeof lit.constValue !== 'string')) {
      this.err(t === 'str' ? "a sprite's pixels must be known while compiling" : `a sprite's pixels are written as a string, not ${article(t)}`, lit.span, 'write them in backticks, a row per line, like sprite(`..77..`)');
      ok = false;
    }
    let palette = PALETTE;
    if (pal) {
      palette = this.spritePalette(pal);
      if (!palette) ok = false;
    }
    if (!ok || !Sp) return 'error';
    const text = lit.constValue;
    const p = parseSprite(text, palette.length);
    if (p.error) {
      this.err(p.error, lit.kind === 'Str' && lit.raw ? spanIn(lit.span, text, p.offset, p.length) : lit.span, p.hint);
      return 'error';
    }
    const colors = p.rows.flat().map((v) => (v < 0 ? -1 : palette[v]));
    const key = `${p.w}x${p.h}:${colors.join(',')}`;
    let at = this.spriteAt.get(key);
    if (at === undefined) {
      at = this.spritePixels.length;
      this.spriteAt.set(key, at);
      this.spritePixels.push(...colors);
      this.spriteList.push([p.w, p.h, at]);
    }
    if (this.origin === 'user' && lit.kind === 'Str' && !this.spriteLits.some((s) => s.start === lit.span.start)) {
      this.spriteLits.push({ start: lit.span.start, end: lit.span.end, w: p.w, h: p.h, palette });
    }
    e.constValue = [p.w, p.h, at];
    return Sp;
  }

  /**
   * tune(`notes`) or tune(`notes`, bpm): music, turned into a Tune while
   * compiling (see tunes.js), so it's a constant like a sprite.
   */
  tuneCall(e) {
    e.builtin = 'tune';
    const Tu = this.top.get('Tune');
    const sig = 'tune(notes: str, bpm: float) -> Tune';
    this.hover(e.calleeSpan, () => `fn ${sig}    (built in)`, null, Tu);
    if (e.args.length < 1 || e.args.length > 2) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'tune' takes 1 or 2 arguments but ${e.args.length} ${e.args.length === 1 ? 'was' : 'were'} given`, e.span, 'tune(`C4 E4 G4 C5`), or at a tempo of your own: tune(`C4 E4 G4 C5`, 140)');
      return 'error';
    }
    const [lit, tempo] = e.args;
    const t = this.expr(lit);
    let ok = t !== 'error';
    if (ok && (t !== 'str' || typeof lit.constValue !== 'string')) {
      this.err(t === 'str' ? "a tune's notes must be known while compiling" : `a tune's notes are written as a string, not ${article(t)}`, lit.span, 'write them in backticks, a voice per line, like tune(`C4 E4 G4 C5`)');
      ok = false;
    }
    let bpm = DEFAULT_BPM;
    if (tempo) {
      const tt = this.expr(tempo);
      const hint = 'the tempo is in beats a minute, like 120, and a step is half a beat';
      if (tt === 'error') ok = false;
      else if ((tt !== 'int' && tt !== 'float') || typeof tempo.constValue !== 'number') {
        this.err(tt === 'int' || tt === 'float' ? "a tune's tempo must be known while compiling" : `a tune's tempo is a number of beats a minute, not ${article(tt)}`, tempo.span, hint);
        ok = false;
      } else if (!(tempo.constValue >= 20 && tempo.constValue <= 960)) {
        this.err(`a tune's tempo is 20 to 960 beats a minute, not ${tempo.constValue}`, tempo.span, hint);
        ok = false;
      } else bpm = tempo.constValue;
    }
    if (!ok || !Tu) return 'error';
    const text = lit.constValue;
    const p = parseTune(text);
    if (p.error) {
      this.err(p.error, lit.kind === 'Str' && lit.raw ? spanIn(lit.span, text, p.offset, p.length) : lit.span, p.hint);
      return 'error';
    }
    const notes = tuneNotes(p.voices);
    const step = stepSeconds(bpm);
    const key = `${p.steps}:${p.voices.length}:${step}:${notes.join(';')}`;
    let id = this.tuneAt.get(key);
    if (id === undefined) {
      id = this.tuneList.length;
      this.tuneAt.set(key, id);
      this.tuneList.push([p.steps, p.voices.length, this.tuneNotes.length, notes.length, step]);
      this.tuneNotes.push(...notes.flat());
    }
    if (this.origin === 'user' && lit.kind === 'Str' && !this.tuneLits.some((s) => s.start === lit.span.start)) {
      this.tuneLits.push({ start: lit.span.start, end: lit.span.end, steps: p.steps, voices: p.voices.length, bpm });
    }
    e.constValue = [...this.tuneList[id]];
    return Tu;
  }

  /**
   * tilemap(`rows`, tiles): a grid of cells, each a tile from a list of
   * sprites, turned into a Tilemap while compiling (see maps.js). Its cells
   * go into __map_cells, where the program can change them, so each literal
   * is a map of its own, even if another one looks the same.
   */
  mapCall(e) {
    e.builtin = 'tilemap';
    const Tm = this.top.get('Tilemap');
    const sig = 'tilemap(cells: str, tiles: [Sprite]) -> Tilemap';
    this.hover(e.calleeSpan, () => `fn ${sig}    (built in)`, null, Tm);
    const usage = 'tilemap(`0.1`, TILES), where TILES is a let array of sprites: 0 is the first, 1 the next, and . is an empty cell';
    if (e.args.length !== 2) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'tilemap' takes 2 arguments but ${e.args.length} ${e.args.length === 1 ? 'was' : 'were'} given`, e.span, usage);
      return 'error';
    }
    const [lit, list] = e.args;
    const t = this.expr(lit);
    let ok = t !== 'error';
    if (ok && (t !== 'str' || typeof lit.constValue !== 'string')) {
      this.err(t === 'str' ? "a map's cells must be known while compiling" : `a map's cells are written as a string, not ${article(t)}`, lit.span, 'write them in backticks, a row per line, like tilemap(`00.1`, TILES)');
      ok = false;
    }
    const tiles = this.mapTileList(list);
    if (!tiles) ok = false;
    if (!ok || !Tm) return 'error';
    const text = lit.constValue;
    // the playground's map editor draws with these, even while the cells are being typed
    if (this.origin === 'user' && lit.kind === 'Str' && !this.mapLits.some((s) => s.start === lit.span.start)) {
      this.mapLits.push({ start: lit.span.start, end: lit.span.end, tiles: tiles.map(([w, h, at]) => ({ w, h, colors: this.spritePixels.slice(at, at + w * h) })) });
    }
    const p = parseMap(text, tiles.length);
    if (p.error) {
      this.err(p.error, lit.kind === 'Str' && lit.raw ? spanIn(lit.span, text, p.offset, p.length) : lit.span, p.hint);
      return 'error';
    }
    // a literal is one map wherever it's used (a function called twice makes the same one)
    const place = `${this.origin}:${lit.span.start}`;
    let k = this.mapAt.get(place);
    if (k === undefined) {
      if (this.mapCells.length + p.w * p.h > 64 * 1024) {
        this.err(`the maps of this program have more than ${64 * 1024} cells between them`, lit.span, 'make the maps smaller');
        return 'error';
      }
      const cells = p.rows.flat();
      k = this.mapList.length;
      this.mapAt.set(place, k);
      const value = [p.w, p.h, tiles[0][0], tiles[0][1], this.mapCells.length, this.mapTiles.length, tiles.length];
      this.mapList.push({ value, key: `${p.w}x${p.h}:${cellsKey(cells)}` });
      this.mapCells.push(...cells);
      this.mapTiles.push(...tiles.map((s) => [...s]));
    }
    e.constValue = [...this.mapList[k].value];
    return Tm;
  }

  /** A map's tiles: a 'let' array of sprites, or a list of them. Gives their [w, h, at], or null. */
  mapTileList(list) {
    const hint = "a map's tiles are a list of sprites, like [WALL, COIN], or the name of a let array of them";
    const Sp = this.top.get('Sprite');
    let tiles = null;
    if (list.kind === 'ArrayLit') {
      const types = list.elements.map((x) => this.expr(x));
      if (types.includes('error')) return null;
      const bad = list.elements.find((x, i) => types[i] !== Sp || !Array.isArray(x.constValue));
      if (bad) {
        this.err(bad.type === Sp ? "a map's tiles must be known while compiling" : `a map's tiles are sprites, not ${article(bad.type)}`, bad.span, hint);
        return null;
      }
      tiles = list.elements.map((x) => x.constValue);
    } else if (list.kind === 'Ident' && this.lookup(list.name)?.kind === 'array') {
      const sym = this.lookup(list.name);
      this.hover(list.span, () => this.symText(sym), this.defOf(sym));
      if (!this.resolveArray(sym)) return null;
      if (sym.mutable || sym.elem !== Sp || !sym.init) {
        this.err(`'${sym.name}' can't be a map's tiles: ${sym.mutable ? "they could change while the program runs, so it must be declared with 'let'" : sym.elem !== Sp ? `its elements are ${sym.elem}, not sprites` : 'it has no sprites'}`, list.span, hint);
        return null;
      }
      tiles = sym.init.slice(0, sym.size);
    } else {
      const t = this.expr(list);
      if (t !== 'error') this.err(`a map's tiles can't be ${article(t)}`, list.span, hint);
      return null;
    }
    if (!tiles.length || tiles.length > CELLS.length) {
      this.err(`a map has 1 to ${CELLS.length} tiles (0-9, then a-z), and this one has ${tiles.length}`, list.span, hint);
      return null;
    }
    const odd = tiles.findIndex((s) => s[0] !== tiles[0][0] || s[1] !== tiles[0][1]);
    if (odd > 0) {
      this.err(`a map's tiles are all one size, but tile ${odd} is ${tiles[odd][0]}×${tiles[odd][1]} and tile 0 is ${tiles[0][0]}×${tiles[0][1]}`, list.span, 'draw them all the same size');
      return null;
    }
    return tiles;
  }

  /**
   * f"...": each value in braces is an int, float, bool or str. Values known
   * while compiling become text, so a string of only those is a constant;
   * the rest is built while the program runs, by the prelude's __fmt_*
   * functions (see fmt.js), into e.pieces: { text } and { expr, spec }.
   */
  fstring(e) {
    let ok = true;
    for (const p of e.parts) {
      if (!p.expr) continue;
      const t = this.expr(p.expr);
      if (t === 'error') {
        ok = false;
        continue;
      }
      if (t !== 'int' && t !== 'float' && t !== 'bool' && t !== 'str') {
        const hint = isStruct(t) && t.fields?.length ? `show its fields, like {value.${t.fields[0].name}}` : isEnum(t) ? 'match it to a string first' : 'a formatted string shows ints, floats, bools and strings';
        this.err(`can't put ${article(t)} in a formatted string`, p.expr.span, hint);
        ok = false;
        continue;
      }
      const s = p.spec;
      if (!s) continue;
      if (s.error) this.err(s.error, s, 'a format is a width like 5, <5 or >5 (left or right), 05 (zeros), and .2 for a float\'s decimals');
      else if (s.precision !== null && t !== 'float') this.err(`only a float has decimals to show, and this is ${article(t)}`, s, t === 'int' ? 'make it a float first: {(n as float):.2}' : 'leave out the .N');
      else if (s.zero && (t === 'str' || t === 'bool')) this.err(`only numbers are padded with zeros, and this is ${article(t)}`, s, 'text is padded with spaces: {name:8}, or {name:>8} on the right');
      else continue;
      ok = false;
    }
    if (!ok) return 'error';
    const pieces = [];
    for (const p of e.parts) {
      if (p.expr && p.expr.constValue === undefined) {
        pieces.push(p);
        continue;
      }
      const text = p.expr ? formatValue(p.expr.constValue, p.expr.type, p.spec) : p.text;
      const last = pieces[pieces.length - 1];
      if (last && !last.expr) last.text += text;
      else pieces.push({ text });
    }
    if (pieces.every((p) => !p.expr)) {
      e.constValue = pieces.map((p) => p.text).join('');
      return 'str';
    }
    if (!this.fn) {
      this.err("this formatted string can't be made while compiling", e.span, 'only constants can go in braces here: it\'s made before the program runs');
      return 'error';
    }
    // the prelude functions that build it, so they're compiled in
    const fn = (name) => {
      const sym = this.top.get(name);
      this.fn.calls.add(sym);
      return sym;
    };
    e.pieces = pieces;
    e.fmt = { begin: fn('__fmt_begin'), end: fn('__fmt_end') };
    for (const p of pieces) {
      const name = p.expr ? `__fmt_${p.expr.type}` : '__fmt_text';
      e.fmt[p.expr ? p.expr.type : 'text'] ??= fn(name);
    }
    this.usesFormat = true;
    return 'str';
  }

  /** A sprite's own palette: a list of colors, or a 'let' array of them. */
  spritePalette(pal) {
    const hint = 'a palette is a list of up to 16 colors, like [0x000000, 0xffffff], or the name of a let array of them';
    let colors = null;
    if (pal.kind === 'ArrayLit') {
      const types = pal.elements.map((x) => this.expr(x, 'int'));
      if (types.includes('error')) return null;
      const bad = pal.elements.find((x, i) => types[i] !== 'int' || typeof x.constValue !== 'number');
      if (bad) {
        this.err(bad.type === 'int' ? 'the colors of a palette must be known while compiling' : `a palette's colors are ints like 0xff8800, not ${article(bad.type)}`, bad.span, hint);
        return null;
      }
      colors = pal.elements.map((x) => x.constValue);
    } else if (pal.kind === 'Ident' && this.lookup(pal.name)?.kind === 'array') {
      const sym = this.lookup(pal.name);
      this.hover(pal.span, () => this.symText(sym), this.defOf(sym));
      if (!this.resolveArray(sym)) return null;
      if (sym.mutable || sym.elem !== 'int' || !sym.init) {
        this.err(`'${sym.name}' can't be a palette: ${sym.mutable ? "its colors could change while the program runs, so it must be declared with 'let'" : sym.elem !== 'int' ? `its elements are ${sym.elem}, not colors` : 'it has no colors'}`, pal.span, hint);
        return null;
      }
      colors = sym.init.slice(0, sym.size);
    } else {
      const t = this.expr(pal);
      if (t !== 'error') this.err(`a sprite's palette can't be ${article(t)}`, pal.span, hint);
      return null;
    }
    if (!colors.length || colors.length > 16) {
      this.err(`a palette has 1 to 16 colors (0-9 and a-f), and this one has ${colors.length}`, pal.span, hint);
      return null;
    }
    return colors;
  }

  lenCall(e) {
    e.builtin = 'len';
    if (e.args.length !== 1) {
      e.args.forEach((a) => this.expr(a));
      this.err(`'len' takes 1 argument but ${e.args.length} were given`, e.span);
      return 'error';
    }
    const a = e.args[0];
    if (a.kind === 'Ident') {
      const sym = this.lookup(a.name);
      if (sym && sym.kind === 'array') {
        this.hover(a.span, () => this.symText(sym), this.defOf(sym));
        if (!this.resolveArray(sym)) return 'error';
        e.lenOf = sym;
        return 'int';
      }
    }
    const t = this.expr(a);
    if (t === 'str') return 'int';
    if (isSlice(t)) {
      e.lenOfSlice = true;
      return 'int';
    }
    if (t !== 'error') this.err(`'len' works on arrays, slices and strings, not ${t}`, a.span);
    return 'error';
  }

  intrinsicCall(e, overloads) {
    const types = e.args.map((a) => this.expr(a));
    if (types.includes('error')) return 'error';
    const n = types.length;
    let match = overloads.find(([ps]) => ps.length === n && ps.every((p, i) => p === types[i]));
    if (!match) {
      match = overloads.find(([ps]) => ps.length === n && ps.every((p, i) => p === types[i] || (p === 'float' && types[i] === 'int' && this.coercible(e.args[i]))));
      if (match) match[0].forEach((p, i) => p !== types[i] && this.toFloat(e.args[i]));
    }
    if (!match) {
      const avail = overloads.map(([ps, r]) => signatureText(e.callee, ps, r)).join(', ');
      this.err(`no version of '${e.callee}' takes (${types.join(', ')})`, e.span, `available: ${avail}`);
      return 'error';
    }
    e.builtin = 'intrinsic';
    e.overload = match;
    this.hover(e.calleeSpan, () => `fn ${signatureText(e.callee, match[0], match[1])}    (built in)`, null, match[1]);
    return match[1];
  }

  // ---------------------------------------------------------- const folding

  fold(e) {
    switch (e.kind) {
      case 'Int':
      case 'Float':
      case 'Bool':
      case 'Str':
        e.constValue = e.value;
        return;
      case 'Ident':
        if (e.sym?.kind === 'const') e.constValue = e.sym.value;
        else if (e.fnRef) e.constValue = fnRefValue(e.fnRef);
        return;
      case 'Field': {
        if (e.variant) {
          e.constValue = enumValue(e.variant.E, e.variant.v, []);
          return;
        }
        const v = e.target.constValue;
        if (v !== undefined && e.lane !== undefined) {
          e.constValue = v[e.lane];
          return;
        }
        if (v === undefined || e.fieldIndex === undefined) return;
        const start = e.target.type.fieldLeaf[e.fieldIndex];
        e.constValue = isAggregate(e.type) ? v.slice(start, start + leafCount(e.type)) : v[start];
        return;
      }
      case 'Unary': {
        const v = e.operand.constValue;
        if (v === undefined || e.opMethod) return;
        if (isStruct(e.type)) e.constValue = v.map((x) => negateValue(numericKind(e.type), x));
        else if (isVector(e.type)) e.constValue = e.op === '-' ? negateValue(e.type, v) : v.map((x) => (e.op === '!' ? !x : ~x));
        else if (e.op === '-') e.constValue = negateValue(e.type, v);
        else if (e.op === '!') e.constValue = !v;
        else e.constValue = ~v;
        return;
      }
      case 'Binary': {
        const l = e.left.constValue;
        const r = e.right.constValue;
        if (l === undefined || r === undefined || e.opMethod) return;
        if (isAggregate(e.left.type) || isAggregate(e.right.type)) {
          if (EQUALITY.has(e.op)) {
            const same = l.every((x, i) => (Array.isArray(x) ? x.every((y, j) => y === r[i][j]) : x === r[i]));
            e.constValue = e.op === '==' ? same : !same;
            return;
          }
          const kind = numericKind(e.type);
          const L = (i) => (isStruct(e.left.type) ? l[i] : l);
          const R = (i) => (isStruct(e.right.type) ? r[i] : r);
          const n = e.type.leafTypes.length;
          if (kind === 'int' && (e.op === '/' || e.op === '%')) {
            for (let i = 0; i < n; i++) if (R(i) === 0) return; // leave it to the runtime check
          }
          e.constValue = Array.from({ length: n }, (_, i) => (isVector(kind) ? evalVector(e.op, kind, L(i), R(i)) : evalBinary(e.op, kind, L(i), R(i))));
          return;
        }
        if (isVector(e.left.type) || isVector(e.right.type)) {
          const V = isVector(e.left.type) ? e.left.type : e.right.type;
          e.constValue = evalVector(e.op, V, l, r);
          return;
        }
        e.constValue = evalBinary(e.op, e.left.type, l, r);
        return;
      }
      case 'Cast': {
        const v = e.expr.constValue;
        if (v === undefined) return;
        if (isVector(e.type)) {
          e.constValue = v.map((x) => laneValue(e.type, castValue(x, laneType(e.expr.type), laneType(e.type))));
          return;
        }
        if (isEnum(e.expr.type)) {
          e.constValue = v[0]; // the tag
          return;
        }
        e.constValue = castValue(v, e.expr.type, e.type);
        return;
      }
      case 'Ternary': {
        const c = e.cond.constValue;
        if (c === undefined) return;
        const v = (c ? e.then : e.else).constValue;
        if (v !== undefined) e.constValue = v;
        return;
      }
      case 'Call': {
        if (e.builtin === 'sprite' || e.builtin === 'tune' || e.builtin === 'tilemap') return; // spriteCall, tuneCall or mapCall made it
        if (e.ctor) {
          const vals = e.args.map((a) => a.constValue);
          if (vals.some((v) => v === undefined)) return;
          e.constValue = vals.flatMap((v, i) => (isAggregate(e.ctor.fields[i].type) ? v : [v]));
          return;
        }
        if (e.builtin === 'len' && e.lenOf) {
          e.constValue = e.lenOf.size;
          return;
        }
        const args = e.args.map((a) => a.constValue);
        if (args.some((a) => a === undefined)) return;
        if (e.vecCtor) {
          e.constValue = (args.length === 1 ? lanesOf(e.vecCtor, args[0]) : args).map((x) => laneValue(e.vecCtor, x));
          return;
        }
        if (e.vecSelect) {
          const pick = (k, i) => (Array.isArray(args[k]) ? args[k][i] : laneValue(e.vecSelect, args[k]));
          e.constValue = args[0].map((m, i) => (m ? pick(1, i) : pick(2, i)));
          return;
        }
        if (e.builtin === 'intrinsic' && isVector(e.overload[0][0])) {
          e.constValue = foldVectorIntrinsic(e.callee, e.overload, args);
          return;
        }
        if (e.builtin === 'select') {
          e.constValue = args[0] ? args[1] : args[2];
        } else if (e.builtin === 'intrinsic') {
          const isInt = e.type === 'int';
          const name = e.callee;
          let v;
          if (name === 'abs') v = isInt ? Math.abs(args[0]) | 0 : Math.abs(args[0]);
          else if (name === 'min') v = Math.min(args[0], args[1]);
          else if (name === 'max') v = Math.max(args[0], args[1]);
          else if (name === 'clamp') v = Math.min(Math.max(args[0], args[1]), args[2]);
          else if (name === 'round') v = nearest(args[0]);
          else v = FOLDABLE[name](args[0]);
          e.constValue = v;
        } else if (e.builtin === 'import' && e.callee in FOLDABLE) {
          e.constValue = FOLDABLE[e.callee](...args);
        }
        return;
      }
      case 'MethodCall': {
        if (!e.variant) return;
        const vals = e.args.map((a) => a.constValue);
        if (vals.some((v) => v === undefined)) return;
        e.constValue = enumValue(e.variant.E, e.variant.v, vals);
        return;
      }
    }
  }

  // ------------------------------------------------------------------ match

  /**
   * Check a match statement (asExpr false) or expression. Each arm's patterns
   * become `pat`, a tree the exhaustiveness check reads (see `witnesses`), and
   * the arm gets `cases`, the values of the matched value's first leaf it can
   * take as [lo, hi] intervals (enum tags, ints, or 0 and 1 for bools), `test`,
   * what its fields must hold on top of that (null if nothing), and `bindings`,
   * the names it binds with the scrutinee leaves each one reads.
   *
   * Arms must all be reachable, and together they must handle every value.
   * Arms with a guard don't count towards that, since their guard may be
   * false. A match whose patterns don't look inside fields ("flat") is
   * checked with intervals alone; others with the usefulness algorithm.
   */
  match(node, asExpr, want = null) {
    if (!this.fn) {
      this.err(`'match' can't be used in a constant expression`, node.span, 'compute the value inside a function instead');
      return 'error';
    }
    const st = this.expr(node.scrutinee);
    let space = null; // every value the scrutinee's first leaf can have
    if (isEnum(st)) space = [0, st.variants.length - 1];
    else if (st === 'int') space = [INT_MIN, INT_MAX];
    else if (st === 'bool') space = [0, 1];
    else if (isStruct(st)) space = [0, 0]; // one shape: everything is in its fields
    else if (st !== 'error') {
      let hint = 'match works on ints, bools, enums and structs';
      if (st === 'float') hint += '; for floats use if / else if with comparisons';
      else if (st === 'str') hint = "strings can't be matched; compare characters with s[i] instead";
      this.err(`can't match on ${article(st)}`, node.scrutinee.span, hint);
    }
    node.space = space;
    const leaves = [...Array(Math.max(1, leafCount(st))).keys()];
    const types = [];
    for (const arm of node.arms) {
      this.scopes.push(new Map());
      this.scopeEnd.push(arm.body.kind === 'Block' ? arm.body.endSpan?.start : arm.body.span?.end);
      arm.cases = [];
      arm.bindings = [];
      arm.test = null;
      arm.pat = ANY;
      const alts = arm.patterns.flatMap(flattenOr);
      if (space) {
        const cx = { arm, node, inAlt: alts.length > 1, top: true };
        const failedBefore = node.patternError;
        node.patternError = false;
        const pats = alts.map((p) => this.lowerPattern(p, st, leaves, cx));
        if (node.patternError) {
          // The names of a pattern that didn't check still exist: no "unknown name" errors after it.
          const bound = new Set(arm.bindings.map((x) => x.name));
          for (const n of alts.flatMap(patternNames)) {
            if (!bound.has(n.name)) arm.bindings.push({ name: n.name, type: 'error', leaves: [], span: n.span });
            bound.add(n.name);
          }
        }
        node.patternError ||= failedBefore;
        arm.pat = pats.length === 1 ? pats[0] : { k: 'or', alts: pats };
        arm.cases = mergeIntervals(pats.flatMap((q) => topCases(q, space)));
        const inner = pats.map((q) => patTest(q, st, leaves, true));
        if (inner.length === 1) arm.test = inner[0];
        else if (inner.some((x) => x)) arm.test = anyOf(pats.map((q) => patTest(q, st, leaves, false)));
      } else {
        // The value has no usable type, but its arms' names still exist: no "unknown name" errors.
        for (const p of alts) for (const n of patternNames(p)) arm.bindings.push({ name: n.name, type: 'error', leaves: [], span: n.span });
      }
      for (const b of arm.bindings) {
        b.sym = this.declareLocal(b.name, b.type, false, false);
        this.declHover(b.sym, b.span);
      }
      if (arm.guard) this.cond(arm.guard, 'match guard');
      if (asExpr) types.push(this.expr(arm.body, want ?? types.find(isAggregate)));
      else if (arm.body.kind === 'Block') this.block(arm.body);
      else this.stmt(arm.body);
      this.scopes.pop();
      this.scopeEnd.pop();
    }
    if (space && !node.patternError) {
      if (!isStruct(st) && node.arms.every((a) => !a.test)) this.checkFlat(node, st);
      else this.checkNested(node, st);
    }
    const fallback = node.arms.find((a) => a.fallback);
    if (node.sugar === 'let-else' && !alwaysLeaves(fallback.body)) {
      this.err(`the 'else' of 'let ... else' must leave: end it with return, break or continue`, fallback.span,
        "the code after the 'let' uses the names the pattern binds, so it can only run when the pattern matches");
    }
    if (!asExpr) return 'void';
    if (!node.arms.length || types.includes('error')) return 'error';
    const empty = types.indexOf('void');
    if (empty >= 0) {
      this.err(`this arm has no value`, node.arms[empty].body.span, 'every arm of a match that gives a value must give one');
      return 'error';
    }
    const t = types[0];
    if (types.every((x) => x === t)) return t;
    if (types.every((x) => x === 'int' || x === 'float') && node.arms.every((a, i) => types[i] === 'float' || this.coercible(a.body))) {
      node.arms.forEach((a, i) => types[i] === 'int' && this.toFloat(a.body));
      return 'float';
    }
    const i = types.findIndex((x) => x !== t);
    const hint = (t === 'int' && types[i] === 'float') || (t === 'float' && types[i] === 'int') ? "convert with 'as float' or 'as int'" : undefined;
    this.err(`the arms of this match give different types: ${t} and ${types[i]}`, node.arms[i].body.span, hint);
    return 'error';
  }

  /**
   * The `_` arm that if let, while let and let ... else add can never run: say
   * that the pattern always matches. Returns false for any other arm.
   */
  alwaysMatches(node, arm) {
    if (!arm.fallback) return false;
    if (node.chained) return true; // in a chain, a let that always matches can name things for the rest
    const [msg, hint] = {
      'if let': ["this pattern always matches, so 'if let' isn't needed", "take the value apart with 'let' instead"],
      'while let': ["this pattern always matches, so this 'while let' never stops", "loop with 'while true', and stop with 'break'"],
      'let-else': ["this pattern always matches, so the 'else' never runs", "remove the 'else { ... }'"],
    }[node.sugar];
    this.err(msg, node.arms[0].patterns[0].span, hint);
    return true;
  }

  /** let P = value; without else, where P doesn't match every value. */
  mightNotMatch(node, what) {
    this.err(`this pattern doesn't match ${what}, so 'let' needs an 'else' for when it doesn't`, node.arms[0].patterns[0].span,
      "add one that leaves: let Some(x) = value else { return; };  or use 'if let' or 'match'");
  }

  /** Reachability and exhaustiveness for a match whose arms are just sets of values of one leaf. */
  checkFlat(node, st) {
    const space = node.space;
    let covered = [];
    for (const arm of node.arms) {
      if (!subtract(arm.cases, covered).length) {
        const all = !subtract([space], arm.cases).length;
        const what = describeValues(arm.cases, st);
        if (!this.alwaysMatches(node, arm)) {
          this.err(`this arm can never run: ${all ? 'every value' : listText(what)} ${all || what.length === 1 ? 'is' : 'are'} already handled above`, arm.span,
            'remove it, or move it above the arm that handles the same values');
        }
      } else if (!arm.guard) {
        covered = mergeIntervals([...covered, ...arm.cases]);
      }
    }
    const missing = subtract([space], covered);
    if (!missing.length) return;
    const guards = guardNote(node);
    if (node.sugar === 'let') {
      const vs = isEnum(st) ? missing.flatMap(([lo, hi]) => st.variants.slice(lo, hi + 1)).map((v) => `${st.name}.${v.name}`) : describeValues(missing, st);
      return this.mightNotMatch(node, listText(vs));
    }
    // a match statement can take empty arms for what's missing; compile() lays them out
    const arms = (list) => (node.isStmt && node.endSpan ? { title: list.length === 1 ? `Add ${list[0]} => {}` : `Add the ${list.length} missing arms`, arms: list, close: node.endSpan.start, edits: [] } : undefined);
    if (isEnum(st)) {
      const vs = missing.flatMap(([lo, hi]) => st.variants.slice(lo, hi + 1));
      // written the way the arms already are: Dir.Up or Up
      const qualified = node.arms.some((a) => a.patterns.some((p) => p.kind === 'PName' && p.path.length === 2));
      const sketch = (v) => variantSketch(v, true, qualified ? st.baseName ?? st.name : undefined);
      const add = vs.slice(0, 3).map((v) => `${sketch(v)} => ...`).join(', ');
      this.err(`this match doesn't handle ${listText(vs.map((v) => `${st.name}.${v.name}`))}`, node.span,
        `add ${add}${vs.length > 3 ? ', ...' : ''}, or _ => ... for everything else${guards}`,
        arms(vs.map(sketch)));
    } else if (st === 'bool') {
      const what = describeValues(missing, st);
      this.err(`this match doesn't handle ${listText(what)}`, node.span, `add ${what.map((w) => `${w} => ...`).join(', ')}${guards}`, arms(what));
    } else {
      const what = describeValues(missing, st);
      this.err(`this match doesn't handle every int: ${listText(what)} ${what.length === 1 ? 'is' : 'are'} missing`, node.span,
        `add _ => ... for the rest${guards}`, arms(['_']));
    }
  }

  /** Reachability and exhaustiveness for a match whose patterns look inside fields. */
  checkNested(node, st) {
    const ex = new Exhaustiveness();
    try {
      const rows = [];
      for (const arm of node.arms) {
        if (!ex.witnesses(rows, [arm.pat], [st], 1).length) {
          if (!this.alwaysMatches(node, arm)) {
            this.err(`this arm can never run: everything it matches is already handled above`, arm.span,
              'remove it, or move it above the arms that handle the same values');
          }
        } else if (!arm.guard) {
          rows.push([arm.pat]);
        }
      }
      const missing = ex.witnesses(rows, [ANY], [st], 6);
      if (!missing.length) return;
      const shown = missing.map((w) => formatPat(w[0], st, true));
      if (node.sugar === 'let') return this.mightNotMatch(node, listText(missing.length === 6 ? [...shown.slice(0, 5), 'more'] : shown));
      const add = missing.slice(0, 3).map((w) => `${formatPat(w[0], st, false)} => ...`).join(', ');
      this.err(`this match doesn't handle ${listText(missing.length === 6 ? [...shown.slice(0, 5), 'more'] : shown)}`, node.span,
        `add ${add}${missing.length > 3 ? ', ...' : ''}, or _ => ... for everything else${guardNote(node)}`);
    } catch (e) {
      if (e !== TOO_COMPLEX) throw e;
      this.err(`this match has too many cases to check that it handles every value`, node.span, 'split it into several matches, or add _ => ...');
    }
  }

  /**
   * Check pattern `p` against a value of type `t` whose leaves are the
   * scrutinee leaves `leaves`, binding its names, and return its tree for
   * the exhaustiveness check: { k: 'any' }, { k: 'ints', cases } (ints and
   * bools), { k: 'ctor', c, args } (a variant by tag, or a struct as c = 0),
   * or { k: 'or', alts }.
   */
  lowerPattern(p, t, leaves, cx) {
    const { node } = cx;
    const fail = (msg, hint) => {
      this.err(msg, p.span, hint);
      node.patternError = true;
      return ANY;
    };
    const subject = cx.top ? `${node.sugar ? 'this value is' : 'this match is on'} ${isEnum(t) ? t.name : article(t)}` : `this field is ${article(isEnum(t) ? t.name : t)}`;
    switch (p.kind) {
      case 'PWild':
        return ANY;
      case 'POr':
        return { k: 'or', alts: p.alts.map((a) => this.lowerPattern(a, t, leaves, { ...cx, inAlt: true })) };
      case 'PAt':
        this.bindPattern(p.name, p.span, t, leaves, cx);
        return this.lowerPattern(p.pat, t, leaves, cx);
      case 'PTuple': {
        if (t === 'error') {
          for (const n of patternNames(p)) this.bindPattern(n.name, n.span, 'error', [], cx);
          return ANY;
        }
        if (!isTuple(t)) {
          // its names still exist, so the arm's body doesn't hear about unknown names too
          for (const n of patternNames(p)) if (!cx.arm.bindings.some((b) => b.name === n.name)) cx.arm.bindings.push({ name: n.name, type: 'error', leaves: [], span: n.span });
          return fail(`${subject}, not a tuple`, patternsOf(t));
        }
        const fields = t.fields.map((f) => ({ ...f, unnamed: true }));
        const args = this.fieldPatterns(p, 'this tuple', fields, (i) => leafRange(t.fieldLeaf[i], leafCount(t.fields[i].type)).map((j) => leaves[j]), cx);
        return args ? { k: 'ctor', c: 0, args } : ANY;
      }
      case 'PBool':
        if (t === 'error') return ANY;
        if (t === 'int') return fail(`${subject}, and true and false are bools`, 'its patterns are numbers like 1, ranges like 1..=5, or _');
        if (t !== 'bool') return fail(`${subject}, not a bool`, patternsOf(t));
        return { k: 'ints', cases: [[+p.value, +p.value]] };
      case 'PInt':
      case 'PRange': {
        if (t === 'error') return ANY;
        if (t !== 'int') return fail(isEnum(t) ? `${subject}, so its patterns are its variants` : `${subject}, not an int`, patternsOf(t));
        if (p.kind === 'PInt') return { k: 'ints', cases: [[p.value, p.value]] };
        const lo = p.lo ? this.rangeBound(p.lo, node) : INT_MIN;
        const hi = p.hi ? this.rangeBound(p.hi, node) : INT_MAX;
        if (lo === null || hi === null) return ANY;
        const top = p.hi && !p.inclusive ? hi - 1 : hi;
        if (top < lo) return fail(`this range is empty`, p.inclusive ? 'a range goes from low to high' : "'..' leaves out its end; '..=' includes it");
        return { k: 'ints', cases: [[lo, top]] };
      }
    }
    // PName: a variant, a struct, a constant, or a name to bind
    const name = p.path[p.path.length - 1];
    const plain = p.path.length === 1 && p.args === null;
    if (isEnum(t)) {
      const names = t.variants.map((x) => x.name);
      if (p.path.length > 2) return fail(`${subject}, so its patterns are its variants`, `${t.name}'s variants are: ${names.join(', ')}; _ matches anything`);
      if (p.path.length === 2 && p.path[0] !== (t.baseName ?? t.name)) return fail(`${subject}, not ${p.path[0]}`);
      const v = t.variants.find((x) => x.name === name);
      if (!v) {
        // lower-case names bind the whole value; capitalized ones are meant as variants
        if (plain && !/^[A-Z]/.test(name)) {
          this.bindPattern(name, p.span, t, leaves, cx);
          return ANY;
        }
        const sug = suggest(name, names);
        return fail(`${t.name} has no variant '${name}'`, sug ? `did you mean '${sug}'?` : `its variants are: ${names.join(', ')}; _ matches anything`);
      }
      this.hover(p.nameSpan, () => `${t.name}.${this.variantShape(v)}`, this.variantDef(t, v.name));
      const types = v.fields.map((f) => f.type);
      if (p.args === null) return { k: 'ctor', c: v.tag, args: types.map(() => ANY) };
      if (!types.length) return fail(`${t.name}.${v.name} has no fields`, `write just ${v.name}`);
      const args = this.fieldPatterns(p, v.name, v.fields, (i) => v.fieldLeaves[i].map((j) => leaves[j]), cx);
      return args ? { k: 'ctor', c: v.tag, args } : ANY;
    }
    if (isStruct(t)) {
      if (p.args !== null && p.path.length === 1 && name === (t.baseName ?? t.name)) {
        this.hover(p.nameSpan, () => this.typeDef(t), this.defOf(t));
        const args = this.fieldPatterns(p, t.name, t.fields, (i) => leafRange(t.fieldLeaf[i], leafCount(t.fields[i].type)).map((j) => leaves[j]), cx);
        return args ? { k: 'ctor', c: 0, args } : ANY;
      }
      if (plain) {
        if (name !== (t.baseName ?? t.name)) this.bindPattern(name, p.span, t, leaves, cx);
        return ANY;
      }
      if (t.tuple) return fail(`${subject}, so its pattern is a tuple of patterns`, `like (${t.fields.map(() => '_').join(', ')})`);
      return fail(`${subject}, so its pattern is ${t.name}(...) with a pattern for each field`, `like ${t.name}(${t.fields.map((f) => f.name).join(', ')})`);
    }
    if (t === 'int' || t === 'bool') {
      if (!plain) return fail(`${subject}, not an enum`, patternsOf(t));
      const sym = this.lookup(name);
      if (sym && sym.kind === 'const') {
        this.resolveConst(sym);
        if (sym.type === 'error') {
          node.patternError = true;
          return ANY;
        }
        if (sym.type !== t) return fail(`'${sym.name}' is ${article(sym.type)}, but ${subject}`);
        this.hover(p.nameSpan, () => this.symText(sym), this.defOf(sym));
        const v = +sym.value;
        return { k: 'ints', cases: [[v, v]] };
      }
      this.bindPattern(name, p.span, t, leaves, cx);
      return ANY;
    }
    if (plain) {
      this.bindPattern(name, p.span, t, leaves, cx);
      return ANY;
    }
    if (t === 'error') return ANY;
    return fail(`${subject}, which can't be matched`, `bind it with a name, or skip it with _, and test it in a guard: ${name}(.., x) if x > 1.0 => ...`);
  }

  /** The patterns for a variant's or a struct's fields, or null after an error. */
  fieldPatterns(p, what, fields, leavesOf, cx) {
    const n = fields.length;
    if (p.args.length > n || (!p.rest && p.args.length < n)) {
      const shown = fields.map((f) => (f.unnamed ? f.type : f.name)).join(', ');
      const sketch = (a) => (a.kind === 'PName' && a.path.length === 1 && a.args === null ? a.path[0] : '_');
      const word = p.kind === 'PTuple' ? 'element' : 'field';
      this.err(`${what} has ${n} ${word}${n === 1 ? '' : 's'} (${shown}), but the pattern has ${p.args.length}`, p.span,
        p.args.length < n ? `use .. to skip the rest: ${p.kind === 'PTuple' ? '' : what}(${[...p.args.map(sketch), '..'].join(', ')})` : undefined);
      cx.node.patternError = true;
      return null;
    }
    return fields.map((f, i) => (i < p.args.length ? this.lowerPattern(p.args[i], f.type, leavesOf(i), { ...cx, top: false }) : ANY));
  }

  bindPattern(name, span, type, leaves, cx) {
    const { arm, node } = cx;
    if (cx.inAlt) {
      // still declared (once), so the arm's body doesn't also hear about an unknown name
      if (!node.altBindError) this.err(`a pattern with '|' can't bind names`, span, 'give each alternative its own arm, or use _ for the fields');
      node.altBindError = true;
      node.patternError = true;
      if (!arm.bindings.some((b) => b.name === name)) arm.bindings.push({ name, type, leaves, span });
      return;
    }
    if (arm.bindings.some((b) => b.name === name)) {
      this.err(`'${name}' is bound twice in this pattern`, span);
      node.patternError = true;
      return;
    }
    arm.bindings.push({ name, type, leaves, span });
  }

  rangeBound(b, node) {
    if (b.value !== undefined) return b.value;
    const sym = this.lookup(b.name);
    if (!sym || sym.kind !== 'const') {
      this.err(sym ? `'${b.name}' isn't a constant, so it can't be the end of a range` : `unknown constant '${b.name}'`, b.span);
      node.patternError = true;
      return null;
    }
    this.resolveConst(sym);
    if (sym.type !== 'int') {
      if (sym.type !== 'error') this.err(`the ends of a range must be ints, but '${b.name}' is ${article(sym.type)}`, b.span);
      node.patternError = true;
      return null;
    }
    return sym.value;
  }
}

/** The leaves of an enum value: its tag, then its fields' leaves in their slots, zeros elsewhere. */
export function enumValue(E, v, vals) {
  const leaves = E.leafTypes.map(zeroValue);
  leaves[0] = v.tag;
  v.fields.forEach((f, i) => {
    const fv = isAggregate(f.type) ? vals[i] : [vals[i]];
    v.fieldLeaves[i].forEach((leaf, k) => (leaves[leaf] = fv[k]));
  });
  return leaves;
}

/** How a variant is written: Circle(center, radius), or Circle(..) as a pattern. */
// ------------------------------------------------------------------ patterns

const ANY = { k: 'any' };

/** Top-level alternatives, with parenthesized ones taken apart. */
function flattenOr(p) {
  return p.kind === 'POr' ? p.alts.flatMap(flattenOr) : [p];
}

/** Names a pattern would bind, for a match on a value with an error. */
function patternNames(p) {
  if (p.kind === 'PAt') return [{ name: p.name, span: p.span }, ...patternNames(p.pat)];
  if (p.kind === 'POr') return p.alts.flatMap(patternNames);
  if (p.kind === 'PTuple') return p.args.flatMap(patternNames);
  if (p.kind !== 'PName') return [];
  if (p.args) return p.args.flatMap(patternNames);
  return p.path.length === 1 ? [{ name: p.path[0], span: p.span }] : [];
}

const leafRange = (from, n) => [...Array(n).keys()].map((i) => from + i);

function patternsOf(t) {
  if (t === 'int') return 'its patterns are numbers like 1, ranges like 1..=5, or _';
  if (t === 'bool') return 'its patterns are true, false or _';
  if (isEnum(t)) return `${t.name}'s variants are: ${t.variants.map((v) => v.name).join(', ')}; _ matches anything`;
  if (isStruct(t)) return `its pattern is ${t.name}(...) with a pattern for each field`;
  return `bind it with a name and test it in a guard, or skip it with _`;
}

function guardNote(node) {
  return node.arms.some((a) => a.guard) ? ` (arms with an 'if' guard don't count, since the guard may be false)` : '';
}

/** The values of the scrutinee's first leaf a top-level pattern tree takes. */
function topCases(q, space) {
  if (q.k === 'or') return q.alts.flatMap((a) => topCases(a, space));
  if (q.k === 'ints') return q.cases;
  if (q.k === 'ctor') return [[q.c, q.c]];
  return [space];
}

const allOf = (parts) => {
  const ps = parts.filter(Boolean).flatMap((x) => (x.and ? x.and : [x]));
  return ps.length === 0 ? null : ps.length === 1 ? ps[0] : { and: ps };
};
const anyOf = (parts) => (parts.some((x) => !x) ? null : parts.length === 1 ? parts[0] : { or: parts.flatMap((x) => (x.or ? x.or : [x])) });

/**
 * What a pattern tree asks of the scrutinee's leaves, for codegen: { leaf,
 * cases } (that leaf's int lies in one of the intervals), { and: [...] },
 * { or: [...] }, or null for no test. With `inner`, leaves out the test of
 * the top value itself, which the arm's `cases` already make.
 */
function patTest(q, t, leaves, inner = false) {
  if (q.k === 'any') return null;
  if (q.k === 'or') {
    // each alternative checks its own top value, unless none needs more than that
    if (inner && q.alts.every((a) => !patTest(a, t, leaves, true))) return null;
    return anyOf(q.alts.map((a) => patTest(a, t, leaves)));
  }
  if (q.k === 'ints') {
    const full = t === 'bool' ? [0, 1] : [INT_MIN, INT_MAX];
    if (inner || (q.cases.length === 1 && q.cases[0][0] === full[0] && q.cases[0][1] === full[1])) return null;
    return { leaf: leaves[0], cases: q.cases };
  }
  if (isStruct(t)) {
    return allOf(q.args.map((a, i) => patTest(a, t.fields[i].type, leafRange(t.fieldLeaf[i], leafCount(t.fields[i].type)).map((j) => leaves[j]))));
  }
  const v = t.variants[q.c];
  const own = inner || t.variants.length === 1 ? null : { leaf: leaves[0], cases: [[q.c, q.c]] };
  return allOf([own, ...q.args.map((a, i) => patTest(a, v.fields[i].type, v.fieldLeaves[i].map((j) => leaves[j])))]);
}

/** A pattern tree as Kiln source: Move(Left, _), (..=-1 | 10..), Shape.Empty (with `prefix`). */
function formatPat(q, t, prefix = false, nested = false) {
  if (q.k === 'any') return '_';
  if (q.k === 'ints') {
    if (t === 'bool') return q.cases.length === 1 && q.cases[0][0] === q.cases[0][1] ? `${q.cases[0][0] === 1}` : '_';
    const parts = q.cases.map(([lo, hi]) => {
      if (lo === hi) return `${lo}`;
      if (lo === INT_MIN && hi === INT_MAX) return '_';
      if (lo === INT_MIN) return `..=${hi}`;
      if (hi === INT_MAX) return `${lo}..`;
      return `${lo}..=${hi}`;
    });
    return parts.length > 1 && nested ? `(${parts.join(' | ')})` : parts.join(' | ');
  }
  if (isStruct(t)) return `${t.tuple ? '' : t.baseName ?? t.name}(${q.args.map((a, i) => formatPat(a, t.fields[i].type, false, true)).join(', ')})`;
  const v = t.variants[q.c];
  const name = prefix ? `${t.baseName ?? t.name}.${v.name}` : v.name;
  if (!v.fields.length) return name;
  if (q.args.every((a) => a.k === 'any')) return `${name}(..)`;
  return `${name}(${q.args.map((a, i) => formatPat(a, v.fields[i].type, false, true)).join(', ')})`;
}

const TOO_COMPLEX = new Error('match too complex');
const MAX_STEPS = 200000;

/**
 * The usefulness algorithm (Maranget, "Warnings for pattern matching"):
 * `witnesses(rows, q, types)` lists up to `limit` values, as pattern trees,
 * that the patterns q match and none of the rows do. No witness for q means
 * its arm can never run; witnesses for [_] are the values a match misses.
 * Ints and bools are split into intervals no pattern in the column cuts.
 */
class Exhaustiveness {
  constructor() {
    this.steps = 0;
  }

  witnesses(rows, q, types, limit) {
    if (++this.steps > MAX_STEPS) throw TOO_COMPLEX;
    if (!types.length) return rows.length ? [] : [[]];
    const [h, ...qr] = q;
    if (h.k === 'or') {
      const out = [];
      for (const a of h.alts) {
        if (out.length >= limit) break;
        out.push(...this.witnesses(rows, [a, ...qr], types, limit - out.length));
      }
      return out;
    }
    rows = expandRows(rows);
    const [t, ...tr] = types;
    const heads = rows.map((r) => r[0]).filter((p) => p.k !== 'any');
    const defaults = () => rows.filter((r) => r[0].k === 'any').map((r) => r.slice(1));
    const ints = t === 'int' ? [INT_MIN, INT_MAX] : t === 'bool' ? [0, 1] : null;
    if (h.k === 'ctor') return this.ctor(rows, h.c, h.args, qr, t, tr, limit);
    if (h.k === 'ints') return this.segments(rows, split(h.cases, heads), qr, tr, limit);
    // q starts with _: when the column names no values, the rest decides;
    // otherwise go through every value, so that all the missing ones show up,
    // not just those no pattern names
    if (!heads.length) return this.witnesses(defaults(), qr, tr, limit).map((w) => [ANY, ...w]);
    if (ints) return this.segments(rows, split([ints], heads), qr, tr, limit);
    const n = isEnum(t) ? t.variants.length : isStruct(t) ? 1 : 0;
    if (!n) return this.witnesses(defaults(), qr, tr, limit).map((w) => [ANY, ...w]);
    const out = [];
    for (let c = 0; c < n && out.length < limit; c++) out.push(...this.ctor(rows, c, argTypes(t, c).map(() => ANY), qr, t, tr, limit - out.length));
    return out;
  }

  /** Witnesses that start with constructor c (a variant's tag, or 0 for a struct). */
  ctor(rows, c, args, qr, t, tr, limit) {
    const ats = argTypes(t, c);
    const k = ats.length;
    const spec = [];
    for (const r of rows) {
      if (r[0].k === 'any') spec.push([...ats.map(() => ANY), ...r.slice(1)]);
      else if (r[0].c === c) spec.push([...r[0].args, ...r.slice(1)]);
    }
    return this.witnesses(spec, [...args, ...qr], [...ats, ...tr], limit).map((w) => [{ k: 'ctor', c, args: w.slice(0, k) }, ...w.slice(k)]);
  }

  /** Witnesses for each interval of ints, merging intervals whose rest is the same. */
  segments(rows, segs, qr, tr, limit) {
    const byRest = new Map();
    let count = 0;
    for (const seg of segs) {
      if (count >= limit) break;
      const spec = rows.filter((r) => r[0].k === 'any' || r[0].cases.some(([lo, hi]) => lo <= seg[0] && seg[1] <= hi)).map((r) => r.slice(1));
      for (const w of this.witnesses(spec, qr, tr, limit - count)) {
        const key = JSON.stringify(w);
        if (!byRest.has(key)) {
          byRest.set(key, { cases: [], rest: w });
          count++;
        }
        byRest.get(key).cases.push(seg);
      }
    }
    return [...byRest.values()].map(({ cases, rest }) => [{ k: 'ints', cases: mergeIntervals(cases) }, ...rest]);
  }
}

function argTypes(t, c) {
  if (isStruct(t)) return t.fields.map((f) => f.type);
  return t.variants[c].fields.map((f) => f.type);
}

/** Rows with an or-pattern first become one row per alternative. */
function expandRows(rows) {
  if (!rows.some((r) => r[0].k === 'or')) return rows;
  const out = [];
  for (const r of rows) {
    if (r[0].k === 'or') out.push(...expandRows(r[0].alts.map((a) => [a, ...r.slice(1)])));
    else out.push(r);
  }
  return out;
}

/** Cut the intervals `base` wherever an interval of the patterns `heads` starts or ends. */
function split(base, heads) {
  const cuts = new Set();
  for (const p of heads) {
    for (const [lo, hi] of p.cases) {
      cuts.add(lo);
      if (hi < INT_MAX) cuts.add(hi + 1);
    }
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const out = [];
  for (const [lo, hi] of base) {
    let start = lo;
    for (const c of sorted) {
      if (c > start && c <= hi) {
        out.push([start, c - 1]);
        start = c;
      }
    }
    out.push([start, hi]);
  }
  return out;
}

/** 'let' to 'var' where `sym` was declared, if it was declared with a plain let. */
function letToVar(sym) {
  const kw = sym.kind === 'local' ? sym.kw : sym.decl?.kw;
  if (kw?.text !== 'let') return undefined;
  return { title: `Declare '${sym.name}' with 'var'`, edits: [{ start: kw.start, end: kw.end, old: 'let', text: 'var' }] };
}

/** `text` after the expression `e`, in parentheses unless it binds tighter than any operator. */
function appendFix(e, text, title) {
  const { start, end } = e.span ?? {};
  if (start === undefined || end <= start) return undefined;
  if (e.kind === 'Binary' || e.kind === 'Ternary') return { title, edits: [{ start, end: start, text: '(' }, { start: end, end, text: `)${text}` }] };
  return { title, edits: [{ start: end, end, text }] };
}

/** x as float, (a + b) as int */
function castFix(e, want) {
  return appendFix(e, ` as ${want}`, `Convert with 'as ${want}'`);
}

function variantSketch(v, asPattern, enumName) {
  const name = enumName ? `${enumName}.${v.name}` : v.name;
  if (!v.fields.length) return name;
  if (asPattern) return `${name}(..)`;
  return `${name}(${v.fields.map((f) => (f.unnamed ? f.type : f.name)).join(', ')})`;
}

/** Sort and merge [lo, hi] intervals. */
function mergeIntervals(list) {
  const out = [];
  for (const [lo, hi] of [...list].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}

/** The parts of the intervals `a` that the merged intervals `b` don't cover. */
function subtract(a, b) {
  const out = [];
  for (const [l, hi] of a) {
    let lo = l;
    for (const [blo, bhi] of b) {
      if (bhi < lo || blo > hi) continue;
      if (blo > lo) out.push([lo, blo - 1]);
      lo = bhi + 1;
      if (lo > hi) break;
    }
    if (lo <= hi) out.push([lo, hi]);
  }
  return out;
}

/** Intervals of values, in words: Circle, true, 3, 5..=9, ints below 0. */
function describeValues(cases, st) {
  if (isEnum(st)) return cases.flatMap(([lo, hi]) => st.variants.slice(lo, hi + 1).map((v) => v.name));
  if (st === 'bool') return cases.flatMap(([lo, hi]) => ['false', 'true'].slice(lo, hi + 1));
  return cases.map(([lo, hi]) => {
    if (lo === hi) return `${lo}`;
    if (lo === INT_MIN && hi === INT_MAX) return 'every int';
    if (lo === INT_MIN) return `ints below ${hi + 1}`;
    if (hi === INT_MAX) return `ints from ${lo} up`;
    return `${lo}..=${hi}`;
  });
}

/** "a", "a and b", "a, b and c", "a, b, c, d and 2 more" */
function listText(items) {
  const shown = items.length > 5 ? [...items.slice(0, 4), `${items.length - 4} more`] : items;
  return shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** The host function that prints one leaf (for a vector: one lane). */
export function printImport(t) {
  if (t === 'f32x4') return '__print_f32';
  if (isVector(t)) return `__print_${laneType(t)[0]}`;
  return `__print_${t[0]}`;
}

/** The span of text[offset, offset + length) inside a `raw string` literal at `span`. */
/** A short fingerprint of a map's cells as written, so a live edit can tell whether they changed. */
function cellsKey(cells) {
  let h = 0x811c9dc5;
  for (const c of cells) h = Math.imul(h ^ (c + 1), 0x01000193) >>> 0;
  return h.toString(36);
}

function spanIn(span, text, offset, length) {
  let line = span.line;
  let col = span.col + 1;
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n') {
      line++;
      col = 1;
    } else col++;
  }
  const start = span.start + 1 + offset;
  return { start, end: start + Math.max(length, 1), line, col };
}

function article(t) {
  return `${/^([aeiou]|f\d)/i.test(String(t)) ? 'an' : 'a'} ${t}`; // "an f32x4" is read "an eff..."
}

function zeroValue(t) {
  if (isAggregate(t)) return t.leafTypes.map(zeroValue);
  if (isVector(t)) return lanesOf(t, zeroValue(laneType(t)));
  return t === 'bool' ? false : t === 'str' ? '' : 0;
}

const inWords = (n) => ({ 2: 'two', 4: 'four' })[n];

/** `x` in every lane of a `V`. */
const lanesOf = (V, x) => Array.from({ length: laneCount(V) }, () => x);

/** Normalize a lane value the way the vector stores it (f32 rounding for f32x4). */
export function laneValue(V, x) {
  if (V === 'f32x4') return Math.fround(x);
  if (V === 'i32x4') return x | 0;
  if (V === 'f64x2') return +x;
  return !!x;
}

function negateValue(t, v) {
  if (t === 'int') return -v | 0;
  if (t === 'float') return -v;
  return v.map((x) => laneValue(t, -x));
}

/** One f32 operation, rounded like the hardware does it. */
function f32op(op, a, b) {
  if (op === '%') {
    // f32x4 has no remainder: a - trunc(a / b) * b, each step rounded to f32
    const q = Math.trunc(Math.fround(a / b));
    return Math.fround(a - Math.fround(q * b));
  }
  return Math.fround(evalBinary(op, 'float', a, b));
}

/** Fold a binary operator on vectors; a scalar operand fills all four lanes. */
export function evalVector(op, V, l, r) {
  const lane = laneType(V);
  const L = (i) => (Array.isArray(l) ? l[i] : laneValue(V, l));
  const R = (i) => (Array.isArray(r) ? r[i] : SHIFT.has(op) ? r : laneValue(V, r));
  return lanesOf(V, 0).map((_, i) => {
    if (COMPARE.has(op) || EQUALITY.has(op)) return evalBinary(op, lane, L(i), R(i));
    if (V === 'f32x4') return f32op(op, L(i), R(i));
    return laneValue(V, evalBinary(op, lane, L(i), R(i)));
  });
}

const bitsView = new DataView(new ArrayBuffer(4));

/** Fold a lane-wise intrinsic. Returns undefined to leave it to run time. */
function foldVectorIntrinsic(name, overload, args) {
  if (name === 'any') return args[0].some(Boolean);
  if (name === 'all') return args[0].every(Boolean);
  if (name === 'to_bits' || name === 'from_bits') {
    const out = args[0].map((x) => {
      if (name === 'to_bits') {
        bitsView.setFloat32(0, x);
        return bitsView.getInt32(0);
      }
      bitsView.setInt32(0, x);
      return bitsView.getFloat32(0);
    });
    // WebAssembly doesn't fix the sign and payload of a NaN (and JavaScript
    // numbers don't keep them), so lanes that are NaN are left to run time.
    return (name === 'to_bits' ? args[0] : out).some(Number.isNaN) ? undefined : out;
  }
  const V = overload[1];
  const lanes = args.map((a) => (Array.isArray(a) ? a : lanesOf(V, laneValue(V, a))));
  const [a, b, c] = lanes;
  return lanesOf(V, 0).map((_, i) => {
    let v;
    if (name === 'abs') v = Math.abs(a[i]);
    else if (name === 'min') v = Math.min(a[i], b[i]);
    else if (name === 'max') v = Math.max(a[i], b[i]);
    else if (name === 'clamp') v = Math.min(Math.max(a[i], b[i]), c[i]);
    else if (name === 'round') v = nearest(a[i]);
    else v = FOLDABLE[name](a[i]);
    return laneValue(V, v);
  });
}

function isArrayDecl(item) {
  return item.kind === 'Global' && !item.unpack && (item.type?.kind === 'ArrayType' || item.init?.kind === 'ArrayLit');
}

function describeTarget(t) {
  if (t.kind === 'Ident') return t.name;
  if (t.kind === 'Field') return `${describeTarget(t.target)}.${t.name}`;
  if (t.kind === 'Index') return `${describeTarget(t.target)}[...]`;
  return '(value)';
}

export function evalBinary(op, t, l, r) {
  if (t === 'int') {
    switch (op) {
      case '+': return (l + r) | 0;
      case '-': return (l - r) | 0;
      case '*': return Math.imul(l, r);
      case '/': return (l / r) | 0;
      case '%': return (l % r) | 0;
      case '&': return l & r;
      case '|': return l | r;
      case '^': return l ^ r;
      case '<<': return l << (r & 31);
      case '>>': return l >> (r & 31);
      case '>>>': return (l >>> (r & 31)) | 0;
    }
  } else if (t === 'float') {
    switch (op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return l / r;
      case '%': return l - r * Math.trunc(l / r);
    }
  } else if (t === 'bool') {
    switch (op) {
      case '&&': case '&': return l && r;
      case '||': case '|': return l || r;
      case '^': return l !== r;
    }
  }
  switch (op) {
    case '==': return l === r;
    case '!=': return l !== r;
    case '<': return l < r;
    case '<=': return l <= r;
    case '>': return l > r;
    case '>=': return l >= r;
  }
  throw new Error(`cannot fold ${op} on ${t}`);
}

export function castValue(v, from, to) {
  if (from === to) return v;
  if (to === 'float') return from === 'bool' ? (v ? 1 : 0) : v;
  if (to === 'int') return from === 'bool' ? (v ? 1 : 0) : satTrunc(v);
  if (to === 'bool') return v !== 0;
  throw new Error(`bad cast ${from} -> ${to}`);
}

/** Does control never reach the end of this statement: does it always return, break or continue? */
export function alwaysLeaves(s) {
  switch (s.kind) {
    case 'Return':
    case 'Break':
    case 'Continue':
      return true;
    case 'Block':
      if (s.ifChain) return !!s.ifChain.else && alwaysLeaves(s.ifChain.then) && alwaysLeaves(s.ifChain.else);
      return s.body.some(alwaysLeaves);
    case 'If':
      return !!s.else && alwaysLeaves(s.then) && alwaysLeaves(s.else);
    case 'Match':
      return s.arms.length > 0 && s.arms.every((a) => alwaysLeaves(a.body));
  }
  return returns(s);
}

/** Does control never fall off the end of this statement? */
export function returns(s) {
  switch (s.kind) {
    case 'Return':
      return true;
    case 'Block':
      // if let ... && ... { A } else { B }: through a flag, so it returns when A and B do
      if (s.ifChain) return !!s.ifChain.else && returns(s.ifChain.then) && returns(s.ifChain.else);
      return s.body.some(returns);
    case 'If':
      return !!s.else && returns(s.then) && returns(s.else);
    case 'While':
      return s.cond.constValue === true && !hasBreak(s.body, s.label);
    case 'Match':
      // a match handles every value (the checker makes sure), so it returns if every arm does
      return s.arms.length > 0 && s.arms.every((a) => returns(a.body));
  }
  return false;
}

/**
 * Can `s` break out of the loop labeled `label` (null for one without a label) to
 * the code after it? A plain break inside a nested loop belongs to that loop, and
 * one naming another loop goes further out than this loop's end.
 */
function hasBreak(s, label = null, nested = false) {
  switch (s.kind) {
    case 'Break':
      return s.label ? s.label === label : !nested;
    case 'Block':
      return s.body.some((x) => hasBreak(x, label, nested));
    case 'If':
      return hasBreak(s.then, label, nested) || (!!s.else && hasBreak(s.else, label, nested));
    case 'Match':
      return s.arms.some((a) => hasBreak(a.body, label, nested));
    case 'While':
    case 'For':
    case 'ForEach':
      return !!label && hasBreak(s.body, label, true);
  }
  return false;
}
