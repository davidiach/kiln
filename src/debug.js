// Stepping through a frame, for the playground's debugger. Kept out of
// runtime.js so a page that only plays a program (see player.js) doesn't
// carry it.

import { explainError, debugHelpers } from './runtime.js';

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
 *   goal = { before, depth, lines }: looks back instead. It runs up to step
 *   `before` and returns { back: n }, the last step before it that would stop
 *   with that depth and those lines (0: none). Run again from the same state
 *   with { after: n - 1, depth: Infinity } to stop there.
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
  hooks.enter = (f) => stack.push({ fn: d.fns[f], line: 0 });
  hooks.leave = () => stack.pop();
  // goal.before: look back instead, for the last step before that one the goal would stop at
  const back = goal.before !== undefined;
  let found = 0;
  hooks.step = (id) => {
    steps++;
    const s = d.steps[id];
    const top = stack.at(-1);
    if (top) top.line = s.line;
    if (back) {
      if (steps >= goal.before) throw STOP;
      if (stack.length <= goal.depth || goal.lines?.has(s.line)) found = steps;
      return 0;
    }
    if (steps <= goal.after) return 0;
    if (stack.length <= goal.depth || goal.lines?.has(s.line)) {
      stopped = { id, step: steps, depth: stack.length, stack: stack.map((f) => ({ ...f })) };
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
  if (!stopped) return { done: true, steps };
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
