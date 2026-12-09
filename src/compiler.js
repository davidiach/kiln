// Public compiler API.
//
//   const result = compile(source);
//   if (result.ok) WebAssembly.instantiate(result.binary, imports) ...
//   else result.errors.forEach(e => console.log(formatError(e, source)));

import { lex } from './lexer.js';
import { parse } from './parser.js';
import { check } from './checker.js';
import { generate } from './codegen.js';
import { CompileError, formatError } from './errors.js';
import { PRELUDE, WIDTH, HEIGHT } from './prelude.js';
import { withSourceMapURL, sourceMapDataURL } from './wasm.js';

export { formatError, CompileError, PRELUDE, WIDTH, HEIGHT, lex, withSourceMapURL, sourceMapDataURL };

let preludeTokens = null;

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * options.inline (default true): expand calls to small single-expression
 * functions, methods and operators at the call site.
 * options.elideChecks (default true): leave out bounds and division checks that
 * a range analysis proves can't fail (see ranges.js).
 * options.filename: the program's name in the source map (default program.kiln).
 * options.exportState: export the program's globals and describe its state in
 * the result's `state`, so a new version can take over a running one (see
 * transferState in runtime.js). The playground compiles this way.
 * options.profile: count how many times each statement runs, in memory, and
 * describe the counters in the result's `profile` (see takeProfile and
 * profileLines in runtime.js). The playground's Profile tab uses it.
 *
 * The result's `sourceMap` maps every instruction back to its Kiln line; see
 * withSourceMapURL() to point a binary at it.
 */
export function compile(source, options = {}) {
  const t0 = now();
  try {
    preludeTokens ??= lex(PRELUDE);
    const preludeAst = parse(preludeTokens);
    const ast = parse(lex(source));
    const ck = check(
      [
        { ast: preludeAst, origin: 'prelude' },
        { ast, origin: 'user' },
      ],
      { hovers: options.hovers },
    );
    // what each name is, for the editor: also when there are errors, since that's when it helps most
    const hovers = options.hovers ? ck.hoverInfo() : undefined;
    const names = options.hovers ? ck.namesInfo() : undefined;
    if (ck.errors.length) {
      const internal = ck.errors.find((e) => e.origin === 'prelude');
      if (internal) throw new Error(`internal error in prelude: ${formatError(internal, PRELUDE, 'prelude.kiln')}`);
      const errors = [...ck.errors].sort((a, b) => a.span.start - b.span.start);
      return { ok: false, errors, hovers, names, time: now() - t0 };
    }
    const out = generate(ck, { user: source, prelude: PRELUDE }, options);
    return {
      ok: true,
      ...out,
      hovers,
      names,
      entry: {
        main: !!ck.main,
        frame: !!ck.frame,
      },
      width: WIDTH,
      height: HEIGHT,
      time: now() - t0,
    };
  } catch (e) {
    if (e instanceof CompileError) return { ok: false, errors: [e], time: now() - t0 };
    throw e;
  }
}
