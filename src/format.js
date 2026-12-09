// Formatter: Kiln source -> the same program, laid out the one standard way.
//
// It works on tokens, not the syntax tree, so it keeps everything the tree
// drops: comments, blank lines (at most one in a row), and where you broke
// your lines. What it changes is the whitespace inside a line and the
// indentation: two spaces per level of brackets, and one more level for a line
// that carries on a statement from the line before. Inside a '(' or '[' with
// something after it on its line, the lines below line up with that something. The parser runs first, both to
// refuse a program that doesn't parse and to mark which '<' and '>' are type
// brackets (Box<int>) rather than comparisons.
//
//   format(source) -> { ok: true, text, changed, map } | { ok: false, errors }
//
// `map` lists [old offset, new offset] for the start of every token and
// comment, in order, so an editor can keep the caret where it was.

import { lex } from './lexer.js';
import { parse } from './parser.js';
import { CompileError } from './errors.js';

const STEP = 2; // spaces per level
const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = new Set([')', ']', '}']);
// a line that ends with one of these is finished; any other carries on into the next
const ENDS = new Set([';', '{', '}', ',', '(', '[']);

const punct = (t, ...texts) => t.kind === 'punct' && texts.includes(t.text);

/** A token after which '-' is subtraction and '(' is a call: one that ends a value. */
function endsValue(t) {
  if (!t) return false;
  if (t.kind === 'int' || t.kind === 'float' || t.kind === 'string' || t.kind === 'ident') return true;
  if (t.kind === 'keyword') return t.text === 'true' || t.text === 'false';
  return punct(t, ')', ']') || (t.angle && t.text === '>');
}

/** The space between two neighbors on one line: '' or ' '. */
function between(a, b) {
  if (a.comment || b.comment) return ' ';
  if (punct(b, ',', ';', ')', ']', '.')) return '';
  if (punct(b, '..', '..=') && endsValue(a)) return ''; // 0..n, but (first, ..)
  if (punct(a, '(', '[', '.', '..', '..=')) return '';
  if (a.unary || a.opName) return '';
  if (b.angle || (a.angle && a.text === '<')) return '';
  if (punct(b, '(')) return endsValue(a) || (a.kind === 'keyword' && a.text === 'fn') ? '' : ' ';
  if (punct(b, '[')) return endsValue(a) ? '' : ' ';
  if (punct(b, ':') && !b.ternary) return '';
  if (punct(a, '{') && punct(b, '}')) return '';
  return ' ';
}

export function format(source) {
  let tokens;
  try {
    tokens = lex(source);
    parse(tokens); // splits '>>' closing type arguments, and marks the angles
  } catch (err) {
    if (err instanceof CompileError) return { ok: false, errors: [err] };
    throw err;
  }

  const lines = []; // { indent, text, comment?, commentCol?, origCol? } or null for a blank line
  const map = [];
  const stack = []; // open brackets: { text, base, line, col } (col: where the lines inside line up)
  let line = null;
  let lastOnLine = null; // the last item on the line being built
  let lastCode = null; // the last token of the last line with code
  let prevTok = null;
  let blanks = 0;

  const startLine = (first) => {
    const top = stack.at(-1);
    let indent;
    let more = 0;
    if (!first.comment && CLOSE.has(first.text) && first.kind === 'punct' && top) indent = top.base;
    else {
      indent = top ? top.col ?? top.base + STEP : 0;
      // a line carrying on the statement above, unless it opens or closes a block
      if (lastCode && !ENDS.has(lastCode.text) && !(first.kind === 'punct' && (first.text === '{' || CLOSE.has(first.text)))) more = STEP;
    }
    if (lines.length && blanks) lines.push(null);
    blanks = 0;
    // base: where brackets opened on this line are; a block's '{' goes back to the statement's own level
    line = { indent: indent + more, base: indent + more, block: indent, text: '', code: false, n: lines.length };
    lines.push(line);
    lastOnLine = null;
  };

  const add = (item, text, origStart) => {
    if (!line) startLine(item);
    else {
      line.text += between(lastOnLine, item);
      // the first thing after a '(' or '[' on its line is where the lines inside it line up
      const top = stack.at(-1);
      if (top && top.line === line.n && top.col === undefined && !item.comment) top.col = top.text === '{' ? null : line.indent + line.text.length;
    }
    map.push([origStart, item, line, line.text.length]);
    line.text += text;
    lastOnLine = item;
  };

  const endLine = () => {
    if (!line) blanks++;
    else if (line.code) lastCode = line.last;
    line = null;
  };

  const comment = (text, start, col) => {
    const item = { comment: true, text };
    if (line && line.code && text.startsWith('//')) {
      // a comment after code on this line: keep it lined up where it was
      line.comment = text;
      line.origCol = col;
      map.push([start, item, line, -1]);
      return;
    }
    add(item, text, start);
  };

  let prevEnd = 0;
  for (const tok of tokens) {
    // the whitespace and comments before this token
    const gap = source.slice(prevEnd, tok.start);
    let lineStart = source.lastIndexOf('\n', prevEnd - 1) + 1;
    for (let j = 0; j < gap.length;) {
      const c = gap[j];
      if (c === '\n') {
        endLine();
        lineStart = prevEnd + j + 1;
        j++;
      } else if (c === '/' && gap[j + 1] === '/') {
        const k = gap.indexOf('\n', j);
        const end = k < 0 ? gap.length : k;
        comment(gap.slice(j, end).trimEnd(), prevEnd + j, prevEnd + j - lineStart);
        j = end;
      } else if (c === '/' && gap[j + 1] === '*') {
        const end = gap.indexOf('*/', j + 2) + 2;
        comment(gap.slice(j, end), prevEnd + j, prevEnd + j - lineStart);
        j = end;
      } else j++;
    }
    if (tok.kind === 'eof') break;

    if (punct(tok, '-', '!', '~') && !endsValue(prevTok)) tok.unary = true;
    // an operator method's name, as in fn *(self, o: C2)
    if (prevTok?.kind === 'keyword' && prevTok.text === 'fn' && tok.kind === 'punct' && !punct(tok, '(', '<')) tok.opName = true;
    const closing = tok.kind === 'punct' && CLOSE.has(tok.text) && stack.length;
    add(tok, source.slice(tok.start, tok.end), tok.start);
    line.code = true;
    line.last = tok;
    if (tok.kind === 'punct' && OPEN[tok.text]) stack.push({ text: tok.text, base: tok.text === '{' ? line.block : line.base, line: line.n });
    else if (closing) {
      const opened = stack.pop();
      // after closing a bracket opened on an earlier line, this line is back at that one's level
      if (opened.line !== line.n) line.base = line.block = opened.base;
    }
    prevTok = tok;
    prevEnd = tok.end;
  }
  endLine();

  // comments after code that were lined up stay lined up
  const col = (l) => l.indent + l.text.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l?.comment) continue;
    l.commentCol = Math.max(col(l) + 1, l.origCol);
  }
  for (let i = 0; i < lines.length;) {
    let j = i;
    while (j < lines.length && lines[j]?.comment && lines[j].origCol === lines[i]?.origCol) j++;
    if (j - i > 1) {
      const at = Math.max(...lines.slice(i, j).map((l) => l.commentCol));
      for (let k = i; k < j; k++) lines[k].commentCol = at;
    }
    i = Math.max(j, i + 1);
  }

  let text = '';
  const starts = [];
  for (const l of lines) {
    if (!l) {
      text += '\n';
      continue;
    }
    l.at = text.length + l.indent;
    text += ' '.repeat(l.indent) + l.text;
    if (l.comment) {
      l.commentAt = text.length + (l.commentCol - col(l));
      text += ' '.repeat(l.commentCol - col(l)) + l.comment;
    }
    text += '\n';
    starts.push(l.at);
  }
  return {
    ok: true,
    text,
    changed: text !== source,
    map: map.map(([from, , l, at]) => [from, at < 0 ? l.commentAt : l.at + at]),
  };
}

/** Where `offset` in the old text is in the formatted one, by the nearest token or comment before it. */
export function mapOffset(result, source, offset) {
  const { map, text } = result;
  let i = map.length - 1;
  while (i > 0 && map[i][0] > offset) i--;
  if (i < 0 || !map.length || map[i][0] > offset) return 0;
  const [from, to] = map[i];
  const next = i + 1 < map.length ? map[i + 1][1] : text.length;
  return Math.min(to + (offset - from), next, text.length);
}
