// Stepping through a frame, for the playground's debugger. Kept out of
// runtime.js so a page that only plays a program (see player.js) doesn't
// carry it.

import { explainError, debugHelpers, globalWatcher } from './runtime.js';

const { memoryReader, leavesOf, decode, show, typeName, align16, ensure, idleHooks } = debugHelpers;

const STOP = Symbol('stop');

/**
 * Run frame(t) of a program compiled with { debug: true } up to the statement
 * `goal` picks, and say what's there. Steps are counted from the start of the
 * frame, so the same goal from the same state stops at the same place.
 *
 *   goal = { after, depth, lines }: the first step after `after` steps that's
 *   at most `depth` calls deep (Infinity: any step; -1: none), or on one of
 *   `lines` (breakpoints, a Set of line numbers).
 *   goal.watch: names of globals. A statement that changes one stops the
 *   frame before the next statement, with `changed: { name, from, to, line,
 *   fn }` saying which, from what to what, and where it happened.
 *   goal = { before, depth, lines, watch }: looks back instead. It runs up to
 *   step `before` and returns { back: n }, the last step before it that would
 *   stop with that depth, those lines or a change (0: none). Run again from
 *   the same state with { after: n - 1, depth: Infinity, watch } to stop there.
 *
 * Returns { done: true, steps } if the frame ends first, { error, line, steps }
 * if it stops with a runtime error, or { step, id, line, col, depth, stack,
 * locals } where it stopped: `step` counts from 1, `stack` lists the calls
 * from the outermost as { fn, line }, and `locals` the variables in scope as
 * { name, type, value, at }, `at` being where each is declared in the source.
 * Memory is left as the program had it there, mid-frame.
 */
export function debugFrame(inst, t, goal) {
  const d = inst.compiled.debug;
  if (!d) throw new Error('debugFrame needs a program compiled with { debug: true }');
  const hooks = inst.debugHooks;
  const vectors = inst.compiled.state?.vectors ?? 0;
  const scratch = align16(inst.dataEnd) + 16 * vectors + 16;
  ensure(inst.exports.memory, scratch + d.bytes);
  const stack = [];
  let steps = 0;
  let stopped = null;
  // goal.before: look back instead, for the last step before that one the goal would stop at
  const back = goal.before !== undefined;
  let found = 0;
  // goal.watch: compared at every step, call and return, so a change is caught
  // in the statement that made it (the line the innermost call is on then)
  const watcher = goal.watch?.length ? globalWatcher(inst, goal.watch) : null;
  let seen = watcher?.sample();
  let armed = back || !goal.after; // past the place stepping goes on from: changes count from here
  let change = null;
  const check = () => {
    if (!watcher || change) return;
    const now = watcher.sample();
    const i = watcher.changed(seen, now);
    if (i < 0) return;
    if (armed) {
      const top = stack.at(-1);
      change = { name: watcher.names[i], from: watcher.text(i, seen), to: watcher.text(i, now), line: top?.line ?? 0, fn: top?.fn ?? null };
    }
    seen = now;
  };
  hooks.enter = (f) => {
    check();
    stack.push({ fn: d.fns[f], line: 0 });
  };
  hooks.leave = () => {
    check();
    stack.pop();
  };
  hooks.step = (id) => {
    check();
    steps++;
    const s = d.steps[id];
    const top = stack.at(-1);
    if (top) top.line = s.line;
    if (back) {
      if (steps >= goal.before) throw STOP;
      if (stack.length <= goal.depth || goal.lines?.has(s.line) || change) found = steps;
      change = null;
      return 0;
    }
    if (steps <= goal.after) {
      if (steps === goal.after) armed = true;
      return 0;
    }
    if (stack.length <= goal.depth || goal.lines?.has(s.line) || change) {
      stopped = { id, step: steps, depth: stack.length, stack: stack.map((f) => ({ ...f })) };
      if (change) stopped.changed = change;
      return scratch;
    }
    return 0;
  };
  hooks.stop = () => {
    throw STOP;
  };
  inst.clock.now = t;
  try {
    if (inst.hasFrame) inst.exports.frame(t);
  } catch (e) {
    if (e !== STOP) {
      const err = explainError(e, inst.positions);
      return { error: err.message, line: err.line, steps, stack: stack.map((f) => ({ ...f })) };
    }
  } finally {
    Object.assign(hooks, idleHooks());
  }
  if (back) return { back: found };
  // a change in the frame's last statement has no next one to stop before
  if (!stopped) return change ? { done: true, steps, changed: change } : { done: true, steps };
  const s = d.steps[stopped.id];
  const { read } = memoryReader(inst);
  const arrays = inst.compiled.state?.arrays ?? [];
  const locals = s.locals.map((l) => {
    const leaves = leavesOf(l.type);
    const value = decode(l.type, (i) => read(scratch + l.offs[i], leaves[i]));
    return { name: l.name, type: typeName(l.type), value: show(l.type, value, arrays), at: l.at };
  });
  return { ...stopped, line: s.line, col: s.col, loop: s.loop, locals };
}
