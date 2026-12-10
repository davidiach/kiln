// Parser: tokens -> AST.
//
// Recursive descent for statements and declarations, precedence climbing for
// binary operators. Every node carries `span` for error reporting.

import { CompileError } from './errors.js';

// Binding power of binary operators (higher binds tighter). Bitwise operators
// bind tighter than comparisons, as in Rust, so `x & 1 == 1` means `(x & 1) == 1`.
const BINARY_PREC = {
  '||': 1,
  '&&': 2,
  '==': 3, '!=': 3,
  '<': 4, '<=': 4, '>': 4, '>=': 4,
  '|': 5,
  '^': 6,
  '&': 7,
  '<<': 8, '>>': 8, '>>>': 8,
  '+': 9, '-': 9,
  '*': 10, '/': 10, '%': 10,
};

// Operators a struct can define in an impl block: fn +(self, o: T) -> T
export const OVERLOADABLE = new Set(['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=']);

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);

const join = (a, b) => ({ start: a.start, end: b.end, line: a.line, col: a.col });

const TYPE_WORDS = new Set(['int', 'float', 'bool', 'str', 'f32x4', 'i32x4', 'boolx4', 'f64x2', 'boolx2']);

const typeTextOf = (n) => (n.kind === 'TypeName' ? n.name : 'type');

/** Does this type node look like a type, rather than a variable? Types are built in or Capitalized. */
function typeLike(n) {
  if (n.kind === 'TupleType') return n.elems.every(typeLike);
  if (n.kind === 'TypeName') return (TYPE_WORDS.has(n.name) || /^[A-Z]/.test(n.name)) && (n.args ?? []).every(typeLike);
  if (n.kind === 'SliceType') return typeLike(n.elem);
  return n.kind === 'FnType';
}

/** The `_ => ...` arm that if let, while let and let ... else add for when the pattern doesn't match. */
function fallbackArm(body, span) {
  return { patterns: [{ kind: 'PWild', span }], guard: null, body, span, arrowSpan: span, fallback: true };
}

export function parse(tokens) {
  return new Parser(tokens).program();
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.p = 0;
    // tokens split in two to close type arguments ('>>' -> '>' '>'), so a failed attempt can undo them
    this.splits = [];
    // the '<' and '>' tokens around type parameters and arguments, marked for the formatter
    this.angles = [];
  }

  /** Mark a '<' or '>' as a type angle bracket, not less-than or greater-than. */
  angle(tok) {
    tok.angle = true;
    this.angles.push(tok);
    return tok;
  }

  /**
   * Run `f`; if it throws a syntax error or returns null, put the parser back
   * where it was and return null. Used where '<' may open type arguments
   * or may be less-than.
   */
  attempt(f) {
    const p = this.p;
    const mark = this.splits.length;
    const angles = this.angles.length;
    let r = null;
    try {
      r = f();
    } catch (err) {
      if (!(err instanceof CompileError)) throw err;
    }
    if (r) return r;
    while (this.angles.length > angles) delete this.angles.pop().angle;
    while (this.splits.length > mark) {
      const { at, tok } = this.splits.pop();
      this.tokens.splice(at, 2, tok);
    }
    this.p = p;
    return null;
  }

  /** The '>' closing type arguments. '>>' (and '>=', '>>=' ...) is split, so Box<Box<int>> works. */
  closeAngle(context) {
    const t = this.peek();
    if (t.kind === 'punct' && t.text.length > 1 && t.text.startsWith('>')) {
      const a = { ...t, text: '>', end: t.start + 1 };
      const b = { ...t, text: t.text.slice(1), start: t.start + 1, col: t.col + 1 };
      this.tokens.splice(this.p, 1, a, b);
      this.splits.push({ at: this.p, tok: t });
    }
    return this.angle(this.expect('>', context));
  }

  /** <T, U> after the name of a struct, enum or function: its type parameters. */
  typeParams(what) {
    if (!this.is('<')) return null;
    const open = this.angle(this.next());
    const params = [];
    while (!this.is('>')) {
      const t = this.ident('a type parameter name, like T');
      if (params.some((q) => q.name === t.text)) throw this.error(`type parameter '${t.text}' is declared twice`, t);
      params.push({ name: t.text, span: t });
      if (!this.eat(',')) break;
    }
    if (!params.length) throw this.error(`${what} needs at least one type parameter between '<' and '>', like <T>`, open);
    this.closeAngle('to close the type parameters');
    return params;
  }

  /** <int, Vec2>: type arguments. */
  typeArgs() {
    this.angle(this.expect('<'));
    const args = [this.type()];
    while (this.eat(',')) args.push(this.type());
    const close = this.closeAngle('to close the type arguments');
    return { args, close };
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.p + offset, this.tokens.length - 1)];
  }
  prev() {
    return this.tokens[this.p - 1];
  }
  next() {
    const t = this.tokens[this.p];
    if (t.kind !== 'eof') this.p++;
    return t;
  }
  is(text) {
    const t = this.peek();
    return (t.kind === 'punct' || t.kind === 'keyword') && t.text === text;
  }
  eat(text) {
    if (this.is(text)) {
      this.next();
      return true;
    }
    return false;
  }
  describe(t) {
    if (t.kind === 'eof') return 'end of file';
    return `'${t.text}'`;
  }
  error(msg, tok = this.peek(), hint, fix) {
    return new CompileError(msg, { start: tok.start, end: tok.end, line: tok.line, col: tok.col }, hint, fix);
  }
  expect(text, context) {
    if (this.is(text)) return this.next();
    const t = this.peek();
    // A missing ';' is best reported right after the previous token.
    if ((text === ';' || text === ')') && this.p > 0) {
      const pt = this.prev();
      const at = { start: pt.end, end: pt.end + 1, line: pt.line, col: pt.col + (pt.end - pt.start) };
      const fix = text === ';' ? { title: "Add ';'", edits: [{ start: pt.end, end: pt.end, text: ';' }] } : undefined;
      throw new CompileError(`expected '${text}'${context ? ' ' + context : ''}, found ${this.describe(t)}`, at, undefined, fix);
    }
    throw this.error(`expected '${text}'${context ? ' ' + context : ''}, found ${this.describe(t)}`, t);
  }
  ident(what = 'a name') {
    const t = this.peek();
    if (t.kind === 'ident') return this.next();
    if (t.kind === 'keyword') throw this.error(`'${t.text}' is a reserved keyword and can't be used as ${what}`, t);
    throw this.error(`expected ${what}, found ${this.describe(t)}`, t);
  }

  // ---------------------------------------------------------------- items

  program() {
    const items = [];
    this.lifted = []; // functions written as values, lifted out to the top level
    this.lambdas = new Map(); // how many each item has, for their names
    while (this.peek().kind !== 'eof') {
      this.owner = null;
      this.typeScope = []; // type parameters a function written as a value can't use
      const item = this.item();
      if (item.kind === 'Multi') items.push(...item.stmts);
      else items.push(item);
      items.push(...this.lifted.splice(0));
    }
    return { kind: 'Program', items };
  }

  item() {
    const t = this.peek();
    if (this.is('export')) {
      this.next();
      if (!this.is('fn')) throw this.error("only functions can be exported: expected 'fn' after 'export'");
      return this.fn(true, t);
    }
    if (this.is('fn')) return this.fn(false, t);
    if (this.is('let') || this.is('var')) return this.global();
    if (this.is('const')) return this.constDecl();
    if (this.is('struct')) return this.structDecl();
    if (this.is('enum')) return this.enumDecl();
    if (this.is('impl')) return this.implBlock();
    throw this.error(`expected a function, 'struct', 'enum', 'impl', 'let', 'var' or 'const' at top level, found ${this.describe(t)}`, t);
  }

  /** impl Name { fn method(self, ...) { } ... } */
  implBlock() {
    const kw = this.expect('impl');
    const typeParams = this.typeParams('impl');
    const nameTok = this.ident('a struct or enum name');
    const targetArgs = this.is('<') ? this.typeArgs().args : null;
    const open = this.expect('{', `after 'impl ${nameTok.text}${targetArgs ? '<...>' : ''}'`);
    const methods = [];
    this.implTypes = typeParams?.map((p) => p.name) ?? [];
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') throw this.error("unclosed impl block: expected '}'", open);
      if (this.is('export')) throw this.error("methods can't be exported; export a plain function that calls the method instead");
      if (!this.is('fn')) throw this.error(`only methods ('fn ...') can go inside an impl block, found ${this.describe(this.peek())}`);
      this.implTarget = nameTok.text;
      methods.push(this.fn(false, this.peek(), true));
      this.implTarget = null;
    }
    this.next();
    this.implTypes = [];
    return { kind: 'Impl', target: nameTok.text, targetSpan: nameTok, typeParams, targetArgs, methods, span: kw };
  }

  structDecl() {
    this.expect('struct');
    const nameTok = this.ident('a struct name');
    const typeParams = this.typeParams('a struct');
    const open = this.peek();
    if (this.is('(')) throw this.error(`struct fields go in braces: struct ${nameTok.text} { x: float, y: float }`);
    this.expect('{', `after 'struct ${nameTok.text}'`);
    const fields = [];
    while (!this.is('}')) {
      const fTok = this.ident('a field name');
      this.expect(':', `after field '${fTok.text}' (fields need a type, like '${fTok.text}: float')`);
      const type = this.type();
      fields.push({ name: fTok.text, type, span: fTok });
      if (this.is(';')) throw this.error("separate struct fields with ',' rather than ';'");
      if (!this.eat(',')) break;
    }
    if (this.peek().kind === 'eof') throw this.error("unclosed struct: expected '}'", open);
    this.expect('}', 'to close the struct');
    return { kind: 'Struct', name: nameTok.text, nameSpan: nameTok, typeParams, fields, span: nameTok };
  }

  /**
   * enum Shape { Circle(center: Vec2, radius: float), Rect(min: Vec2, max: Vec2), Empty }
   * Fields may be named or not: Circle(Vec2, float) is fine too.
   */
  enumDecl() {
    this.expect('enum');
    const nameTok = this.ident('an enum name');
    const typeParams = this.typeParams('an enum');
    const open = this.peek();
    this.expect('{', `after 'enum ${nameTok.text}'`);
    const variants = [];
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') throw this.error("unclosed enum: expected '}'", open);
      const vTok = this.ident('a variant name');
      const fields = [];
      if (this.is('{')) throw this.error(`a variant's fields go in parentheses: ${vTok.text}(x: float, y: float)`);
      if (this.eat('(')) {
        while (!this.is(')')) {
          const t0 = this.peek();
          const t1 = this.peek(1);
          if (t0.kind === 'ident' && t1.kind === 'punct' && t1.text === ':') {
            this.next();
            this.next();
            fields.push({ name: t0.text, type: this.type(), span: t0 });
          } else {
            const type = this.type();
            fields.push({ name: String(fields.length), type, span: type.span, unnamed: true });
          }
          if (!this.eat(',')) break;
        }
        this.expect(')', `to close the fields of '${vTok.text}'`);
      }
      variants.push({ name: vTok.text, fields, span: vTok });
      if (this.is(';')) throw this.error("separate variants with ',' rather than ';'");
      if (!this.eat(',')) break;
    }
    if (this.peek().kind === 'eof') throw this.error("unclosed enum: expected '}'", open);
    this.expect('}', 'to close the enum');
    return { kind: 'Enum', name: nameTok.text, nameSpan: nameTok, typeParams, variants, span: nameTok };
  }

  /**
   * fn(t: float) -> float { return t * t; } where a value goes: a function with no
   * name, lifted out to the top level after the item it's in. Its name, like
   * main#fn1 (the first in main), can't clash with one you write, and stays the
   * same when other code changes, so a live edit keeps a global that holds it.
   */
  lambda() {
    const t = this.peek();
    if (this.peek(1).kind === 'ident') {
      throw this.error('a function written as a value has no name', this.peek(1), `drop '${this.peek(1).text}': fn(...) { ... }`);
    }
    if (this.peek(1).text === '<') throw this.error("a function written as a value can't have type parameters", this.peek(1), 'declare it at the top level: fn name<T>(...) { ... }');
    const owner = this.owner ?? 'top';
    const n = (this.lambdas.get(owner) ?? 0) + 1;
    this.lambdas.set(owner, n);
    // in the order they start, so one written inside another is checked after it
    const slot = this.lifted.push(null) - 1;
    const decl = this.fn(false, t, false, `${owner}#fn${n}`);
    decl.outerTypes = this.typeScope;
    this.lifted[slot] = decl;
    return { kind: 'Ident', name: decl.name, span: t, lambda: decl };
  }

  fn(exported, startTok, isMethod = false, anonymous = null) {
    if (anonymous) return this.fnRest(exported, startTok, false, { ...this.expect('fn'), text: anonymous }, anonymous);
    this.expect('fn');
    const op = this.peek();
    const isOperator = isMethod && op.kind === 'punct' && OVERLOADABLE.has(op.text);
    if (!isMethod && op.kind === 'punct' && OVERLOADABLE.has(op.text)) {
      throw this.error(`operators can only be defined for a struct, inside its impl block: impl T { fn ${op.text}(self, o: T) -> T { ... } }`);
    }
    const nameTok = isOperator ? this.next() : this.ident(isMethod ? 'a method name' : 'a function name');
    // what a function written inside this one is named after
    this.owner = isMethod ? `${this.implTarget}.${nameTok.text}` : nameTok.text;
    return this.fnRest(exported, startTok, isMethod, nameTok, null, isOperator);
  }

  fnRest(exported, startTok, isMethod, nameTok, anonymous, isOperator = false) {
    if (isMethod && this.is('<')) {
      throw this.error("methods can't have type parameters of their own", this.peek(),
        'put them on the impl instead: impl<T> Box<T> { ... }, or make it a plain function: fn name<T>(...)');
    }
    const typeParams = isMethod || anonymous ? null : this.typeParams('a function');
    if (!anonymous) this.typeScope = [...(isMethod ? this.implTypes ?? [] : []), ...(typeParams ?? []).map((p) => p.name)];
    this.expect('(', anonymous ? "after 'fn'" : 'after function name');
    const params = [];
    // A method's first parameter may be `self` (a copy of the value it's
    // called on) or `var self` (it may change that value).
    let self = null;
    let selfSpan = null;
    if (isMethod) {
      const t0 = this.peek();
      const t1 = this.peek(1);
      if (t0.kind === 'ident' && t0.text === 'self' && !(t1.kind === 'punct' && t1.text === ':')) {
        self = 'value';
        selfSpan = this.next();
      } else if (t0.kind === 'keyword' && t0.text === 'var' && t1.kind === 'ident' && t1.text === 'self') {
        this.next();
        self = 'var';
        selfSpan = this.next();
      }
      if (self && !this.is(')')) this.expect(',', "after 'self'");
    }
    while (!this.is(')')) {
      const t = this.peek();
      if (t.kind === 'ident' && t.text === 'self') {
        throw this.error(isMethod ? "'self' must be the first parameter" : "'self' can only be used in methods, inside an impl block");
      }
      const pTok = this.ident('a parameter name');
      this.expect(':', `after parameter '${pTok.text}' (parameters need a type, like '${pTok.text}: int')`);
      const type = this.type();
      params.push({ name: pTok.text, type, span: pTok });
      if (!this.eat(',')) break;
    }
    this.expect(')', 'to close the parameter list');
    let ret = null;
    if (this.eat('->')) ret = this.type();
    if (!this.is('{')) throw this.error(`expected '{' to start the body of ${anonymous ? 'the function' : `'${nameTok.text}'`}, found ${this.describe(this.peek())}`);
    const body = this.block();
    return {
      kind: 'Fn',
      name: nameTok.text,
      nameSpan: nameTok,
      anonymous: !!anonymous,
      typeParams,
      params,
      ret,
      body,
      exported,
      isOperator,
      self,
      selfSpan,
      span: join(startTok, nameTok),
      endSpan: this.prev(),
    };
  }

  global() {
    const kw = this.next();
    const mutable = kw.text === 'var';
    if (this.is('(')) {
      // let (a, b) = (1, 2); at the top level: a hidden constant holding the
      // tuple, and a constant (let) or global (var) for each name
      const m = this.unpackLet(kw, mutable, this.unpackNames(), true);
      for (const s of m.stmts) s.kind = 'Global';
      return m;
    }
    if (this.peek().kind === 'ident' && ['(', '.'].includes(this.peek(1).text)) {
      throw this.error('a pattern like this can only take a value apart inside a function', this.peek(),
        `at the top level, declare each global by itself, or take tuples apart: ${kw.text} (a, b) = (1, 2);`);
    }
    const nameTok = this.ident('a variable name');
    this.owner = nameTok.text;
    let type = null;
    let init = null;
    if (this.eat(':')) type = this.type();
    if (this.eat('=')) init = this.expr();
    this.expect(';', 'after declaration');
    return { kind: 'Global', mutable, name: nameTok.text, type, init, span: nameTok, kw };
  }

  constDecl() {
    this.expect('const');
    const nameTok = this.ident('a constant name');
    this.owner = nameTok.text;
    let type = null;
    if (this.eat(':')) type = this.type();
    if (!this.is('=')) throw this.error(`constant '${nameTok.text}' needs a value: const ${nameTok.text} = ...;`);
    this.next();
    const init = this.expr();
    this.expect(';', 'after constant');
    return { kind: 'Const', name: nameTok.text, type, init, span: nameTok };
  }

  type(speculative = false) {
    const t = this.peek();
    if (this.eat('fn')) {
      // fn(T, U) -> R: the type of a function value
      this.expect('(', "after 'fn' in a function type, like fn(int) -> int");
      const params = [];
      while (!this.is(')')) {
        params.push(this.type());
        if (!this.eat(',')) break;
      }
      let end = this.expect(')', 'to close the parameter types');
      let ret = null;
      if (this.eat('->')) {
        ret = this.type();
        end = ret.span;
      }
      return { kind: 'FnType', params, ret, span: join(t, end) };
    }
    if (this.is('(')) {
      // (int, float): a tuple
      this.next();
      const elems = [];
      while (!this.is(')')) {
        elems.push(this.type());
        if (!this.eat(',')) break;
      }
      const close = this.expect(')', 'to close the tuple type');
      if (elems.length < 2) {
        throw this.error(elems.length ? 'a tuple type needs at least two types' : "'()' isn't a type", t,
          elems.length ? `for a single ${typeTextOf(elems[0])}, leave out the parentheses` : 'a function that returns nothing has no -> at all');
      }
      return { kind: 'TupleType', elems, span: join(t, close) };
    }
    if (this.eat('[')) {
      const elem = this.type();
      // [T] is a slice: a view of (part of) an array
      if (this.is(']')) return { kind: 'SliceType', elem, span: join(t, this.next()) };
      this.expect(';', "in array type (arrays are written like [int; 16], slices like [int])");
      const size = this.expr();
      const end = this.expect(']', 'to close the array type');
      return { kind: 'ArrayType', elem, size, span: join(t, end) };
    }
    const nameTok = this.ident('a type');
    if (this.is('<')) {
      // Box<int>. After 'as' this may be a comparison instead: x as int < y
      const ta = speculative ? this.attempt(() => this.typeArgs()) : this.typeArgs();
      if (ta) return { kind: 'TypeName', name: nameTok.text, args: ta.args, span: join(nameTok, ta.close) };
    }
    return { kind: 'TypeName', name: nameTok.text, span: nameTok };
  }

  /**
   * After a name in an expression, '<' starts type arguments if what follows
   * reads as types and is followed by '(' or '.': first<int>(xs),
   * Option<int>.None. Otherwise it's less-than and nothing is consumed.
   */
  exprTypeArgs() {
    return this.attempt(() => {
      const ta = this.typeArgs();
      if (!ta.args.every(typeLike)) return null;
      return this.is('(') || this.is('.') ? ta : null;
    });
  }

  // ----------------------------------------------------------- statements

  block() {
    const open = this.expect('{');
    const body = [];
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') throw this.error("unclosed block: expected '}'", open);
      const st = this.statement();
      if (st.kind === 'Multi') body.push(...st.stmts);
      else body.push(st);
    }
    const close = this.next();
    return { kind: 'Block', body: this.letPatterns(body, close), span: open, endSpan: close };
  }

  /**
   * let Some(x) = o else { return; }; rest...  is  match o { Some(x) => { rest... }, _ => { return; } }
   * so the pattern's names exist for the rest of the block. Without 'else' the
   * pattern must always match (let Vec2(x, y) = v;), which the checker makes sure of.
   */
  letPatterns(body, close) {
    for (let i = body.length - 1; i >= 0; i--) {
      const s = body[i];
      if (s.kind !== 'LetPattern') continue;
      const rest = { kind: 'Block', body: body.slice(i + 1), span: s.span, endSpan: close };
      const arms = [{ patterns: [s.pattern], guard: null, body: rest, span: s.pattern.span, arrowSpan: s.span }];
      if (s.else) arms.push(fallbackArm(s.else, s.elseSpan));
      body.splice(i, body.length - i, { kind: 'Match', scrutinee: s.init, arms, isStmt: true, sugar: s.else ? 'let-else' : 'let', span: s.span, endSpan: close });
    }
    return body;
  }

  statement() {
    const t = this.peek();
    if (this.is('let') || this.is('var')) return this.letStmt();
    if (this.is('if')) return this.ifStmt();
    if (this.is('while')) {
      this.next();
      if (this.letAhead()) return this.whileLet(t);
      const cond = this.condition('while');
      const body = this.block();
      return { kind: 'While', cond, body, span: t };
    }
    if (this.is('for')) return this.forStmt();
    // outer: for y in 0..H { ... break outer; ... }
    if (t.kind === 'ident' && this.peek(1).kind === 'punct' && this.peek(1).text === ':') {
      const after = this.peek(2);
      if (after.kind === 'keyword' && (after.text === 'for' || after.text === 'while')) {
        this.next();
        this.next();
        const loop = this.statement();
        loop.label = t.text;
        loop.labelSpan = t;
        return loop;
      }
      if (after.text === '{' || (after.kind === 'keyword' && ['if', 'match'].includes(after.text))) {
        throw this.error(`only loops can have a label, like ${t.text}: for i in 0..n { ... }`, t);
      }
    }
    if (this.is('break') || this.is('continue')) {
      this.next();
      const label = this.peek().kind === 'ident' ? this.next() : null;
      this.expect(';', `after '${t.text}${label ? ' ' + label.text : ''}'`);
      return { kind: t.text === 'break' ? 'Break' : 'Continue', span: t, label: label?.text ?? null, labelSpan: label };
    }
    if (this.is('return')) {
      this.next();
      let value = null;
      if (!this.is(';') && !this.is('}')) value = this.expr();
      this.expect(';', 'after return');
      return { kind: 'Return', value, span: t };
    }
    if (this.is('{')) return this.block();
    if (this.is('match')) return this.match(true);
    if (this.is('fn') && this.peek(1).kind === 'ident') {
      throw this.error('functions must be declared at top level, not inside other functions', this.peek(), `or, as a value without a name: let ${this.peek(1).text} = fn(...) { ... };`);
    }
    if (this.is('const')) throw this.error("'const' declarations must be at top level; use 'let' inside functions");
    if (this.is('struct')) throw this.error('structs must be declared at top level');
    if (this.is('enum')) throw this.error('enums must be declared at top level');
    if (this.is('impl')) throw this.error('impl blocks must be at top level');

    const expr = this.expr();
    const opTok = this.peek();
    if (opTok.kind === 'punct' && ASSIGN_OPS.has(opTok.text)) {
      this.next();
      if (expr.kind !== 'Ident' && expr.kind !== 'Index' && expr.kind !== 'Field' && expr.kind !== 'Tuple') {
        throw new CompileError("can't assign to this expression", expr.span, 'only variables, fields and array elements can be assigned');
      }
      const value = this.expr();
      this.expect(';', 'after assignment');
      return this.assignment(expr, opTok, value);
    }
    if (opTok.kind === 'punct' && (opTok.text === '++' || opTok.text === '--')) {
      throw this.error(`'${opTok.text}' isn't supported; write '+= 1' instead`);
    }
    this.expect(';', 'after expression');
    return { kind: 'ExprStmt', expr, span: expr.span };
  }

  // ---------------------------------------------------------------- match

  /**
   * match value { Pattern => ..., ... }. As a statement, each arm runs a
   * statement (a block, or one simple statement ending in ';' or ','); as an
   * expression, each arm gives a value and arms are separated by ','.
   */
  match(isStmt) {
    const kw = this.expect('match');
    const scrutinee = this.expr();
    if (!this.is('{')) throw this.error(`expected '{' after the value to match, found ${this.describe(this.peek())}`);
    const open = this.next();
    const arms = [];
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') throw this.error("unclosed match: expected '}'", open);
      const first = this.peek();
      const patterns = [this.pattern()];
      while (this.eat('|')) patterns.push(this.pattern());
      let guard = null;
      if (this.eat('if')) guard = this.expr();
      if (!this.is('=>')) {
        const t = this.peek();
        const wrong = this.is('=') || this.is('->') || this.is(':');
        const hint = wrong ? "arms look like 'Pattern => ...'" : undefined;
        const fix = wrong ? { title: "Change to '=>'", edits: [{ start: t.start, end: t.end, old: t.text, text: '=>' }] } : undefined;
        throw this.error(`expected '=>' after the pattern, found ${this.describe(t)}`, t, hint, fix);
      }
      const arrow = this.next();
      let body;
      if (isStmt) {
        if (this.is('{')) {
          body = this.block();
          this.eat(',');
        } else {
          body = this.armStatement();
        }
      } else {
        if (this.is('{')) {
          throw this.error("a match that gives a value needs a value after '=>', not a block", this.peek(),
            'use a match statement instead, or move the code into a function and call it here');
        }
        body = this.expr();
        if (!this.eat(',') && !this.is('}')) {
          throw this.error(`expected ',' or '}' after this arm, found ${this.describe(this.peek())}`);
        }
      }
      arms.push({ patterns, guard, body, span: first, arrowSpan: arrow });
    }
    const close = this.next();
    return { kind: 'Match', scrutinee, arms, isStmt, span: kw, endSpan: close };
  }

  /** One simple statement as a match arm: an assignment, a call, return, break or continue. */
  armStatement() {
    const t = this.peek();
    const end = (what) => {
      if (this.eat(';') || this.eat(',') || this.is('}')) return;
      throw this.error(`expected ';' after ${what}, found ${this.describe(this.peek())}`);
    };
    if (this.is('let') || this.is('var')) {
      throw this.error(`a variable declared as a whole match arm would go out of scope at once; wrap the arm in braces: Pattern => { ${t.text} ... }`);
    }
    if (this.is('if') || this.is('while') || this.is('for') || this.is('match')) {
      // these end with their own '}'
      const s = this.statement();
      this.eat(',');
      return s;
    }
    if (this.is('break') || this.is('continue')) {
      this.next();
      const label = this.peek().kind === 'ident' ? this.next() : null;
      end(`'${t.text}${label ? ' ' + label.text : ''}'`);
      return { kind: t.text === 'break' ? 'Break' : 'Continue', span: t, label: label?.text ?? null, labelSpan: label };
    }
    if (this.is('return')) {
      this.next();
      let value = null;
      if (!this.is(';') && !this.is(',') && !this.is('}')) value = this.expr();
      end('return');
      return { kind: 'Return', value, span: t };
    }
    const expr = this.expr();
    const opTok = this.peek();
    if (opTok.kind === 'punct' && ASSIGN_OPS.has(opTok.text)) {
      this.next();
      if (expr.kind !== 'Ident' && expr.kind !== 'Index' && expr.kind !== 'Field' && expr.kind !== 'Tuple') {
        throw new CompileError("can't assign to this expression", expr.span, 'only variables, fields and array elements can be assigned');
      }
      const value = this.expr();
      end('assignment');
      const s = this.assignment(expr, opTok, value);
      // an arm is its own scope: the temporaries of (a, b) = ... go in a block
      return s.kind === 'Multi' ? { kind: 'Block', body: s.stmts, span: opTok, endSpan: opTok } : s;
    }
    end('expression');
    return { kind: 'ExprStmt', expr, span: expr.span };
  }

  /**
   * Patterns: _  42  -1  ranges (1..=9, 0..10, ..=-1, 10..)  true  false
   * a constant's name, a name to bind, name @ pattern, (a | b), or an enum
   * variant or a struct with a pattern for each field: Circle, Shape.Circle,
   * Circle(c, r), Circle(_, ..), Move(Up | Down, 1..=3), Vec2(x, 0).
   */
  pattern() {
    const t = this.peek();
    if (t.kind === 'string') throw this.error("strings can't be matched", t, 'compare characters with s[i] instead');
    if (t.kind === 'float') {
      throw this.error("floats can't be matched", t, 'match works on ints, bools, enums and structs; bind a float with a name and test it in a guard: Circle(c, r) if r > 1.0 => ...');
    }
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'false')) {
      this.next();
      return { kind: 'PBool', value: t.text === 'true', span: t };
    }
    if (this.is('(')) {
      this.next();
      const inner = this.alternatives();
      if (this.is(',')) {
        // (p, q): a tuple's elements
        const args = [inner];
        let rest = false;
        while (this.eat(',') && !this.is(')')) {
          if (this.is('..') && [')', ','].includes(this.peek(1).text)) {
            this.next();
            rest = true;
            break;
          }
          args.push(this.alternatives());
        }
        const close = this.expect(')', 'to close the tuple pattern');
        return { kind: 'PTuple', args, rest, span: join(t, close) };
      }
      this.expect(')', 'to close the pattern');
      return inner;
    }
    if (this.is('..') || this.is('..=')) {
      // a range open at the bottom: ..=-1 is every int up to -1, ..10 every int below 10
      const inclusive = this.next().text === '..=';
      const hi = this.patternInt();
      return { kind: 'PRange', lo: null, hi, inclusive, span: join(t, hi.span) };
    }
    if (t.kind === 'int' || (t.kind === 'punct' && t.text === '-')) {
      const lo = this.patternInt();
      return this.maybeRange(lo, t);
    }
    if (t.kind === 'ident') {
      this.next();
      if (t.text === '_') return { kind: 'PWild', span: t };
      const path = [t.text];
      let last = t;
      if (this.is('@')) {
        this.next();
        const pat = this.pattern();
        return { kind: 'PAt', name: t.text, pat, span: join(t, pat.span) };
      }
      while (this.eat('.')) {
        last = this.ident('a variant name');
        path.push(last.text);
      }
      const nameSpan = last;
      if (path.length === 1 && (this.is('..') || this.is('..='))) return this.maybeRange({ name: t.text, span: t }, t);
      let args = null;
      let rest = false;
      if (this.is('(')) {
        this.next();
        args = [];
        while (!this.is(')')) {
          const a = this.peek();
          // a lone '..' skips the remaining fields; '..5' is a range
          if (this.is('..') && ([')', ','].includes(this.peek(1).text) || this.peek(1).kind === 'eof')) {
            this.next();
            rest = true;
            if (!this.is(')')) throw this.error("'..' skips the remaining fields, so it must come last", a);
            break;
          }
          args.push(this.alternatives());
          if (!this.eat(',')) break;
        }
        last = this.expect(')', 'to close the pattern');
      }
      return { kind: 'PName', path, args, rest, span: join(t, last), nameSpan };
    }
    throw this.error(`expected a pattern, found ${this.describe(t)}`, t,
      'patterns are numbers (1), ranges (1..=5), true / false, enum variants (Circle(c, r)), structs (Vec2(x, y)) or _ for anything else');
  }

  /** A pattern, or several separated by '|': inside a field's parentheses or a pair of parentheses. */
  alternatives() {
    const first = this.pattern();
    if (!this.is('|')) return first;
    const alts = [first];
    while (this.eat('|')) alts.push(this.pattern());
    return { kind: 'POr', alts, span: join(first.span, alts[alts.length - 1].span) };
  }

  patternInt() {
    const t = this.peek();
    if (this.eat('-')) {
      const n = this.peek();
      if (n.kind !== 'int') throw this.error(`expected a number after '-' in a pattern, found ${this.describe(n)}`, n);
      this.next();
      return { value: -n.value | 0, span: join(t, n) };
    }
    if (t.kind === 'ident') {
      this.next();
      return { name: t.text, span: t };
    }
    if (t.kind !== 'int') throw this.error(`expected a number, found ${this.describe(t)}`, t);
    this.next();
    return { value: t.value, span: t };
  }

  maybeRange(lo, first) {
    if (this.is('..') || this.is('..=')) {
      const op = this.next();
      const inclusive = op.text === '..=';
      const n = this.peek();
      if (!inclusive && !(n.kind === 'int' || n.kind === 'ident' || (n.kind === 'punct' && n.text === '-'))) {
        // open at the top: 10.. is every int from 10 up
        return { kind: 'PRange', lo, hi: null, inclusive: false, span: join(first, op) };
      }
      const hi = this.patternInt();
      return { kind: 'PRange', lo, hi, inclusive, span: join(first, hi.span) };
    }
    if (lo.name !== undefined) return { kind: 'PName', path: [lo.name], args: null, rest: false, span: lo.span, nameSpan: lo.span };
    return { kind: 'PInt', value: lo.value, span: lo.span };
  }

  condition(what) {
    const cond = this.expr();
    if (this.is('=')) throw this.error(`expected '{' after ${what} condition, found '='`, this.peek(), "use '==' to compare values");
    if (!this.is('{')) throw this.error(`expected '{' after ${what} condition, found ${this.describe(this.peek())}`);
    return cond;
  }

  letStmt() {
    const kw = this.next();
    const mutable = kw.text === 'var';
    if (this.is('(')) {
      // let (a, b) = pair;  or a pattern in parentheses: let (Some(a), b) = ... else { ... }
      const names = this.attempt(() => {
        const n = this.unpackNames();
        return this.is('=') || this.is(':') ? n : null;
      });
      return names ? this.unpackLet(kw, mutable, names) : this.letPattern(kw, mutable);
    }
    // let Some(x) = o else { ... };  let Vec2(x, y) = v;
    if (this.peek().kind === 'ident' && ['(', '.'].includes(this.peek(1).text)) return this.letPattern(kw, mutable);
    const nameTok = this.ident('a variable name');
    let type = null;
    let init = null;
    if (this.eat(':')) type = this.type();
    if (this.eat('=')) init = this.expr();
    this.expect(';', 'after variable declaration');
    return { kind: 'Let', mutable, name: nameTok.text, type, init, span: nameTok, kw };
  }

  /** A temporary for taking a tuple apart. Its name can't clash: '#' can't be part of a name you write. */
  temp(what = 'tuple') {
    this.temps = (this.temps ?? 0) + 1;
    return `${what}#${this.temps}`;
  }

  /** (a, _, (b, c)): the names a tuple is taken apart into. */
  unpackNames() {
    const open = this.expect('(');
    const items = [];
    while (!this.is(')')) {
      if (this.is('(')) items.push(this.unpackNames());
      else {
        const t = this.ident('a name');
        items.push({ name: t.text, span: t });
      }
      if (!this.eat(',')) break;
    }
    const close = this.expect(')', 'to close the names');
    if (items.length < 2) throw this.error('taking a tuple apart needs at least two names', open, 'for one value, leave out the parentheses');
    return { items, span: join(open, close) };
  }

  /**
   * let (a, b) = value;  is  let tuple#1 = value; let a = tuple#1.0; let b = tuple#1.1;
   * (the checker makes sure the value is a tuple of two, and says so if not).
   */
  unpackLet(kw, mutable, names, top = false) {
    const pattern = this.namesText(names);
    const type = this.eat(':') ? this.type() : null;
    if (!this.is('=')) throw this.error(`'${kw.text} (...)' needs a value to take apart`, this.peek(), `like ${kw.text} (a, b) = pair;`);
    this.next();
    const init = this.expr();
    if (this.is('else') && !top) {
      // let (a, Up) = g else { ... }: the names are a pattern after all
      const asPattern = (n) => n.items
        ? { kind: 'PTuple', args: n.items.map(asPattern), rest: false, span: n.span }
        : n.name === '_' ? { kind: 'PWild', span: n.span } : { kind: 'PName', path: [n.name], args: null, rest: false, span: n.span };
      return this.finishLetPattern(kw, mutable, asPattern(names), type, init);
    }
    this.expect(';', 'after variable declaration');
    const tmp = this.temp();
    const stmts = [{ kind: 'Let', mutable: false, name: tmp, type, init, span: names.span, unpack: names.items.length, pattern }];
    this.unpackFrom(names, tmp, mutable, stmts);
    for (const s of stmts) s.kw = kw; // where 'let' could become 'var'
    return { kind: 'Multi', stmts, span: kw };
  }

  /** let a = tmp.0; let b = tmp.1; ...  for the names in `pat`, taking nested tuples apart through more temporaries. */
  unpackFrom(pat, tmp, mutable, stmts) {
    pat.items.forEach((item, i) => {
      const field = { kind: 'Field', target: { kind: 'Ident', name: tmp, span: item.span }, name: String(i), nameSpan: item.span, span: item.span };
      if (item.items) {
        const inner = this.temp();
        stmts.push({ kind: 'Let', mutable: false, name: inner, type: null, init: field, span: item.span, unpack: item.items.length });
        this.unpackFrom(item, inner, mutable, stmts);
      } else if (item.name !== '_') {
        stmts.push({ kind: 'Let', mutable, name: item.name, type: null, init: field, span: item.span });
      }
    });
  }

  /** (a, (b, _)) as written, making sure no name is there twice. */
  namesText(names) {
    const seen = new Set();
    const text = (p) => {
      if (!p.items) {
        if (p.name !== '_' && seen.has(p.name)) throw new CompileError(`'${p.name}' is bound twice in this pattern`, p.span);
        seen.add(p.name);
        return p.name;
      }
      return `(${p.items.map(text).join(', ')})`;
    };
    return text(names);
  }

  /** let Some(x) = value else { ... };  or  let Vec2(x, y) = value;  (see letPatterns) */
  letPattern(kw, mutable) {
    const first = this.peek();
    const pattern = this.alternatives();
    if (first.text === '(' && pattern.kind !== 'PTuple') {
      throw this.error('taking a tuple apart needs at least two names', first, 'for one value, leave out the parentheses');
    }
    const type = this.eat(':') ? this.type() : null;
    if (!this.is('=')) {
      const what = pattern.kind === 'PTuple' ? '(...)' : pattern.kind === 'PName' ? `${pattern.path.join('.')}(...)` : '...';
      throw this.error(`'${kw.text} ${what}' needs a value to take apart`, this.peek(), pattern.kind === 'PTuple' ? `like ${kw.text} (a, b) = pair;` : `like ${kw.text} Some(x) = value else { return; };`);
    }
    this.next();
    return this.finishLetPattern(kw, mutable, pattern, type, this.expr());
  }

  finishLetPattern(kw, mutable, pattern, type, init) {
    let otherwise = null;
    let elseSpan = null;
    if (this.is('else')) {
      elseSpan = this.next();
      if (!this.is('{')) throw this.error(`expected '{' after 'else', found ${this.describe(this.peek())}`, this.peek(), `like ${kw.text} Some(x) = value else { return; };`);
      otherwise = this.block();
      this.eat(';');
    } else {
      this.expect(';', 'after variable declaration');
    }
    if (mutable) {
      throw new CompileError("only 'let' can take a value apart with a pattern like this", kw,
        "the names it binds can't change; copy one into a var afterwards: var y = x;");
    }
    const stmts = [];
    if (type) {
      // let Some(x): Option<int> = ...: the value goes through a variable of that type
      const tmp = this.temp();
      stmts.push({ kind: 'Let', mutable: false, name: tmp, type, init, span: kw });
      init = { kind: 'Ident', name: tmp, span: init.span };
    }
    stmts.push({ kind: 'LetPattern', pattern, init, else: otherwise, elseSpan, span: kw });
    return { kind: 'Multi', stmts, span: kw };
  }

  /**
   * (a, b) = (b, a);  is  let tuple#1 = (b, a); a = tuple#1.0; b = tuple#1.1;
   * so the whole right side is worked out before anything is assigned.
   */
  unpackAssign(target, value, opTok) {
    const stmts = [];
    const unpack = (tuple, value) => {
      const tmp = this.temp();
      stmts.push({ kind: 'Let', mutable: false, name: tmp, type: null, init: value, span: tuple.span, unpack: tuple.args.length });
      tuple.args.forEach((t, i) => {
        const field = { kind: 'Field', target: { kind: 'Ident', name: tmp, span: t.span }, name: String(i), nameSpan: t.span, span: t.span };
        if (t.kind === 'Tuple') unpack(t, field);
        else if (t.kind === 'Ident' && t.name === '_') return;
        else if (t.kind !== 'Ident' && t.kind !== 'Index' && t.kind !== 'Field') {
          throw new CompileError("can't assign to this expression", t.span, 'only variables, fields and array elements can be assigned');
        } else stmts.push({ kind: 'Assign', target: t, op: '=', value: field, span: opTok });
      });
    };
    unpack(target, value);
    return { kind: 'Multi', stmts, span: opTok };
  }

  /** target = value, or target += value and friends. */
  assignment(expr, opTok, value) {
    const op = opTok.text === '=' ? '=' : opTok.text.slice(0, -1);
    if (expr.kind === 'Tuple') {
      if (op !== '=') throw new CompileError(`'${opTok.text}' can't assign to a tuple of places`, opTok, 'only = can: (a, b) = (b, a);');
      return this.unpackAssign(expr, value, opTok);
    }
    if (expr.kind !== 'Ident' && expr.kind !== 'Index' && expr.kind !== 'Field') {
      throw new CompileError("can't assign to this expression", expr.span, 'only variables, fields and array elements can be assigned');
    }
    return { kind: 'Assign', target: expr, op, value, span: opTok };
  }

  ifStmt() {
    const t = this.next();
    if (this.letAhead()) return this.ifLet(t);
    const cond = this.condition('if');
    const then = this.block();
    return { kind: 'If', cond, then, else: this.elseBranch(), span: t };
  }

  /** else { ... }, else if ..., or nothing. An 'else if let' comes back as a block holding its match. */
  elseBranch() {
    if (!this.is('else')) return null;
    const kw = this.next();
    if (this.is('if')) {
      const s = this.ifStmt();
      return s.kind === 'If' ? s : { kind: 'Block', body: [s], span: kw, endSpan: s.endSpan };
    }
    if (this.is('{')) return this.block();
    throw this.error(`expected '{' or 'if' after 'else', found ${this.describe(this.peek())}`);
  }

  /** Is there a 'let' in the condition ahead, before its '{'? Then it's 'if let' or 'while let', maybe chained with &&. */
  letAhead() {
    let depth = 0;
    for (let i = this.p; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.kind === 'eof') return false;
      if (t.kind === 'keyword' && t.text === 'let') return depth === 0;
      if (t.kind !== 'punct') continue;
      if (t.text === '(' || t.text === '[') depth++;
      else if (t.text === ')' || t.text === ']') depth--;
      else if (depth <= 0 && (t.text === '{' || t.text === ';')) return false;
    }
    return false;
  }

  /**
   * The condition of 'if let' or 'while let': lets and bool conditions joined by &&,
   * like  let Some(x) = o && x > 3 && let Some(y) = at(x). A bool condition after
   * a let joins that let's guard, so each comes back as { kw, pattern, value, guard }
   * or, before the first let, { cond }.
   */
  letChain(what) {
    const AND = BINARY_PREC['&&'];
    const groups = [];
    let and = null;
    for (;;) {
      if (this.is('let')) {
        const kw = this.next();
        const pattern = this.alternatives();
        if (!this.is('=')) {
          throw this.error(`expected '=' after the pattern in '${what}', found ${this.describe(this.peek())}`, this.peek(), `it looks like ${what} Some(x) = value { ... }`);
        }
        this.next();
        groups.push({ kw, pattern, value: this.binary(AND + 1), guard: null });
      } else {
        const cond = this.binary(AND + 1);
        const g = groups.at(-1);
        if (g?.pattern) g.guard = g.guard ? { kind: 'Binary', op: '&&', left: g.guard, right: cond, span: join(g.guard.span, cond.span), opSpan: and } : cond;
        else groups.push({ cond });
      }
      if (!this.is('&&')) break;
      and = this.next();
    }
    if (this.is('||')) {
      throw this.error(`'||' can't join a condition that has 'let' in it`, this.peek(), `put the '||' part in parentheses, or use a nested ${what.split(' ')[0]}`);
    }
    if (this.is('=')) throw this.error(`expected '{' after the ${what} condition, found '='`, this.peek(), "use '==' to compare values");
    if (!this.is('{')) throw this.error(`expected '{' after the ${what} condition, found ${this.describe(this.peek())}`);
    return groups;
  }

  /**
   * The groups of a chain, nested from the outside in around `inner`: an 'if' for
   * a bool condition and a match for a let. Where one fails, `fail()` runs (a
   * block, or null for nothing).
   */
  nestChain(groups, inner, fail, sugar, t) {
    let body = inner;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const block = body.kind === 'Block' ? body : { kind: 'Block', body: [body], span: t, endSpan: inner.endSpan };
      if (g.pattern) {
        const otherwise = fail() ?? { kind: 'Block', body: [], span: inner.endSpan, endSpan: inner.endSpan };
        const arms = [{ patterns: [g.pattern], guard: g.guard, body: block, span: g.pattern.span, arrowSpan: g.kw }, fallbackArm(otherwise, inner.endSpan)];
        body = { kind: 'Match', scrutinee: g.value, arms, isStmt: true, sugar, chained: groups.length > 1, span: t, endSpan: inner.endSpan };
      } else {
        body = { kind: 'If', cond: g.cond, then: block, else: fail(), span: t };
      }
    }
    return body;
  }

  /**
   * if let P = value { A } else { B }  is  match value { P => { A }, _ => { B } }, and
   * if let P = value && c { A } else { B }  is  match value { P if c => { A }, _ => { B } }.
   * Longer chains nest. With an else, they nest inside a flag that says whether A ran,
   * so B is written once (and doesn't see the names the patterns bind).
   */
  ifLet(t) {
    const groups = this.letChain('if let');
    const then = this.block();
    const otherwise = this.elseBranch();
    const last = (otherwise ?? then).endSpan ?? then.endSpan;
    if (groups.length === 1) {
      const [{ kw, pattern, value, guard }] = groups;
      const arms = [
        { patterns: [pattern], guard, body: then, span: pattern.span, arrowSpan: kw },
        fallbackArm(otherwise ?? { kind: 'Block', body: [], span: then.endSpan, endSpan: then.endSpan }, then.endSpan),
      ];
      return { kind: 'Match', scrutinee: value, arms, isStmt: true, sugar: 'if let', span: t, endSpan: last };
    }
    if (!otherwise) return this.nestChain(groups, then, () => null, 'if let', t);
    const flag = this.temp('if');
    const ident = () => ({ kind: 'Ident', name: flag, span: t });
    const ran = { kind: 'Assign', target: ident(), op: '=', value: { kind: 'Bool', value: true, span: t }, span: t };
    const chain = this.nestChain(groups, { kind: 'Block', body: [ran, then], span: then.span, endSpan: then.endSpan }, () => null, 'if let', t);
    const orElse = otherwise.kind === 'Block' ? otherwise : { kind: 'Block', body: [otherwise], span: t, endSpan: last };
    return {
      kind: 'Block',
      body: [
        { kind: 'Let', mutable: true, name: flag, type: null, init: { kind: 'Bool', value: false, span: t }, span: t },
        chain,
        { kind: 'If', cond: { kind: 'Unary', op: '!', operand: ident(), span: t }, then: orElse, else: null, span: t },
      ],
      span: t,
      endSpan: last,
      ifChain: { then, else: otherwise }, // returns if both do
    };
  }

  /** while let P = value { A }  is  while true { match value { P => { A }, _ => break } }, and chains nest the same way. */
  whileLet(t) {
    const groups = this.letChain('while let');
    const body = this.block();
    const stop = () => ({ kind: 'Block', body: [{ kind: 'Break', span: groups[0].kw ?? t }], span: t, endSpan: t });
    let m;
    if (groups.length === 1) {
      const [{ kw, pattern, value, guard }] = groups;
      const arms = [{ patterns: [pattern], guard, body, span: pattern.span, arrowSpan: kw }, fallbackArm({ ...stop(), span: kw, endSpan: kw }, kw)];
      m = { kind: 'Match', scrutinee: value, arms, isStmt: true, sugar: 'while let', span: t, endSpan: body.endSpan };
    } else {
      m = this.nestChain(groups, body, stop, 'while let', t);
    }
    return { kind: 'While', cond: { kind: 'Bool', value: true, span: t }, body: { kind: 'Block', body: [m], span: body.span, endSpan: body.endSpan }, span: t };
  }

  forStmt() {
    const t = this.next();
    if (this.is('(')) {
      // for (a, b) in pairs { }: the loop variable is a hidden tuple, taken apart first thing
      const names = this.unpackNames();
      const pattern = this.namesText(names);
      this.expect('in', "in for loop (for loops look like 'for (a, b) in pairs { }')");
      const iter = this.expr();
      if (this.is('..') || this.is('..=')) throw this.error("a range gives ints, which can't be taken apart into names", names.span, 'loop over an array or slice of tuples instead');
      if (!this.is('{')) throw this.error(`expected '{' after the array to loop over, found ${this.describe(this.peek())}`);
      const body = this.block();
      const tmp = this.temp();
      const stmts = [];
      this.unpackFrom(names, tmp, false, stmts);
      body.body.unshift(...stmts);
      return { kind: 'ForEach', name: tmp, nameSpan: names.span, iter, body, span: t, unpack: names.items.length, pattern };
    }
    const nameTok = this.ident('a loop variable');
    this.expect('in', "in for loop (for loops look like 'for i in 0..10 { }')");
    const start = this.expr();
    if (this.is('{')) {
      // for x in items { }: each element of an array or slice
      const body = this.block();
      return { kind: 'ForEach', name: nameTok.text, nameSpan: nameTok, iter: start, body, span: t };
    }
    let inclusive = false;
    if (this.eat('..=')) inclusive = true;
    else this.expect('..', "in for loop range (ranges look like 'a..b' or 'a..=b', or loop over an array: for x in items)");
    const end = this.expr();
    if (!this.is('{')) throw this.error(`expected '{' after for loop range, found ${this.describe(this.peek())}`);
    const body = this.block();
    return { kind: 'For', name: nameTok.text, nameSpan: nameTok, start, end, inclusive, body, span: t };
  }

  // ---------------------------------------------------------- expressions

  expr() {
    const cond = this.binary(1);
    if (this.is('?')) {
      const q = this.next();
      const then = this.expr();
      this.expect(':', "in conditional expression (cond ? a : b)").ternary = true;
      const otherwise = this.expr();
      return { kind: 'Ternary', cond, then, else: otherwise, span: join(cond.span, otherwise.span), opSpan: q };
    }
    return cond;
  }

  binary(minPrec) {
    let left = this.cast();
    for (;;) {
      const t = this.peek();
      const prec = t.kind === 'punct' ? BINARY_PREC[t.text] : undefined;
      if (prec === undefined || prec < minPrec) return left;
      this.next();
      const right = this.binary(prec + 1);
      left = { kind: 'Binary', op: t.text, left, right, span: join(left.span, right.span), opSpan: t };
    }
  }

  cast() {
    let e = this.unary();
    while (this.is('as')) {
      this.next();
      const type = this.type(true);
      e = { kind: 'Cast', expr: e, to: type, span: join(e.span, type.span) };
    }
    return e;
  }

  unary() {
    const t = this.peek();
    if (t.kind === 'punct' && (t.text === '-' || t.text === '!' || t.text === '~')) {
      this.next();
      const operand = this.unary();
      return { kind: 'Unary', op: t.text, operand, span: join(t, operand.span) };
    }
    return this.postfix();
  }

  postfix() {
    let e = this.primary();
    for (;;) {
      if (this.is('(') && e.kind === 'Field') {
        // value.method(args) or Type.method(args)
        this.next();
        const args = [];
        while (!this.is(')')) {
          args.push(this.expr());
          if (!this.eat(',')) break;
        }
        const close = this.expect(')', 'to close the argument list');
        e = { kind: 'MethodCall', receiver: e.target, name: e.name, nameSpan: e.nameSpan, args, span: join(e.span, close) };
      } else if (this.is('(') && e.kind !== 'Ident') {
        // calling a function value: ops[i](x), pick()(x)
        this.next();
        const args = [];
        while (!this.is(')')) {
          args.push(this.expr());
          if (!this.eat(',')) break;
        }
        const close = this.expect(')', 'to close the argument list');
        e = { kind: 'CallValue', fnExpr: e, args, span: join(e.span, close) };
      } else if (this.is('(')) {
        this.next();
        const args = [];
        while (!this.is(')')) {
          args.push(this.expr());
          if (!this.eat(',')) break;
        }
        const close = this.expect(')', 'to close the argument list');
        e = { kind: 'Call', callee: e.name, calleeSpan: e.span, typeArgs: e.typeArgs, args, span: join(e.span, close) };
      } else if (this.is('[')) {
        this.next();
        const lo = this.is('..') || this.is('..=') ? null : this.expr();
        if (this.is('..') || this.is('..=')) {
          // items[a..b], items[a..], items[..b], items[a..=b]: a slice
          const inclusive = this.next().text === '..=';
          const hi = this.is(']') ? null : this.expr();
          if (inclusive && !hi) throw this.error("a slice with '..=' needs an end: items[a..=b]");
          const close = this.expect(']', 'to close the slice');
          e = { kind: 'Slice', target: e, lo, hi, inclusive, span: join(e.span, close) };
        } else {
          const close = this.expect(']', 'to close the index');
          e = { kind: 'Index', target: e, index: lo, span: join(e.span, close) };
        }
      } else if (this.is('.')) {
        this.next();
        const n = this.peek();
        if (n.kind === 'int' && /^\d+$/.test(n.text)) {
          // t.0: an element of a tuple
          this.next();
          e = { kind: 'Field', target: e, name: n.text, nameSpan: n, span: join(e.span, n) };
        } else if (n.kind === 'float' && /^\d+\.\d+$/.test(n.text)) {
          // t.0.1 reads as t . 0.1, so take the number apart
          this.next();
          const [a, b] = n.text.split('.');
          const sa = { ...n, text: a, end: n.start + a.length };
          const sb = { ...n, text: b, start: n.end - b.length, col: n.col + a.length + 1 };
          e = { kind: 'Field', target: e, name: a, nameSpan: sa, span: join(e.span, sa) };
          e = { kind: 'Field', target: e, name: b, nameSpan: sb, span: join(e.span, sb) };
        } else {
          const nameTok = this.ident('a field name');
          e = { kind: 'Field', target: e, name: nameTok.text, nameSpan: nameTok, span: join(e.span, nameTok) };
        }
      } else {
        return e;
      }
    }
  }

  primary() {
    const t = this.peek();
    switch (t.kind) {
      case 'int':
        this.next();
        return { kind: 'Int', value: t.value, raw: t.raw, span: t };
      case 'float':
        this.next();
        return { kind: 'Float', value: t.value, span: t };
      case 'string':
        this.next();
        return { kind: 'Str', value: t.value, raw: !!t.raw, span: t };
      case 'fstring': {
        this.next();
        // each value in braces is an expression of its own, parsed from its own tokens
        const parts = t.parts.map((p) => {
          if (!p.tokens) return { text: p.text };
          const sub = new Parser(p.tokens);
          const expr = sub.expr();
          const rest = sub.peek();
          if (rest.kind !== 'eof') throw sub.error(`expected '}' after the value, found ${sub.describe(rest)}`, rest, 'one value goes in each pair of braces; a ? b : c with a format needs parentheses: {(a ? b : c):5}');
          return { expr, spec: p.spec, span: { start: p.open, end: p.close + 1, line: t.line, col: t.col + (p.open - t.start) } };
        });
        return { kind: 'FStr', parts, span: t };
      }
      case 'ident': {
        this.next();
        if (this.is('<')) {
          const ta = this.exprTypeArgs();
          if (ta) return { kind: 'Ident', name: t.text, typeArgs: ta.args, span: join(t, ta.close) };
        }
        return { kind: 'Ident', name: t.text, span: t };
      }
      case 'keyword':
        if (t.text === 'true' || t.text === 'false') {
          this.next();
          return { kind: 'Bool', value: t.text === 'true', span: t };
        }
        if (t.text === 'if') {
          throw this.error("'if' is a statement in Kiln; for a conditional value use 'cond ? a : b'");
        }
        if (t.text === 'match') return this.match(false);
        if (t.text === 'fn') return this.lambda();
        break;
      case 'punct':
        if (t.text === '(') {
          this.next();
          const e = this.expr();
          if (this.is(',')) {
            // (a, b): a tuple
            const args = [e];
            while (this.eat(',') && !this.is(')')) args.push(this.expr());
            const close = this.expect(')', 'to close the tuple');
            return { kind: 'Tuple', args, span: join(t, close) };
          }
          this.expect(')', 'to close the parenthesis');
          return e;
        }
        if (t.text === '[') {
          this.next();
          const elements = [];
          while (!this.is(']')) {
            elements.push(this.expr());
            if (!this.eat(',')) break;
          }
          const close = this.expect(']', 'to close the array literal');
          return { kind: 'ArrayLit', elements, span: join(t, close) };
        }
        break;
    }
    throw this.error(`expected an expression, found ${this.describe(t)}`);
  }
}
