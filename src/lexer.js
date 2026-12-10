// Lexer: source text -> array of tokens.
//
// Token kinds: 'int' | 'float' | 'string' | 'fstring' | 'ident' | 'keyword' | 'punct' | 'eof'
// Every token records its span (start/end offsets, 1-based line and column).
//
// A formatted string, f"SCORE {score:5}", is one 'fstring' token whose parts
// are its text and, for each value in braces, the tokens of the value (lexed
// where they are, so their spans point into the source) and the format after
// a colon, if any.

import { CompileError } from './errors.js';
import { isSpec, parseSpec } from './fmt.js';

export const KEYWORDS = new Set([
  'fn', 'let', 'var', 'const', 'if', 'else', 'while', 'for', 'in',
  'break', 'continue', 'return', 'true', 'false', 'as', 'export', 'struct', 'impl',
  'enum', 'match',
]);

// Longest first, so that '>>>=' wins over '>>>' wins over '>>' wins over '>'.
const PUNCT = [
  '>>>=', '>>>', '<<=', '>>=', '..=',
  '..', '->', '=>', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '<', '>', '=',
  '(', ')', '{', '}', '[', ']', ',', ':', ';', '?', '.', '@',
];

const isDigit = (c) => c >= '0' && c <= '9';
const isHex = (c) => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
const isIdentStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdent = (c) => isIdentStart(c) || isDigit(c);

const ESCAPES = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', "'": "'" };

/** The tokens of `src`, or of src[from, to) (the value in a formatted string's braces) starting on `startLine`. */
export function lex(src, from = 0, to = src.length, startLine = 1, startLineStart = 0) {
  const tokens = [];
  const n = to;
  let i = from;
  let line = startLine;
  let lineStart = startLineStart;

  let tokStart = 0;
  let tokLine = 1;
  let tokCol = 1;
  const span = () => ({ start: tokStart, end: i, line: tokLine, col: tokCol });
  const fail = (msg, hint) => {
    throw new CompileError(msg, span(), hint);
  };
  const push = (kind, text, value) => tokens.push({ kind, text, value, ...span() });
  const failAt = (at, length, msg, hint) => {
    throw new CompileError(msg, { start: at, end: at + length, line, col: at - lineStart + 1 }, hint);
  };

  /** A string's escape at i (a backslash): its character, and i moved past it. */
  const escape = () => {
    const esc = src[i + 1];
    if (!(esc in ESCAPES)) {
      i += 2;
      fail(`unknown escape sequence '\\${esc ?? ''}'`, 'supported escapes: \\n \\t \\r \\0 \\\\ \\"');
    }
    i += 2;
    return ESCAPES[esc];
  };

  /** f"...": i is at the quote. Text, {value} and {value:format} parts; {{ and }} are braces. */
  const formatted = () => {
    i++;
    const parts = [];
    let text = '';
    let textStart = i;
    const flush = (end) => {
      if (text) parts.push({ text, start: textStart, end });
      text = '';
    };
    for (;;) {
      if (i >= n || src[i] === '\n') fail('unterminated string literal', 'strings must end with " on the same line');
      const ch = src[i];
      if (ch === '"') {
        flush(i);
        i++;
        break;
      }
      if (ch === '\\') {
        text += escape();
      } else if ((ch === '{' || ch === '}') && src[i + 1] === ch) {
        text += ch;
        i += 2;
      } else if (ch === '}') {
        failAt(i, 1, 'a } on its own in a formatted string', 'write }} for a brace');
      } else if (ch === '{') {
        flush(i);
        // the value runs to the matching }, past strings and brackets inside it
        const open = i;
        let j = i + 1;
        let depth = 0;
        let colon = -1;
        while (j < n && src[j] !== '\n') {
          const c = src[j];
          if (c === '"') {
            j++;
            while (j < n && src[j] !== '"' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
            if (src[j] !== '"') break;
          } else if (c === '(' || c === '[' || c === '{') depth++;
          else if (c === ')' || c === ']') depth--;
          else if (c === '}') {
            if (depth === 0) break;
            depth--;
          } else if (c === ':' && depth === 0) colon = j;
          j++;
        }
        if (src[j] !== '}') failAt(open, 1, 'this { has no } to close it', 'a value goes in braces, like {score}; write {{ for a brace');
        // after the last colon, a format like 5 or .2 (a colon of a ? b : c is followed by a space)
        let end = j;
        let spec = null;
        if (colon >= 0 && isSpec(src.slice(colon + 1, j))) {
          end = colon;
          spec = { ...parseSpec(src.slice(colon + 1, j)), start: colon + 1, end: j, line, col: colon + 2 - lineStart };
        }
        if (!src.slice(open + 1, end).trim()) failAt(open, j + 1 - open, 'nothing in these braces', 'put a value in them, like {score}, or write {{ and }} for braces');
        parts.push({ tokens: lex(src, open + 1, end, line, lineStart), spec, start: open + 1, end, open, close: j });
        i = j + 1;
        textStart = i;
      } else {
        text += ch;
        i++;
      }
    }
    tokens.push({ kind: 'fstring', text: src.slice(tokStart, i), parts, ...span() });
  };

  for (;;) {
    // Skip whitespace and comments.
    while (i < n) {
      const c = src[i];
      if (c === '\n') {
        i++;
        line++;
        lineStart = i;
      } else if (c === ' ' || c === '\t' || c === '\r') {
        i++;
      } else if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
      } else if (c === '/' && src[i + 1] === '*') {
        tokStart = i;
        tokLine = line;
        tokCol = i - lineStart + 1;
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') {
            line++;
            lineStart = i + 1;
          }
          i++;
        }
        if (i >= n) fail('unterminated block comment');
        i += 2;
      } else {
        break;
      }
    }

    tokStart = i;
    tokLine = line;
    tokCol = i - lineStart + 1;

    if (i >= n) {
      push('eof', '', null);
      return tokens;
    }

    const c = src[i];

    if (isDigit(c)) {
      let isFloat = false;
      let digits;
      if (c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2;
        const s = i;
        while (i < n && (isHex(src[i]) || src[i] === '_')) i++;
        digits = '0x' + src.slice(s, i).replaceAll('_', '');
        if (digits === '0x') fail('expected hex digits after 0x');
      } else if (c === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
        i += 2;
        const s = i;
        while (i < n && (src[i] === '0' || src[i] === '1' || src[i] === '_')) i++;
        digits = '0b' + src.slice(s, i).replaceAll('_', '');
        if (digits === '0b') fail('expected binary digits after 0b');
      } else {
        while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
        // "1.5" is a float, but "0..10" is a range: only take '.' if a digit follows.
        if (src[i] === '.' && isDigit(src[i + 1] ?? '')) {
          isFloat = true;
          i++;
          while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
        }
        if (src[i] === 'e' || src[i] === 'E') {
          const save = i;
          i++;
          if (src[i] === '+' || src[i] === '-') i++;
          if (isDigit(src[i] ?? '')) {
            isFloat = true;
            while (i < n && isDigit(src[i])) i++;
          } else {
            i = save;
          }
        }
        digits = src.slice(tokStart, i).replaceAll('_', '');
      }
      if (i < n && isIdent(src[i])) {
        while (i < n && isIdent(src[i])) i++;
        fail(`invalid number literal '${src.slice(tokStart, i)}'`);
      }
      const text = src.slice(tokStart, i);
      if (isFloat) {
        push('float', text, Number(digits));
      } else {
        const raw = Number(digits);
        if (raw > 0xffffffff) fail(`integer literal '${text}' does not fit in 32 bits`);
        // Literals up to 0xFFFFFFFF are allowed and wrap to signed i32.
        tokens.push({ kind: 'int', text, value: raw | 0, raw, ...span() });
      }
      continue;
    }

    if (isIdentStart(c)) {
      while (i < n && isIdent(src[i])) i++;
      const text = src.slice(tokStart, i);
      if (text === 'f' && i < n && src[i] === '"') {
        formatted();
        continue;
      }
      push(KEYWORDS.has(text) ? 'keyword' : 'ident', text, text);
      continue;
    }

    if (c === '"') {
      i++;
      let value = '';
      for (;;) {
        if (i >= n || src[i] === '\n') fail('unterminated string literal', 'strings must end with " on the same line');
        const ch = src[i];
        if (ch === '"') {
          i++;
          break;
        }
        if (ch === '\\') {
          value += escape();
        } else {
          value += ch;
          i++;
        }
      }
      push('string', src.slice(tokStart, i), value);
      continue;
    }

    // `raw text`: no escapes, and it can go on over several lines (sprites are written this way)
    if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\n') {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      if (i >= n) {
        i = tokStart + 1;
        fail('unterminated string literal', 'a string in backticks ends with another backtick: `like this`');
      }
      i++;
      tokens.push({ kind: 'string', text: src.slice(tokStart, i), value: src.slice(tokStart + 1, i - 1).replaceAll('\r', ''), raw: true, ...span() });
      continue;
    }

    let matched = null;
    for (const p of PUNCT) {
      if (src.startsWith(p, i)) {
        matched = p;
        break;
      }
    }
    if (matched) {
      i += matched.length;
      push('punct', matched, matched);
      continue;
    }

    i++;
    if (c === "'") fail("unexpected character '''", 'string literals use double quotes: "like this"');
    fail(`unexpected character '${c}'`);
  }
}
