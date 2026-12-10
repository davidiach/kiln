// Formatted strings: f"SCORE {score}" and f"{t:.2} s".
//
// The text between braces is a value, and after a colon, how to show it:
//
//   {x:5}     at least 5 characters wide: numbers on the right, text on the left
//   {x:<5}    on the left (> on the right)
//   {x:05}    numbers padded with zeros: 00042, -0042
//   {x:.2}    a float with exactly 2 decimals (without: up to 6, trailing zeros dropped)
//
// The prelude's __fmt_* functions build these strings at run time. The
// checker folds the ones whose values are all known with formatValue, which
// follows the same steps in the same floating-point arithmetic, so a string
// comes out the same either way.

export const MAX_WIDTH = 100;
export const MAX_PRECISION = 9;

// flags, as the prelude takes them
export const LEFT = 1;
export const RIGHT = 2;
export const ZERO = 4;

const SPEC = /^([<>])?(0)?(\d*)(?:\.(\d+))?$/;

/** Is this the text after a colon in braces a spec (rather than more of the value)? */
export const isSpec = (text) => text !== '' && SPEC.test(text);

/** A spec's parts: { align, zero, width, precision } (precision null when not given), or { error }. */
export function parseSpec(text) {
  const m = SPEC.exec(text);
  if (!m) return { error: `'${text}' isn't a format` };
  const width = m[3] ? Number(m[3]) : 0;
  const precision = m[4] !== undefined ? Number(m[4]) : null;
  if (width > MAX_WIDTH) return { error: `a width can be at most ${MAX_WIDTH}` };
  if (precision !== null && precision > MAX_PRECISION) return { error: `a float can show at most ${MAX_PRECISION} decimals` };
  return { align: m[1] ?? null, zero: !!m[2], width, precision };
}

/** The flags argument of the prelude's __fmt_* functions for a spec. */
export const specFlags = (spec) => (spec?.align === '<' ? LEFT : spec?.align === '>' ? RIGHT : 0) | (spec?.zero ? ZERO : 0);

/** Pad `body` (after `sign`) to the spec's width, the way the prelude does. */
function pad(sign, body, spec, number) {
  const width = spec?.width ?? 0;
  const n = sign.length + body.length;
  if (n >= width) return sign + body;
  const fill = width - n;
  if (number && spec.zero && spec.align === null) return sign + '0'.repeat(fill) + body;
  const left = spec.align === '<' || (spec.align === null && !number);
  return left ? sign + body + ' '.repeat(fill) : ' '.repeat(fill) + sign + body;
}

/** The digits of a whole number held in a float below 2^53, as the prelude writes them. */
function wholeDigits(v) {
  let p = 1.0;
  while (p * 10.0 <= v) p *= 10.0;
  let out = '';
  while (p >= 1.0) {
    let d = Math.floor(v / p);
    if (d * p > v) d -= 1;
    out += String(d);
    v -= d * p;
    p /= 10.0;
  }
  return out;
}

/** A float as f"{x}" or f"{x:.N}" shows it, without the padding: [sign, digits]. */
function floatParts(x, precision) {
  if (x !== x) return ['', 'NaN'];
  const neg = x < 0.0;
  const ax = neg ? -x : x;
  if (ax === Infinity) return [neg ? '-' : '', 'inf'];
  if (ax >= 9.0e15) {
    // too big for its digits to mean much: 1.5e20
    let e = Math.floor(Math.log(ax) / Math.log(10.0));
    let m = ax / Math.pow(10.0, e);
    if (m >= 10.0) {
      m /= 10.0;
      e += 1;
    }
    if (m < 1.0) {
      m *= 10.0;
      e -= 1;
    }
    return [neg ? '-' : '', floatParts(m, precision)[1] + 'e' + String(e)];
  }
  const auto = precision === null;
  let p = auto ? 6 : precision;
  let scale = 1.0;
  for (let k = 0; k < p; k++) scale *= 10.0;
  // fewer decimals where there aren't the bits for them
  let dropped = 0;
  while (p > 0 && ax * scale >= 9.0e15) {
    p -= 1;
    scale /= 10.0;
    dropped += 1;
  }
  const v = Math.floor(ax * scale + 0.5);
  let whole = Math.floor(v / scale);
  if (whole * scale > v) whole -= 1;
  let frac = v - whole * scale; // a whole number below 10^9
  let digits = wholeDigits(whole);
  if (auto) {
    // up to 6 decimals, without the zeros at the end, but at least one
    while (p > 1 && frac % 10 === 0) {
      frac /= 10;
      p -= 1;
    }
    if (p === 0) digits += '.0';
    else digits += '.' + String(frac).padStart(p, '0');
  } else if (p + dropped > 0) {
    digits += '.' + (p > 0 ? String(frac).padStart(p, '0') : '') + '0'.repeat(dropped);
  }
  return [neg && v !== 0 ? '-' : '', digits];
}

/** A value of type int, float, bool or str as a formatted string shows it. */
export function formatValue(value, type, spec = null) {
  switch (type) {
    case 'int': {
      const n = value | 0;
      return pad(n < 0 ? '-' : '', String(Math.abs(n)), spec, true);
    }
    case 'float': {
      const [sign, digits] = floatParts(value, spec?.precision ?? null);
      return pad(sign, digits, spec, true);
    }
    case 'bool':
      return pad('', value ? 'true' : 'false', spec, false);
    default:
      return pad('', value, spec, false);
  }
}
