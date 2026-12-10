// The Kiln playground: editor + live compiler + runner + inspector tabs.

import { compile, PRELUDE } from '../src/compiler.js';
import { rename } from '../src/rename.js';
import { profileLines } from '../src/runtime.js';
import { debugFrame } from '../src/debug.js';
import { createEditor } from './editor.js';
import { Runner } from './runner.js';
import { AudioEngine } from './audio.js';
import { highlightWat, escapeHtml } from './highlight.js';
import { createTour } from './tour.js';
import { makeScreen } from './lessons.js';
import { Recorder, MAX_SECONDS } from './recorder.js';
import { playerHTML } from './export.js';
import { TouchPad, padLayout, touchFirst, PAD_CSS } from './pad.js';

const $ = (s) => document.querySelector(s);
const EXAMPLES = window.KILN_EXAMPLES ?? [];
const MAX_CONSOLE_LINES = 600;

const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};

let current = null; // { id, title, code, filename? }
let runLog = []; // lines printed by the current run, for the tour's checks
let lastResult = null;
let lastGood = null;
let compileTimer = 0;
let activeTab = 'console';
let rendered = { wat: null, bytes: null };
let runtimeError = null;
let profileShown = null; // the Profile tab's numbers: { p: profileLines(...), main, frames }
let quietSwap = false; // the next swap only adds or removes the profiler's counters
let runningBuild = null; // the version the runner has: { src, profile, breaks }, to build the same program for stepping
let pendingBreak = null; // why the program paused ({ line } or { watch }), until stepping starts there
const watched = new Set(); // globals that pause the program when a frame changes them
let breaksTimer = 0;

const editor = createEditor($('#editor'), {
  onChange: onEdit,
  onRun: () => run(true),
  onRename: (at, name) => rename(editor.value, at, name),
  onBreakpoints: () => {
    clearTimeout(breaksTimer);
    breaksTimer = setTimeout(rebuildBreaks, 150);
  },
  // the piano roll plays notes on the page's audio
  sound: { now: () => audio.clock(), play: (events) => audio.notes(events) },
});
const audio = new AudioEngine({ muted: store.get('kiln.muted') === '1', onChange: showSound });
const runner = new Runner({
  audio,
  onDebug: showStop,
  onBreak: breakHit,
  hostOptions: { debugFrame }, // if workers aren't available
  canvas: $('#screen'),
  width: 320,
  height: 240,
  workerSource: window.KILN_WORKER ?? null,
  onPrint: printLines,
  onError: showRuntimeError,
  onState: showState,
  onSwap: showSwap,
  onSnapshot: showSnapshot,
  onProfile: showProfile,
  onTimeline: showTimeline,
});

$('#keep').checked = store.get('kiln.keep') !== '0';
$('#keep').addEventListener('change', () => store.set('kiln.keep', $('#keep').checked ? '1' : '0'));

// ------------------------------------------------------------- documents

$('#example').innerHTML =
  `<optgroup label="Learn"><option value="tour">Guided tour</option></optgroup>` +
  `<optgroup label="Examples">${EXAMPLES.map((e) => `<option value="${e.id}">${escapeHtml(e.title)}</option>`).join('')}</optgroup>`;
$('#example').addEventListener('change', () => {
  const id = $('#example').value;
  if (id === 'tour') openTour();
  else loadExample(id);
});

function setHash(h) {
  try {
    history.replaceState(null, '', '#' + h);
  } catch {}
}

/** Load a document (example, lesson or shared program) into the editor and run it. */
function openDoc(doc) {
  current = doc;
  setWatched([]);
  $('#filename').textContent = doc.filename ?? `${doc.id}.kiln`;
  editor.setValue(store.get(`kiln.draft.${doc.id}`) ?? doc.code);
  updateRevert();
  run(true);
}

function loadExample(id) {
  const ex = EXAMPLES.find((e) => e.id === id) ?? EXAMPLES[0];
  tour.close();
  $('#example').value = ex.id;
  setHash(ex.id);
  openDoc(ex);
}

function loadCode(code, name) {
  tour.close();
  setWatched([]);
  current = { id: 'shared', title: name, code };
  $('#example').value = '';
  $('#filename').textContent = 'shared.kiln';
  editor.setValue(code);
  updateRevert();
  run(true);
}

function openTour(i) {
  $('#example').value = 'tour';
  tour.open(i);
  setHash(tour.hash());
}

function updateRevert() {
  $('#revert').hidden = !current || current.id === 'shared' || editor.value === current.code;
}

$('#revert').addEventListener('click', () => {
  store.del(`kiln.draft.${current.id}`);
  editor.setValue(current.code);
  updateRevert();
  run(true);
});

// ------------------------------------------------------------- compiling

function onEdit(value) {
  tour.noteEdit();
  stopDebug(); // the lines it was stopped on may have moved
  if (current && current.id !== 'shared') {
    if (value === current.code) store.del(`kiln.draft.${current.id}`);
    else store.set(`kiln.draft.${current.id}`, value);
  }
  updateRevert();
  clearTimeout(compileTimer);
  compileTimer = setTimeout(() => {
    const r = doCompile();
    quietSwap = false;
    if (r.ok && $('#live').checked) {
      if (keepState() && runner.swap(r)) swapped(r);
      else start(r, false);
    }
  }, 250);
}

/** Live edits carry the running program's state over, except in the tour, where every edit starts afresh. */
function keepState() {
  return $('#keep').checked && !tour.active;
}

function doCompile({ profile = activeTab === 'profile' } = {}) {
  const src = editor.value;
  let r;
  try {
    // The name shows up in the source map, i.e. in the browser's devtools.
    // exportState: live edits can hand the program's state to the new version.
    // profile: while the Profile tab is open, statements count their runs.
    // hovers: what each name is, shown when the mouse rests on it in the editor.
    // breaks: the lines with breakpoints say when they run, to pause there.
    const breaks = [...editor.breakpoints].sort((a, b) => a - b);
    r = compile(src, { filename: $('#filename').textContent || 'program.kiln', exportState: true, profile, hovers: true, breaks });
    r.source = src;
    r.breaks = breaks.join(',');
  } catch (e) {
    r = { ok: false, errors: [{ message: `internal compiler error: ${e.message}`, span: { line: 1, col: 1, start: 0, end: 0 } }] };
    console.error(e);
  }
  lastResult = r;
  editor.setHovers(r.hovers, src);
  editor.setNames(r.names, r.hovers, src);
  editor.setSprites(r.sprites, src);
  editor.setTunes(r.tunes, src);
  editor.setMaps(r.maps, src);
  runtimeError = null;
  if (r.ok) {
    lastGood = r;
    editor.setErrors([]);
    showProblems([]);
    const s = r.stats;
    $('#stats').textContent = `${formatBytes(s.bytes)} of wasm · ${s.functions} function${s.functions === 1 ? '' : 's'} (${s.stripped} unused stripped) · compiled in ${r.time.toFixed(1)} ms`;
    refreshTab();
  } else {
    editor.setErrors(r.errors.map((e) => ({ start: e.span.start, end: e.span.end, line: e.span.line, message: e.message, hint: e.hint, fix: e.fix })), src);
    showProblems(r.errors);
    $('#stats').textContent = `${r.errors.length} error${r.errors.length === 1 ? '' : 's'}`;
  }
  return r;
}

function run(resetTime) {
  clearTimeout(compileTimer);
  const r = doCompile();
  if (r.ok) {
    start(r, resetTime);
  } else {
    runner.stop();
    const e = r.errors[0];
    editor.goTo(e.span.line, e.span.col);
  }
}

function start(r, resetTime) {
  clearConsole();
  snapshot = null;
  shownValues.clear();
  if (activeTab === 'state') renderState();
  profileShown = null;
  if (activeTab === 'profile') renderProfile();
  clearTimeout(swapTimer);
  $('#swapnote').classList.remove('show');
  $('#swapnote').textContent = '';
  // The tour starts every edit afresh, so the toggle doesn't apply there.
  $('#keep').parentElement.hidden = tour.active;
  tour.noteRestart();
  runner.start(r, { resetTime });
  runningBuild = { src: r.source, profile: !!r.profile, breaks: r.breaks };
  showPad(r);
}

/** `r` took over the running program's state. */
function swapped(r) {
  runningBuild = { src: r.source, profile: !!r.profile, breaks: r.breaks };
  showPad(r);
}

/**
 * The breakpoints changed: the program running (or paused) gets a build that
 * says when it runs their lines. It's the same program, so it carries on
 * exactly where it was, history to rewind through included. If the code in
 * the editor isn't what's running, the next run or edit takes them along.
 */
function rebuildBreaks() {
  if (!runningBuild || editor.value !== runningBuild.src || !['running', 'paused'].includes(runner.state)) return;
  if ([...editor.breakpoints].sort((a, b) => a - b).join(',') === runningBuild.breaks) return;
  const r = doCompile({ profile: runningBuild.profile });
  if (!r.ok) return;
  quietSwap = true;
  if (runner.swap(r, { keep: true })) swapped(r);
  else quietSwap = false;
}

/** A frame ran a line with a breakpoint, or changed a watched global, and the runner paused after it: step through it up to there. */
function breakHit(hit) {
  pendingBreak = hit;
  flashNote(hit.watch ? `paused: frame changed ${hit.watch}` : `paused: frame reached the breakpoint on line ${hit.line}`);
}

function setWatched(names) {
  watched.clear();
  for (const n of names) watched.add(n);
  runner.watched = [...watched];
}

function showProblems(errors) {
  const box = $('#problems');
  if (!errors.length) {
    box.innerHTML = '';
    return;
  }
  let html = errors
    .slice(0, 20)
    .map(
      (e, i) =>
        `<div class="problem-row"><button class="problem" data-i="${i}"><b>${e.span.line}:${e.span.col}</b>${escapeHtml(e.message)}${e.hint ? `<i>help: ${escapeHtml(e.hint)}</i>` : ''}</button>${
          e.fix ? `<button class="fix" data-i="${i}" title="Make this change (or put the caret on the error and press Ctrl+.)">${escapeHtml(e.fix.title)}</button>` : ''
        }</div>`,
    )
    .join('');
  if (runner.state === 'running') html += `<div class="problem note">Still running the last version that compiled.</div>`;
  box.innerHTML = html;
  box.querySelectorAll('button.problem').forEach((b) => {
    const e = errors[+b.dataset.i];
    b.addEventListener('click', () => editor.goTo(e.span.line, e.span.col));
  });
  box.querySelectorAll('button.fix').forEach((b) => {
    const e = errors[+b.dataset.i];
    b.addEventListener('click', () => editor.applyFix(e.fix));
  });
}

// ------------------------------------------------------------- running

function showState({ state, fps }) {
  const el = $('#runstate');
  el.className = 'runstate ' + state;
  const labels = {
    idle: 'idle',
    starting: 'starting',
    busy: 'running main()…',
    running: `running · ${fps ?? '–'} fps`,
    done: 'finished',
    stopped: 'stopped',
    error: 'runtime error',
    paused: 'paused',
  };
  el.textContent = labels[state] ?? state;
  showPause();
  updatePad();
  if (activeTab === 'state' && state !== 'running') renderState(); // values stop being editable
}

let swapTimer = 0;

/** After a live edit took over the program's state: say what carried over. */
function showSwap({ kept, partly, reset, added }) {
  if (quietSwap) {
    quietSwap = false; // the Profile tab swapping builds: nothing to report
    return;
  }
  const el = $('#swapnote');
  const names = (l) => (l.length > 3 ? `${l.slice(0, 3).join(', ')} +${l.length - 3}` : l.join(', '));
  const parts = [];
  if (reset.length) parts.push(`reset ${names(reset)}`);
  if (partly.length) parts.push(`partly kept ${names(partly)}`);
  if (added.length) parts.push(`new ${names(added)}`);
  el.textContent = `↻ updated${kept.length ? ', state kept' : ''}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
  el.title = [
    kept.length && `Kept: ${kept.join(', ')}`,
    partly.length && `Partly kept (some fields changed type or were removed): ${partly.join(', ')}`,
    reset.length && `Reset to their initial value (type changed): ${reset.join(', ')}`,
    added.length && `New: ${added.join(', ')}`,
    'Run starts the program over from main().',
  ]
    .filter(Boolean)
    .join('\n');
  showNote();
}

/** Say something briefly next to the run state. */
function flashNote(text, title = '') {
  const el = $('#swapnote');
  el.textContent = text;
  el.title = title;
  showNote();
}

function showNote() {
  const el = $('#swapnote');
  el.classList.add('show');
  clearTimeout(swapTimer);
  swapTimer = setTimeout(() => {
    el.classList.remove('show');
    swapTimer = setTimeout(() => (el.textContent = ''), 700); // after the fade
  }, 4000);
}

function clearConsole() {
  $('#tab-console').innerHTML = '';
  runLog = [];
}

function printLines(lines, dropped) {
  const box = $('#tab-console');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const frag = document.createDocumentFragment();
  if (dropped) frag.append(line(`… ${dropped} more lines not shown`, 'sys'));
  for (const l of lines) frag.append(line(l));
  runLog.push(...lines);
  if (runLog.length > 1000) runLog.splice(0, runLog.length - 1000);
  box.append(frag);
  while (box.childElementCount > MAX_CONSOLE_LINES) box.firstElementChild.remove();
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

function line(text, cls) {
  const div = document.createElement('div');
  div.className = 'line' + (cls ? ' ' + cls : '');
  div.textContent = text;
  return div;
}

function showRuntimeError(err) {
  runtimeError = err;
  const div = line('', 'bad');
  div.append(`runtime error: ${err.message}`);
  if (err.line) {
    const b = document.createElement('button');
    b.textContent = `go to line ${err.line}`;
    b.addEventListener('click', () => editor.goTo(err.line));
    div.append(' ', b);
    // underline the offending line
    const src = editor.value;
    let start = 0;
    for (let i = 1; i < err.line; i++) start = src.indexOf('\n', start) + 1;
    let end = src.indexOf('\n', start);
    if (end < 0) end = src.length;
    const indent = /^\s*/.exec(src.slice(start, end))[0].length;
    editor.setErrors([{ start: start + indent, end, line: err.line }]);
  }
  $('#tab-console').append(div);
  selectTab('console');
  $('#tab-console').scrollTop = $('#tab-console').scrollHeight;
}

$('#run').addEventListener('click', () => run(true));
$('#stop').addEventListener('click', () => runner.stop());
$('#fullscreen').addEventListener('click', () => {
  $('.screen-wrap')
    .requestFullscreen?.()
    ?.then(() => $('#screen').focus())
    .catch(() => {});
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    run(true);
  }
});

// ------------------------------------------------------------- sound

const SPEAKER = '<path class="body" d="M2 6h2.5L8 3v10L4.5 10H2z"/>';
const WAVES_ICON = '<path class="wave" d="M10.5 6a2.5 2.5 0 0 1 0 4M12.5 4a5.3 5.3 0 0 1 0 8"/>';
const MUTED_ICON = '<path class="wave" d="M10.5 6l4 4M14.5 6l-4 4"/>';

function showSound() {
  const b = $('#sound');
  const state = audio.state;
  const icon = state === 'on' ? WAVES_ICON : MUTED_ICON;
  const label = state === 'on' ? 'Sound on' : state === 'muted' ? 'Sound off' : 'Enable sound';
  b.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${SPEAKER}${icon}</svg>${label}`;
  b.dataset.state = state;
  b.dataset.wanted = String(state === 'locked' && audio.wanted);
  b.setAttribute('aria-pressed', String(state === 'on'));
  b.title = state === 'locked' ? 'Browsers only play sound after you interact with the page' : state === 'on' ? 'Mute' : 'Unmute';
}

// Any click or key press on the page counts as permission to play sound.
// Remember whether audio was still locked when the gesture began, so the
// first click on the sound button enables sound instead of muting it.
let lockedAtGesture = true;
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(
    type,
    () => {
      lockedAtGesture = audio.state === 'locked';
      audio.unlock();
    },
    { capture: true },
  );
}
$('#sound').addEventListener('click', () => {
  audio.setMuted(lockedAtGesture ? false : !audio.muted);
  store.set('kiln.muted', audio.muted ? '1' : '0');
});
showSound();

// ------------------------------------------------------------- touch controls

// On a touch screen, buttons under the screen press the keys the running
// program reads; a gamepad works everywhere (see pad.js).
document.head.append(Object.assign(document.createElement('style'), { textContent: PAD_CSS }));
const pad = new TouchPad($('#pad'), (code, down) => runner.hold(code, down));

/** The program `r` (a compile() result) is now the one running. */
function showPad(r) {
  const keys = r.keys ?? [];
  const { actions } = padLayout(keys);
  runner.actionKeys = actions.length ? actions : [32, 13];
  pad.setKeys(keys);
  updatePad();
}

function updatePad() {
  pad.show(touchFirst() && (runner.state === 'running' || runner.state === 'paused' || runner.state === 'starting'));
}

// ------------------------------------------------------------- pause and rewind

const PAUSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3" width="3" height="10" rx="0.5"/><rect x="9.5" y="3" width="3" height="10" rx="0.5"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>';
let seekingTo = null; // the frame last asked for, until the worker shows it
let focusScrub = false;

function showPause() {
  const b = $('#pause');
  const paused = runner.paused;
  b.innerHTML = paused ? `${PLAY_ICON}Resume` : `${PAUSE_ICON}Pause`;
  b.setAttribute('aria-pressed', String(paused));
  b.disabled = !paused && !(runner.state === 'running' && (runner.hasFrame || runner.hasAudio));
  b.title = paused ? 'Go on from the frame shown; later frames are dropped' : 'Pause, then step or drag back through the last 20 seconds';
}

/** The timeline under the screen while paused: { first, cur, last, t, tLast }, or null. */
function showTimeline(at) {
  $('#timeline').hidden = !at || !!debugging;
  showPause();
  if (!at) {
    seekingTo = null;
    pendingBreak = null;
    closeDebug(); // stopped, resumed or started again
    return;
  }
  const s = $('#scrub');
  s.min = at.first;
  s.max = at.last;
  if (seekingTo === null || seekingTo === at.cur) {
    s.value = at.cur; // don't pull the slider back to an older frame while it's being dragged
    seekingTo = null;
  }
  const back = at.t - at.tLast;
  $('#tl-label').textContent = at.cur === at.last ? `frame ${at.cur} · latest` : `frame ${at.cur} · \u2212${(-back).toFixed(2)} s`;
  $('#step-back').disabled = at.cur <= at.first;
  $('#step-fwd').disabled = at.cur >= at.last;
  const why = !runner.hasFrame ? 'Only frame() can be stepped through' : at.cur <= at.first ? "This frame's start isn't kept: go a frame forward first" : '';
  $('#dbg-start').disabled = !!why;
  $('#dbg-start').title = why || 'Step through this frame line by line (F11)';
  if (focusScrub) {
    focusScrub = false;
    s.focus();
  }
  if (pendingBreak !== null && !debugging) {
    pendingBreak = null;
    startDebug('continue');
  }
}

function seekTo(frame) {
  const at = runner.timeline;
  if (!at) return;
  frame = Math.max(at.first, Math.min(at.last, frame));
  seekingTo = frame;
  runner.seek(frame);
}

$('#pause').addEventListener('click', () => {
  stopDebug();
  if (runner.paused) runner.resume();
  else focusScrub = runner.pause(); // then the arrow keys step through frames
  showPause();
});
$('#scrub').addEventListener('input', () => seekTo(Number($('#scrub').value)));
$('#step-back').addEventListener('click', () => seekTo((seekingTo ?? runner.timeline?.cur ?? 0) - 1));
$('#step-fwd').addEventListener('click', () => seekTo((seekingTo ?? runner.timeline?.cur ?? 0) + 1));
showPause();

// ------------------------------------------------------------- stepping through a frame

// While paused, the frame shown can be run again line by line: a build of the
// same program with { debug: true } stops before a statement, and the editor
// marks that line while the State tab shows the locals, the calls on the way
// there and the globals as they are at that point. Every step runs the frame
// again from its start (see debugFrame in src/debug.js), so stepping never
// changes the program itself: stopping shows the whole frame again.
let debugging = null; // { frame, stop, waiting, state: the debug build's, seen: Map of the locals shown before }

/** How a function shows in the call stack: functions written as values are named after the one they're written in. */
const fnLabel = (name) => (name.includes('#') ? `fn in ${name.slice(0, name.indexOf('#'))}` : name) + '()';

/**
 * What to run up to from the stop `at` (null: the frame's start), see debugFrame. Going back
 * is the same as going on: each step runs the frame again from its start, so it can stop anywhere.
 */
function goalFor(kind, at) {
  const lines = editor.breakpoints;
  const watch = [...watched];
  if (kind === 'cursor') return { after: at?.step ?? 0, depth: -1, lines: lines.add(editor.caretLine), watch };
  if (kind === 'back') return { before: at.step, depth: at.depth, lines, watch };
  if (kind === 'back-continue') return { before: at.step, depth: -1, lines, watch };
  const depth = !at ? (kind === 'continue' ? -1 : Infinity) : { into: Infinity, over: at.depth, out: at.depth - 1, continue: -1 }[kind];
  return { after: at?.step ?? 0, depth, lines, watch };
}

/** Start stepping through the frame shown: stop at its first line, or with 'continue' at the first breakpoint. */
function startDebug(kind = 'into') {
  const at = runner.timeline;
  if (debugging || !runner.paused || !at) return;
  if (!runner.hasFrame) return flashNote('only frame() can be stepped through');
  if (at.cur <= at.first) return flashNote("this frame's start isn't kept: go a frame forward first");
  if (!runningBuild || editor.value !== runningBuild.src) return flashNote('the code changed since this version started: run it (Ctrl+Enter) to step through it');
  let r;
  try {
    r = compile(runningBuild.src, { filename: $('#filename').textContent || 'program.kiln', exportState: true, profile: runningBuild.profile, debug: true });
  } catch (e) {
    console.error(e);
    return flashNote(`couldn't build the program for stepping: ${e.message}`);
  }
  if (!r.ok) return flashNote(`couldn't build the program for stepping: ${r.errors[0].message}`);
  debugging = { frame: at.cur, stop: null, waiting: true, state: r.state, seen: new Map(), aim: aimOf(kind) };
  runner.debug(r, goalFor(kind, null));
  $('#timeline').hidden = true;
  $('#debugbar').hidden = false;
  $('#dbg-label').textContent = `frame ${at.cur} · running to ${kind === 'into' || kind === 'over' ? 'the first line' : (debugging.aim ?? 'the end')}…`;
  selectTab('state');
}

function debugStep(kind) {
  if (!debugging) return kind.startsWith('back') ? undefined : startDebug(kind);
  if (debugging.waiting || !debugging.stop || debugging.stop.error) return;
  debugging.waiting = true;
  debugging.aim = aimOf(kind);
  runner.debug(null, goalFor(kind, debugging.stop));
}

/** What a step is looking for, if it might not find it before the frame ends. */
function aimOf(kind) {
  if (kind === 'cursor') return `line ${editor.caretLine}`;
  if (kind !== 'continue') return null;
  const aims = [editor.breakpoints.size && 'a breakpoint', watched.size && `a change to ${[...watched].join(' or ')}`].filter(Boolean);
  return aims.length ? aims.join(' or ') : null;
}

/** Where a step stopped (see debugFrame); null-ish fields mean it ran to the end or failed. */
function showStop(stop, frame) {
  if (!debugging) return;
  debugging.waiting = false;
  if (stop.error && stop.steps === undefined) {
    // nothing ran: the program couldn't be set up for stepping
    stopDebug();
    return flashNote(stop.error);
  }
  if (stop.done) {
    const n = stop.steps;
    const aim = debugging.aim;
    stopDebug();
    if (stop.changed) {
      const c = stop.changed;
      editor.goTo(c.line, 1);
      return flashNote(`frame ${frame}: ${c.name} changed from ${c.from} to ${c.to} on line ${c.line}, as the frame ended`);
    }
    return flashNote(`frame ${frame} ran to its end${aim ? ` without reaching ${aim}` : ''} (${n.toLocaleString('en-US')} step${n === 1 ? '' : 's'})`);
  }
  debugging.stop = stop;
  if (stop.error) {
    editor.setDebugLine(stop.line ?? null, true);
    $('#dbg-label').textContent = `frame ${frame} · line ${stop.line} failed`;
  } else {
    editor.setDebugLine(stop.line);
    const c = stop.changed;
    $('#dbg-label').textContent = c
      ? `frame ${frame} · ${c.name}: ${c.from} → ${c.to} on line ${c.line}`
      : `frame ${frame} · step ${stop.step.toLocaleString('en-US')} · ${fnLabel(stop.stack.at(-1)?.fn ?? 'frame')} line ${stop.line}`;
    $('#dbg-label').title = $('#dbg-label').textContent;
  }
  for (const id of ['#dbg-continue', '#dbg-over', '#dbg-into', '#dbg-out']) $(id).disabled = !!stop.error;
  $('#dbg-out').disabled ||= stop.stack.length <= 1;
  $('#dbg-back').disabled = $('#dbg-back-continue').disabled = !(stop.step > 1);
  renderDebugVars();
  showValues();
}

/** Hovering a variable in the editor shows its value where the frame is stopped. */
function showValues() {
  const stop = debugging?.stop;
  if (!stop || stop.error) return editor.setDebugValues(null);
  const values = new Map();
  const at = new Map();
  for (const e of [...(debugging.state?.globals ?? []), ...(debugging.state?.arrays ?? [])]) if (e.at !== undefined) at.set(e.name, e.at);
  for (const e of snapshot ?? []) if (at.has(e.name)) values.set(at.get(e.name), e.value);
  for (const l of stop.locals) if (l.at !== undefined) values.set(l.at, l.value);
  editor.setDebugValues(values);
}

/** The State tab while stepping: where the frame stopped, the calls on the way there and the locals. */
function renderDebugVars() {
  const box = $('#tab-state .debug-vars');
  const stop = debugging?.stop;
  const appearing = box.hidden && !!stop;
  box.hidden = !stop;
  if (!stop) return;
  if (appearing) $('#tab-state').scrollTop = 0; // where it stopped, not the row of the global watched
  const where = box.querySelector('.debug-where');
  where.classList.toggle('error', !!stop.error);
  where.textContent = stop.error
    ? `Frame ${debugging.frame} failed on line ${stop.line}: ${stop.error}`
    : `Frame ${debugging.frame}, stopped ${stop.loop ? 'at the loop on' : 'before'} line ${stop.line}${stop.loop ? ', about to test it again' : ''}.`;
  if (stop.changed) {
    // what changed, and a link to the line that changed it
    const c = stop.changed;
    const b = document.createElement('button');
    b.className = 'link';
    b.textContent = `line ${c.line}`;
    b.addEventListener('click', () => editor.goTo(c.line, 1));
    const what = document.createElement('b');
    what.textContent = c.name;
    where.prepend(what, ` changed from ${c.from} to ${c.to} on `, b, c.fn ? ` in ${fnLabel(c.fn)}. ` : '. ');
  }
  const list = box.querySelector('.debug-stack');
  list.replaceChildren(
    ...[...stop.stack].reverse().map((f, i) => {
      const li = document.createElement('li');
      if (i === 0) li.className = 'innermost';
      const b = document.createElement('button');
      b.textContent = fnLabel(f.fn);
      b.title = `Show line ${f.line}`;
      b.addEventListener('click', () => editor.goTo(f.line, 1));
      const at = document.createElement('span');
      at.className = 'at';
      at.textContent = ` line ${f.line}`;
      li.append(b, at);
      return li;
    }),
  );
  const body = box.querySelector('.locals tbody');
  const locals = stop.locals ?? [];
  const fn = stop.stack.at(-1)?.fn;
  body.replaceChildren(
    ...locals.map((l) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<th></th><td class="val"><span></span></td><td class="ty"></td>`;
      tr.cells[0].textContent = l.name;
      tr.cells[0].title = l.name;
      tr.cells[1].firstChild.textContent = l.value;
      tr.cells[1].title = l.value;
      tr.cells[2].textContent = l.type;
      tr.cells[2].title = l.type;
      const key = `${stop.stack.length}:${fn}:${l.name}`;
      const before = debugging.seen.get(key);
      if (before !== undefined && before !== l.value) tr.cells[1].classList.add('changed');
      debugging.seen.set(key, l.value);
      return tr;
    }),
  );
  if (!locals.length) body.innerHTML = `<tr><td class="none" colspan="3">no locals here</td></tr>`;
}

/** Stop stepping: the frame is shown whole again. */
function stopDebug() {
  if (!debugging) return;
  runner.endDebug();
  closeDebug();
}

function closeDebug() {
  if (!debugging) return;
  debugging = null;
  editor.setDebugLine(null);
  editor.setDebugValues(null);
  $('#debugbar').hidden = true;
  $('#timeline').hidden = !runner.paused;
  renderDebugVars();
  if (activeTab === 'state') renderState();
}

$('#dbg-start').addEventListener('click', () => startDebug('into'));
$('#dbg-back-continue').addEventListener('click', () => debugStep('back-continue'));
$('#dbg-back').addEventListener('click', () => debugStep('back'));
$('#dbg-continue').addEventListener('click', () => debugStep('continue'));
$('#dbg-over').addEventListener('click', () => debugStep('over'));
$('#dbg-into').addEventListener('click', () => debugStep('into'));
$('#dbg-out').addEventListener('click', () => debugStep('out'));
$('#dbg-stop').addEventListener('click', stopDebug);

// F10 over, F11 into, Shift+F11 out, F8 continue, Ctrl+F10 to the caret's line, Shift+F10 back,
// Shift+F8 back to the previous breakpoint, Esc stops. While paused, the ones that go on start stepping.
let noMenu = false; // Shift+F10 also opens the context menu in some browsers
document.addEventListener('keydown', (e) => {
  if (!runner.paused || e.metaKey || e.altKey || e.defaultPrevented) return;
  const keys = e.ctrlKey ? { F10: 'cursor' } : e.shiftKey ? { F8: 'back-continue', F10: 'back', F11: 'out' } : { F8: 'continue', F10: 'over', F11: 'into' };
  const kind = keys[e.key];
  if (kind && (debugging || !['out', 'back', 'back-continue'].includes(kind))) {
    e.preventDefault();
    noMenu = e.key === 'F10' && e.shiftKey;
    debugStep(kind);
  } else if (e.key === 'Escape' && debugging && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault();
    stopDebug();
  }
});
document.addEventListener('contextmenu', (e) => {
  if (noMenu) e.preventDefault();
  noMenu = false;
});

// ------------------------------------------------------------- recording

const REC_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="4.5"/></svg>';
const recorder = new Recorder(runner, { onTick: showRecording, onDone: saveRecording });
$('#record').addEventListener('click', () => (recorder.recording ? recorder.stop() : recorder.start()));

function showRecording(seconds) {
  const b = $('#record');
  const s = Math.floor(seconds);
  b.innerHTML = `${REC_ICON}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  b.dataset.on = 'true';
  b.setAttribute('aria-pressed', 'true');
  b.title = 'Stop recording and save the GIF';
}

function showRecordIdle() {
  const b = $('#record');
  b.innerHTML = `${REC_ICON}GIF`;
  b.dataset.on = 'false';
  b.setAttribute('aria-pressed', 'false');
  b.title = `Record the screen as an animated GIF (up to ${MAX_SECONDS} s)`;
}

// Inside the Claude artifact viewer a page can't download files itself; it
// offers them through the viewer's downloads capability, which asks first.
let viewerDownloads = null;
window.claude?.use?.('downloads')?.then(
  (d) => (viewerDownloads = d),
  () => {},
);

/** Hand the viewer a file: through the viewer's downloads capability if there is one, else a download link. */
function offerFile(name, blob) {
  if (viewerDownloads) {
    viewerDownloads.save({ filename: name, data: blob }).catch((e) => {
      if (e?.code !== 'declined') printLines([`couldn't save ${name} here (${e?.message ?? e})`]);
    });
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

const programName = () => ($('#filename').textContent || 'program.kiln').replace(/\.kiln$/, '');

/** Save the GIF, and show it in the console with a button to save it again. */
function saveRecording({ gif, seconds, frames, limit }) {
  showRecordIdle();
  const name = programName() + '.gif';
  const blob = new Blob([gif], { type: 'image/gif' });
  const url = URL.createObjectURL(blob);
  const save = () => offerFile(name, blob);
  const stopped = limit === 'time' ? ` (stopped at ${MAX_SECONDS} s)` : limit === 'size' ? ' (stopped at the size limit)' : '';
  const div = line(`Recorded ${name}: ${seconds.toFixed(1)} s, ${frames} frame${frames === 1 ? '' : 's'}, ${formatBytes(gif.length)}${stopped} · `, 'sys rec');
  const button = document.createElement('button');
  button.textContent = 'save';
  button.addEventListener('click', save);
  div.append(button);
  const img = new Image();
  img.src = url;
  img.alt = `Recording of ${name}`;
  img.className = 'rec-preview';
  div.append(img);
  $('#tab-console').append(div);
  selectTab('console');
  $('#tab-console').scrollTop = $('#tab-console').scrollHeight;
  save();
}
showRecordIdle();

window.__kiln = { audio, runner, recorder };

// ------------------------------------------------------------- tabs

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)));

function selectTab(name) {
  const wasProfiling = activeTab === 'profile';
  activeTab = name;
  runner.wantSnapshots = name === 'state';
  runner.wantProfile = name === 'profile';
  if (name === 'state') renderState();
  if ((name === 'profile') !== wasProfiling) reprofile();
  tour?.noteTab(name);
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  refreshTab();
}

function refreshTab() {
  if (!lastGood) return;
  if (activeTab === 'wat' && rendered.wat !== lastGood) {
    rendered.wat = lastGood;
    $('#tab-wat pre').innerHTML = highlightWat(lastGood.wat);
  }
  if (activeTab === 'bytes' && rendered.bytes !== lastGood) {
    rendered.bytes = lastGood;
    renderBytes(lastGood);
  }
}

// ------------------------------------------------------------- profile tab

/**
 * Opening or leaving the Profile tab compiles the program again, with or
 * without counters, and swaps it in: the program carries on where it was.
 * A program that already finished runs again, to profile its main().
 */
function reprofile() {
  if (activeTab !== 'profile') {
    profileShown = null;
    editor.setHeat(null);
  } else {
    renderProfile();
  }
  if (!lastResult?.ok) return;
  const r = doCompile();
  if (!r.ok) return;
  if (runner.state === 'running') {
    quietSwap = true;
    if (runner.swap(r)) swapped(r);
    else start(r, false);
  } else if (runner.state === 'done' && activeTab === 'profile') {
    start(r, true);
  }
}

function showProfile(data, program) {
  if (activeTab !== 'profile' || !program?.profile) return;
  profileShown = { p: profileLines(program.profile, data.counts, data.frames), main: !!data.main, frames: data.frames };
  renderProfile();
}

const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const fmtRuns = (n) => (n >= 100 ? Math.round(n).toLocaleString('en-US') : String(Number(n.toFixed(n >= 10 ? 1 : 2))));
const pct = (x) => `${(100 * x).toFixed(x >= 0.1 ? 0 : 1)}%`;

function renderProfile() {
  const note = $('#tab-profile .prof-note');
  const fns = $('#tab-profile .prof-fns');
  const body = $('#tab-profile tbody');
  if (!profileShown) {
    note.textContent = runner.state === 'running' || runner.state === 'starting' ? 'Counting…' : 'Run a program to see which lines take its time.';
    fns.innerHTML = '';
    body.innerHTML = '';
    editor.setHeat(null);
    return;
  }
  const { p, main, frames } = profileShown;
  if (!p.total) {
    note.textContent = main ? 'main() ran no statements.' : 'Nothing ran in the last frames.';
    fns.innerHTML = '';
    body.innerHTML = '';
    editor.setHeat(null);
    return;
  }
  note.textContent = main
    ? `main() ran about ${fmtCount(p.total)} wasm instructions. The hot lines are tinted in the editor.`
    : `About ${fmtCount(p.total)} wasm instructions a frame, over the last ${frames} frames. The hot lines are tinted in the editor.`;
  fns.innerHTML = 'By function: ' + p.fns.slice(0, 6).map((f) => `<b>${escapeHtml(f.fn)}</b> ${pct(f.cost / p.total)}`).join(' · ');
  const top = p.lines.slice(0, 40);
  const max = top[0].cost || 1;
  const source = { user: editor.value.split('\n'), prelude: PRELUDE.split('\n') };
  body.innerHTML =
    `<tr class="head"><td class="share">share</td><td class="ln">line</td><td class="src">code</td><td class="runs">${main ? 'runs' : 'runs/frame'}</td></tr>` +
    top
      .map((l) => {
        const text = source[l.origin]?.[l.line - 1]?.trim() ?? '';
        const ln = l.origin === 'user' ? `<button data-line="${l.line}" title="Go to line ${l.line}">${l.line}</button>` : `<span title="${escapeHtml(l.fn)}, line ${l.line} of the prelude">${escapeHtml(l.fn)}</span>`;
        return `<tr class="${l.origin}"><td class="share"><i style="width:${((100 * l.cost) / max).toFixed(1)}%"></i><span>${pct(l.cost / p.total)}</span></td><td class="ln">${ln}</td><td class="src" title="${escapeHtml(text)}">${escapeHtml(text)}</td><td class="runs">${fmtRuns(l.runs)}</td></tr>`;
      })
      .join('');
  body.querySelectorAll('button[data-line]').forEach((b) => b.addEventListener('click', () => editor.goTo(+b.dataset.line)));
  const user = p.lines.filter((l) => l.origin === 'user' && l.cost / p.total >= 0.002);
  const umax = user[0]?.cost || 1;
  editor.setHeat(new Map(user.map((l) => [l.line, Math.sqrt(l.cost / umax)])));
}

// ------------------------------------------------------------- state tab

let snapshot = null; // the running program's globals and arrays, as last reported
const shownValues = new Map(); // name -> value text on screen, to flash what changed

function showSnapshot(entries, errors) {
  snapshot = entries;
  if (errors.length) $('#tab-state .state-error').textContent = errors.join('; ');
  if (activeTab === 'state') renderState();
}

const EYE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>';

function renderState() {
  const body = $('#tab-state > .vars tbody');
  const note = $('#tab-state .state-note');
  if (!snapshot) {
    body.innerHTML = '';
    note.textContent = 'Run a program to see its globals and arrays here.';
    return;
  }
  const running = runner.state === 'running';
  note.textContent = !snapshot.length
    ? 'This program has no globals or arrays of its own.'
    : running
      ? 'Updated as the program runs. Click a number, a bool or a function to change it, or the eye next to a global to pause when a frame changes it.'
      : debugging
        ? 'Globals and arrays as they are at this point of the frame.'
        : runner.paused
          ? 'As they are after the frame shown. Step through it to see them change line by line.'
          : 'The values the program ended with.';
  const names = snapshot.map((e) => e.name).join('\n');
  if (body.dataset.names !== names) {
    body.dataset.names = names;
    body.innerHTML = snapshot
      .map(
        (e) =>
          `<tr data-name="${escapeHtml(e.name)}"><th>${e.watchable ? `<button class="watch" aria-label="Pause when ${escapeHtml(e.name)} changes">${EYE_ICON}</button>` : ''}${escapeHtml(e.name)}</th><td class="val"></td><td class="ty">${escapeHtml(e.type)}</td></tr>`,
      )
      .join('');
    body.querySelectorAll('button.watch').forEach((b) =>
      b.addEventListener('click', () => {
        const name = b.closest('tr').dataset.name;
        setWatched(watched.has(name) ? [...watched].filter((n) => n !== name) : [...watched, name]);
        renderState();
      }),
    );
  }
  body.querySelectorAll('button.watch').forEach((b) => {
    const on = watched.has(b.closest('tr').dataset.name);
    b.setAttribute('aria-pressed', String(on));
    b.title = on ? 'Pausing when a frame changes it: click to stop' : 'Pause when a frame changes it, at the line that does';
  });
  snapshot.forEach((e, i) => {
    const row = body.rows[i];
    const ty = row.querySelector('.ty');
    ty.textContent = e.type;
    ty.title = e.type; // function types can be long
    const cell = row.querySelector('.val');
    if (cell.querySelector('input, select')) return; // being edited
    const before = shownValues.get(e.name);
    shownValues.set(e.name, e.value);
    const canEdit = e.editable && running;
    const el = document.createElement(canEdit ? 'button' : 'span');
    el.textContent = e.value;
    el.title = canEdit ? `${e.value}\nClick to change` : e.value;
    if (canEdit) el.addEventListener('click', () => editValue(cell, e));
    cell.replaceChildren(el);
    if (before !== undefined && before !== e.value) {
      cell.classList.remove('changed');
      void cell.offsetWidth; // restart the flash
      cell.classList.add('changed');
    }
  });
}

function editValue(cell, entry) {
  // a function value picks from the functions of its type; anything else is typed
  const input = document.createElement(entry.choices ? 'select' : 'input');
  if (entry.choices) {
    for (const c of entry.choices) input.add(new Option(c, c));
    input.addEventListener('change', () => done(true));
  }
  input.value = entry.exact ?? entry.value;
  input.spellcheck = false;
  input.setAttribute('aria-label', `New value for ${entry.name}`);
  const done = (commit) => {
    if (!input.isConnected) return;
    if (commit) {
      runner.poke(entry.name, input.value);
      $('#tab-state .state-error').textContent = '';
    }
    cell.replaceChildren();
    shownValues.delete(entry.name);
    renderState();
  };
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') done(true);
    else if (ev.key === 'Escape') done(false);
  });
  input.addEventListener('blur', () => done(false));
  cell.replaceChildren(input);
  input.focus();
  if (!entry.choices) input.select();
}

function renderBytes(r) {
  const bytes = r.binary;
  const owner = new Int16Array(bytes.length);
  r.sections.forEach((s, i) => owner.fill(i, s.start, s.end));
  $('#tab-bytes .legend').innerHTML = r.sections
    .map((s, i) => `<button data-off="${s.start}"><i class="sec${i % 11}"></i>${escapeHtml(s.name)} <small>${s.end - s.start} B</small></button>`)
    .join('');
  const hex = (b) => b.toString(16).padStart(2, '0');
  const rows = [];
  for (let off = 0; off < bytes.length; off += 16) {
    let cells = '';
    let ascii = '';
    let open = -1;
    for (let i = off; i < off + 16; i++) {
      if (i >= bytes.length) {
        cells += '   ';
        continue;
      }
      if (owner[i] !== open) {
        if (open >= 0) cells += '</span>';
        open = owner[i];
        cells += `<span class="sec${open % 11}">`;
      }
      cells += hex(bytes[i]) + ' ';
      const b = bytes[i];
      ascii += b >= 0x20 && b < 0x7f ? escapeHtml(String.fromCharCode(b)) : '·';
    }
    if (open >= 0) cells += '</span>';
    rows.push(`<span class="off">${off.toString(16).padStart(6, '0')}</span>  ${cells} <span class="asc">${ascii}</span>`);
  }
  const pre = $('#tab-bytes .hex');
  pre.innerHTML = rows.join('\n');
  $('#tab-bytes .legend').querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      const row = Math.floor(+b.dataset.off / 16);
      const lh = parseFloat(getComputedStyle(pre).lineHeight) || 19;
      $('#tab-bytes').scrollTop = pre.offsetTop + row * lh - 8;
    }),
  );
}

function formatBytes(n) {
  return n < 1024 ? `${n} bytes` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`;
}

// ------------------------------------------------------------- sharing

let inFrame = true;
try {
  inFrame = window.self !== window.top;
} catch {}
if (inFrame) $('#share').hidden = true;

// Export: the program as one standalone page that plays it, without the editor.
if (!window.KILN_PLAYER) $('#export').hidden = true;
let exportTimer = 0;
$('#export').addEventListener('click', () => {
  const btn = $('#export');
  const name = programName();
  const r = compile(editor.value, { filename: `${name}.kiln` });
  clearTimeout(exportTimer);
  if (r.ok) {
    offerFile(`${name}.html`, new Blob([playerHTML({ name, compiled: r, player: window.KILN_PLAYER })], { type: 'text/html' }));
    btn.textContent = 'Exported';
  } else {
    btn.textContent = 'Fix errors first';
  }
  exportTimer = setTimeout(() => (btn.textContent = 'Export'), 1800);
});

$('#format').addEventListener('click', () => editor.format());

$('#share').addEventListener('click', async () => {
  const data = await encode(editor.value);
  const url = location.href.split('#')[0] + '#s=' + data;
  try {
    history.replaceState(null, '', url);
  } catch {}
  const btn = $('#share');
  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = 'Link copied';
  } catch {
    btn.textContent = 'Link in address bar';
  }
  setTimeout(() => (btn.textContent = 'Share'), 1800);
});

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function encode(text) {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'undefined') return 'p' + b64url(raw);
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return 'z' + b64url(new Uint8Array(await new Response(stream).arrayBuffer()));
}

async function decode(data) {
  const bytes = unb64url(data.slice(1));
  if (data[0] === 'p') return new TextDecoder().decode(bytes);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new TextDecoder().decode(await new Response(stream).arrayBuffer());
}

// ------------------------------------------------------------- tour

const tour = createTour({
  root: $('#lesson'),
  store,
  api: {
    open(doc) {
      openDoc(doc);
      setHash(tour.hash());
    },
    getCode: () => editor.value,
    setCode(code) {
      editor.setValue(code);
      if (code === current.code) store.del(`kiln.draft.${current.id}`);
      else store.set(`kiln.draft.${current.id}`, code);
      updateRevert();
      run(true);
    },
    context: tourContext,
    activeTab: () => activeTab,
    exit: () => loadExample('hello'),
    example: (id) => loadExample(id),
    celebrate: () => audio.chime(),
  },
});

$('#tour').addEventListener('click', () => openTour());

/** What the running program is doing right now, for the lesson checks. */
function tourContext() {
  if (!lastResult?.ok || runner.state === 'error' || runner.state === 'stopped') return null;
  const pixels = $('#screen').getContext('2d').getImageData(0, 0, 320, 240).data;
  const i = runner.input;
  return {
    source: editor.value,
    output: runLog.slice(),
    screen: makeScreen(pixels),
    input: { mouseX: i.mouseX, mouseY: i.mouseY, mouseDown: i.mouseDown },
    elapsed: runner.elapsed(),
    sounds: runner.stats?.sounds ?? 0,
    maxSounds: runner.stats?.maxSounds ?? 0,
    notes: runner.stats?.notes ?? new Set(),
  };
}

// ------------------------------------------------------------- boot

async function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h === 'tour' || h.startsWith('tour-')) {
    const i = tour.indexFor(h);
    if (!(tour.active && tour.hash() === `tour-${i + 1}`)) openTour(i);
    return;
  }
  if (h.startsWith('s=')) {
    try {
      loadCode(await decode(h.slice(2)), 'Shared program');
      return;
    } catch {
      /* fall through to the default example */
    }
  }
  if (current && current.id === h && !tour.active) return;
  loadExample(EXAMPLES.some((e) => e.id === h) ? h : 'hello');
}

window.addEventListener('hashchange', route);
route();
