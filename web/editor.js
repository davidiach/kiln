// A small code editor: a transparent <textarea> on top of a highlighted
// <pre>, with line numbers, auto-indent, error underlines, and a tooltip
// saying what the name under the mouse is.

import { highlightKiln } from './highlight.js';

export function createEditor(root, { onChange, onRun }) {
  root.classList.add('editor');
  root.innerHTML = `
    <div class="gutter" aria-hidden="true"><div class="gutter-inner"></div></div>
    <div class="code">
      <pre class="hl" aria-hidden="true"><code></code></pre>
      <textarea spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Kiln source code"></textarea>
    </div>`;
  const ta = root.querySelector('textarea');
  const pre = root.querySelector('pre');
  const code = pre.querySelector('code');
  const gutter = root.querySelector('.gutter-inner');
  let marks = [];
  let errorLines = new Set();
  let lineCount = 0;
  let heat = null; // line -> 0..1, from the Profile tab

  function render() {
    code.innerHTML = highlightKiln(ta.value, marks) + '\n';
    const n = ta.value.split('\n').length;
    if (n !== lineCount || errorLines.size || gutter.querySelector('.bad')) {
      lineCount = n;
      let html = '';
      for (let i = 1; i <= n; i++) html += `<div${errorLines.has(i) ? ' class="bad"' : ''}>${i}</div>`;
      gutter.innerHTML = html;
      paintHeat();
    }
    sync();
  }

  /** Tint the line numbers of hot lines. */
  function paintHeat() {
    const rows = gutter.children;
    for (let i = 0; i < rows.length; i++) {
      const h = heat?.get(i + 1);
      if (h) {
        rows[i].classList.add('hot');
        rows[i].style.setProperty('--heat', h.toFixed(3));
      } else if (rows[i].classList.contains('hot')) {
        rows[i].classList.remove('hot');
        rows[i].style.removeProperty('--heat');
      }
    }
  }

  function sync() {
    pre.scrollTop = ta.scrollTop;
    pre.scrollLeft = ta.scrollLeft;
    gutter.style.transform = `translateY(${-ta.scrollTop}px)`;
  }

  function insert(text) {
    // execCommand keeps the browser's undo stack intact; fall back if unsupported.
    if (!document.execCommand?.('insertText', false, text)) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }

  function lineStartOf(pos) {
    return ta.value.lastIndexOf('\n', pos - 1) + 1;
  }

  function selectLines() {
    const s = lineStartOf(ta.selectionStart);
    let e = ta.value.indexOf('\n', ta.selectionEnd - (ta.selectionEnd > ta.selectionStart && ta.value[ta.selectionEnd - 1] === '\n' ? 1 : 0));
    if (e < 0) e = ta.value.length;
    ta.setSelectionRange(s, e);
    return ta.value.slice(s, e).split('\n');
  }

  function replaceLines(lines) {
    const s = ta.selectionStart;
    insert(lines.join('\n'));
    ta.setSelectionRange(s, s + lines.join('\n').length);
  }

  // ---- hovering a name shows what it is: a variable's type, a function's signature
  const tip = document.createElement('div');
  tip.className = 'hover-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  root.querySelector('.code').append(tip);
  let hovers = []; // [{ start, end, line, col, text }], sorted by start
  let hoverSource = null; // the source they describe; once the text changes they're stale
  let lineStarts = [];
  let hoverTimer = 0;
  let shownHover = null;
  let metrics = null;

  function measure() {
    const cs = getComputedStyle(ta);
    const probe = document.createElement('span');
    probe.textContent = 'x'.repeat(64);
    code.append(probe);
    const charW = probe.getBoundingClientRect().width / 64;
    probe.remove();
    return { charW, lineH: parseFloat(cs.lineHeight) || 20, padL: parseFloat(cs.paddingLeft) || 0, padT: parseFloat(cs.paddingTop) || 0 };
  }

  /** The offset in the source of the character under the mouse, or -1. */
  function offsetAt(clientX, clientY) {
    if (ta.value !== hoverSource) return -1;
    metrics ??= measure();
    const r = ta.getBoundingClientRect();
    const x = clientX - r.left - metrics.padL + ta.scrollLeft;
    const y = clientY - r.top - metrics.padT + ta.scrollTop;
    const line = Math.floor(y / metrics.lineH);
    if (x < 0 || y < 0 || line >= lineStarts.length) return -1;
    const start = lineStarts[line];
    const end = line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : hoverSource.length;
    const want = Math.floor(x / metrics.charW);
    let colAt = 0;
    for (let i = start; i < end; i++) {
      const w = hoverSource[i] === '\t' ? 2 - (colAt % 2) : 1; // tab-size: 2
      if (want < colAt + w) return i;
      colAt += w;
    }
    return -1;
  }

  function hoverAt(offset) {
    if (offset < 0) return null;
    let lo = 0;
    let hi = hovers.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hovers[mid].end <= offset) lo = mid + 1;
      else if (hovers[mid].start > offset) hi = mid - 1;
      else return hovers[mid];
    }
    return null;
  }

  function hideTip() {
    clearTimeout(hoverTimer);
    tip.hidden = true;
    shownHover = null;
  }

  function showTip(h) {
    shownHover = h;
    tip.textContent = h.text;
    tip.hidden = false;
    metrics ??= measure();
    const box = tip.parentElement.getBoundingClientRect();
    const line = hoverSource.slice(0, h.start).split('\n').length - 1;
    const col = h.start - lineStarts[line];
    let left = metrics.padL + col * metrics.charW - ta.scrollLeft;
    let top = metrics.padT + (line + 1) * metrics.lineH - ta.scrollTop + 4;
    const w = tip.offsetWidth;
    const tall = tip.offsetHeight;
    // below the name, or above it if there's no room, and inside the editor
    if (top + tall > box.height - 4) top = Math.max(4, top - metrics.lineH - tall - 8);
    left = Math.max(4, Math.min(left, box.width - w - 4));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  ta.addEventListener('mousemove', (e) => {
    if (!hovers.length || e.buttons) return;
    const at = offsetAt(e.clientX, e.clientY);
    if (shownHover && at >= shownHover.start && at < shownHover.end) return;
    hideTip();
    hoverTimer = setTimeout(() => {
      const h = hoverAt(offsetAt(e.clientX, e.clientY));
      if (h) showTip(h);
    }, 300);
  });
  for (const ev of ['mouseleave', 'mousedown', 'keydown', 'blur']) ta.addEventListener(ev, hideTip);
  addEventListener('resize', () => (metrics = null));

  ta.addEventListener('input', () => {
    hideTip();
    render();
    onChange?.(ta.value);
  });
  ta.addEventListener('scroll', () => {
    hideTip();
    sync();
  });

  ta.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      onRun?.();
      return;
    }
    if (mod && e.key === '/') {
      e.preventDefault();
      const lines = selectLines();
      const allCommented = lines.every((l) => !l.trim() || /^\s*\/\//.test(l));
      replaceLines(lines.map((l) => (!l.trim() ? l : allCommented ? l.replace(/^(\s*)\/\/ ?/, '$1') : l.replace(/^(\s*)/, '$1// '))));
      return;
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      const multi = ta.value.slice(ta.selectionStart, ta.selectionEnd).includes('\n');
      if (e.shiftKey || multi) {
        const lines = selectLines();
        replaceLines(lines.map((l) => (e.shiftKey ? l.replace(/^ {1,2}/, '') : '  ' + l)));
      } else {
        insert('  ');
      }
      return;
    }
    if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      const before = ta.value.slice(lineStartOf(ta.selectionStart), ta.selectionStart);
      let indent = /^\s*/.exec(before)[0];
      if (/[{(\[]\s*$/.test(before)) indent += '  ';
      insert('\n' + indent);
      return;
    }
    if (e.key === '}' && !mod) {
      const s = lineStartOf(ta.selectionStart);
      const before = ta.value.slice(s, ta.selectionStart);
      if (before.length >= 2 && /^\s+$/.test(before) && ta.selectionStart === ta.selectionEnd) {
        e.preventDefault();
        ta.setSelectionRange(ta.selectionStart - 2, ta.selectionStart);
        insert('}');
      }
    }
  });

  return {
    get value() {
      return ta.value;
    },
    setValue(v) {
      ta.value = v;
      ta.scrollTop = 0;
      marks = [];
      errorLines = new Set();
      render();
    },
    /** heat: Map of line -> 0..1, or null to clear it. */
    setHeat(h) {
      heat = h;
      paintHeat();
    },
    /** What the names in `source` are, from compile(source, { hovers: true }). */
    setHovers(list, source) {
      hideTip();
      hovers = list ?? [];
      hoverSource = source;
      lineStarts = [0];
      for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
    },
    /** errors: [{ start, end, line }] */
    setErrors(errors) {
      marks = errors.map((e) => [e.start, Math.max(e.end, e.start + 1)]);
      errorLines = new Set(errors.map((e) => e.line));
      render();
    },
    goTo(line, col = 1) {
      const lines = ta.value.split('\n');
      let pos = 0;
      for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
      pos += col - 1;
      ta.focus();
      ta.setSelectionRange(pos, pos);
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
      ta.scrollTop = Math.max(0, (line - 4) * lh);
      sync();
    },
    focus() {
      ta.focus();
    },
  };
}
