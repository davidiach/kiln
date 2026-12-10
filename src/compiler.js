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
 * options.debug: before each statement of your own code, ask the host whether
 * to stop there and hand over the locals, and say when calls begin and end,
 * so a frame can be stepped through line by line (see debugFrame in
 * debug.js). The result's `debug` describes each place it can stop.
 * options.breaks: line numbers. Statements on them call the host first (see
 * onBreak in instantiate()), so a running program can pause at a breakpoint.
 * Lines without breakpoints cost nothing, and functions with one aren't inlined.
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
      for (const e of errors) settleFix(e, source);
      return { ok: false, errors, hovers, names, sprites: ck.spriteLits, tunes: ck.tuneLits, maps: ck.mapLits, time: now() - t0 };
    }
    const out = generate(ck, { user: source, prelude: PRELUDE }, options);
    return {
      ok: true,
      ...out,
      hovers,
      names,
      sprites: ck.spriteLits, // where the code has sprite(...) literals, for the playground's pixel editor
      tunes: ck.tuneLits, // and tune(...) literals, for its piano roll
      maps: ck.mapLits, // and tilemap(...) literals with their tiles' pixels, for its map editor
      entry: {
        main: !!ck.main,
        frame: !!ck.frame,
      },
      width: WIDTH,
      height: HEIGHT,
      time: now() - t0,
    };
  } catch (e) {
    if (e instanceof CompileError) {
      settleFix(e, source);
      return { ok: false, errors: [e], time: now() - t0 };
    }
    throw e;
  }
}

/**
 * Pin an error's fix to the source: find the misspelled name in its span, lay out
 * missing match arms, and check each edit replaces the text it expects. A fix
 * that doesn't fit the source is dropped rather than risk a wrong edit.
 * Afterwards fix.edits are plain { start, end, text }, in order.
 */
function settleFix(e, source) {
  const fix = e.fix;
  if (!fix) return;
  delete e.fix;
  const edits = [];
  if (fix.arms) {
    const at = fix.close; // the match's '}'
    if (source[at] !== '}') return;
    const lineStart = source.lastIndexOf('\n', at - 1) + 1;
    const before = source.slice(lineStart, at);
    const own = /^[ \t]*$/.test(before); // '}' on its own line
    // the last arm needs a ',' after it unless it ends with '}', ',' or ';'
    let p = (own ? lineStart : at) - 1;
    while (p >= 0 && /\s/.test(source[p])) p--;
    if (!'{},;'.includes(source[p])) edits.push({ start: p + 1, end: p + 1, text: ',' });
    if (own) {
      const indent = before + (before.includes('\t') ? '\t' : '  ');
      edits.push({ start: lineStart, end: lineStart, text: fix.arms.map((a) => `${indent}${a} => {}\n`).join('') });
    } else {
      edits.push({ start: at, end: at, text: `${/\s$/.test(before) ? '' : ' '}${fix.arms.map((a) => `${a} => {}`).join(' ')} ` });
    }
  }
  for (const ed of fix.edits) {
    let { start, end } = ed;
    if (ed.find) {
      const i = source.slice(start, end).search(new RegExp(`\\b${ed.old.replace(/[^\w]/g, '\\$&')}\\b`));
      if (i < 0) return;
      start += i;
      end = start + ed.old.length;
    } else if (ed.old !== undefined && source.slice(start, end) !== ed.old) {
      return;
    }
    edits.push({ start, end, text: ed.text });
  }
  edits.sort((a, b) => a.start - b.start);
  e.fix = { title: fix.title, edits };
}

/** `source` with a fix's edits made. */
export function applyFix(source, fix) {
  let out = '';
  let at = 0;
  for (const ed of fix.edits) {
    out += source.slice(at, ed.start) + ed.text;
    at = ed.end;
  }
  return out + source.slice(at);
}
