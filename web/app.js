// The Kiln playground: editor + live compiler + runner + inspector tabs.

import { compile, PRELUDE } from '../src/compiler.js';
import { rename } from '../src/rename.js';
import { profileLines } from '../src/runtime.js';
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

const editor = createEditor($('#editor'), { onChange: onEdit, onRun: () => run(true), onRename: (at, name) => rename(editor.value, at, name) });
const audio = new AudioEngine({ muted: store.get('kiln.muted') === '1', onChange: showSound });
const runner = new Runner({
  audio,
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
      if (keepState() && runner.swap(r)) showPad(r);
      else start(r, false);
    }
  }, 250);
}

/** Live edits carry the running program's state over, except in the tour, where every edit starts afresh. */
function keepState() {
  return $('#keep').checked && !tour.active;
}

function doCompile() {
  const src = editor.value;
  let r;
  try {
    // The name shows up in the source map, i.e. in the browser's devtools.
    // exportState: live edits can hand the program's state to the new version.
    // profile: while the Profile tab is open, statements count their runs.
    // hovers: what each name is, shown when the mouse rests on it in the editor.
    r = compile(src, { filename: $('#filename').textContent || 'program.kiln', exportState: true, profile: activeTab === 'profile', hovers: true });
  } catch (e) {
    r = { ok: false, errors: [{ message: `internal compiler error: ${e.message}`, span: { line: 1, col: 1, start: 0, end: 0 } }] };
    console.error(e);
  }
  lastResult = r;
  editor.setHovers(r.hovers, src);
  editor.setNames(r.names, r.hovers, src);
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
  showPad(r);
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
  $('#timeline').hidden = !at;
  showPause();
  if (!at) {
    seekingTo = null;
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
  if (focusScrub) {
    focusScrub = false;
    s.focus();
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
  if (runner.paused) runner.resume();
  else focusScrub = runner.pause(); // then the arrow keys step through frames
  showPause();
});
$('#scrub').addEventListener('input', () => seekTo(Number($('#scrub').value)));
$('#step-back').addEventListener('click', () => seekTo((seekingTo ?? runner.timeline?.cur ?? 0) - 1));
$('#step-fwd').addEventListener('click', () => seekTo((seekingTo ?? runner.timeline?.cur ?? 0) + 1));
showPause();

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
    if (!runner.swap(r)) start(r, false);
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

function renderState() {
  const body = $('#tab-state tbody');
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
      ? 'Updated as the program runs. Click a number, a bool or a function to change it.'
      : 'The values the program ended with.';
  const names = snapshot.map((e) => e.name).join('\n');
  if (body.dataset.names !== names) {
    body.dataset.names = names;
    body.innerHTML = snapshot
      .map((e) => `<tr data-name="${escapeHtml(e.name)}"><th>${escapeHtml(e.name)}</th><td class="val"></td><td class="ty">${escapeHtml(e.type)}</td></tr>`)
      .join('');
  }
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
