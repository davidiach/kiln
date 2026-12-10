#!/usr/bin/env node
// The Kiln command-line tool.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { compile, formatError, withSourceMapURL, applyFix, PRELUDE } from '../src/compiler.js';
import { format } from '../src/format.js';
import { instantiate, takeProfile, profileLines } from '../src/runtime.js';
import { encodePNG } from '../src/png.js';
import { GifEncoder } from '../src/gif.js';
import { playerHTML } from '../web/export.js';
import { renderSounds, encodeWav } from '../src/synth.js';

const USAGE = `kiln: a tiny language that compiles to WebAssembly

usage:
  kiln run <file.kiln> [--frames N]      compile and run main() (and N frames)
  kiln check <file.kiln> [--fix]         type-check only; --fix makes the changes the errors suggest
  kiln fmt <file.kiln>... [--check]      lay out the files the standard way; --check only lists those it would change
  kiln build <file.kiln> [-o out.wasm]   write the WebAssembly binary and its source map (out.wasm.map)
  kiln wat <file.kiln>                   print the generated WebAssembly text
  kiln render <file.kiln> [-t secs] [-o out.png] [--scale N]
                                         run headless and save the screen as PNG
  kiln gif <file.kiln> [-t secs] [--from secs] [-o out.gif] [--scale N] [--fps N]
                                         run headless and record the screen as an animated GIF
  kiln audio <file.kiln> [-t secs] [-o out.wav]
                                         run headless and record the sound as WAV
  kiln html <file.kiln> [-o out.html]    write a standalone web page that plays the program
  kiln profile <file.kiln> [--frames N] [--top N]
                                         count how often each line runs and show the hottest
`;

const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const share = (x) => `${(100 * x).toFixed(1)}%`;

function arg(args, flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function load(file, options = {}) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    console.error(`kiln: can't read '${file}'`);
    process.exit(2);
  }
  const result = compile(source, { filename: basename(file), ...options });
  result.source = source;
  if (!result.ok) {
    for (const e of result.errors) console.error(formatError(e, source, file) + '\n');
    console.error(`kiln: ${result.errors.length} error${result.errors.length === 1 ? '' : 's'}`);
    process.exit(1);
  }
  return result;
}

/** Whether compiling got further: past the parser, to a later syntax error, or to no more errors than before. */
function better(r, r2) {
  if (r2.ok) return true;
  const parsed = (x) => x.errors.some((e) => e.origin); // the checker's errors say where they came from
  if (parsed(r) !== parsed(r2)) return parsed(r2);
  return parsed(r) ? r2.errors.length <= r.errors.length : r2.errors[0].span.start > r.errors[0].span.start;
}

/**
 * Make the fixes the errors suggest, one at a time and checking again after each,
 * since one fix can settle or reveal others. A fix that doesn't get the program
 * further is skipped. Writes the file back if anything changed.
 */
function fixFile(file) {
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    return; // load() says so
  }
  const skipped = new Set();
  const made = [];
  let r = compile(source);
  for (let i = 0; i < 100 && !r.ok; i++) {
    const e = r.errors.find((x) => x.fix && !skipped.has(`${x.span.start}:${x.fix.title}`));
    if (!e) break;
    const next = applyFix(source, e.fix);
    const r2 = compile(next);
    if (!better(r, r2)) {
      skipped.add(`${e.span.start}:${e.fix.title}`);
      continue;
    }
    made.push(`${file}:${e.span.line}:${e.span.col}: ${e.fix.title} (${e.message})`);
    source = next;
    r = r2;
  }
  if (!made.length) return;
  writeFileSync(file, source);
  for (const m of made) console.log(`fixed ${m}`);
}

/**
 * Format each file in place, or with --check only list the ones that aren't
 * formatted yet. '-' formats standard input to standard output. A file that
 * doesn't parse is left alone, and its error shown.
 */
function fmtFiles(args) {
  const check = args.includes('--check');
  let status = 0;
  for (const file of args.filter((a) => !a.startsWith('--'))) {
    let source;
    try {
      source = readFileSync(file === '-' ? 0 : file, 'utf8');
    } catch {
      console.error(`kiln: can't read '${file}'`);
      status = 2;
      continue;
    }
    const r = format(source);
    if (!r.ok) {
      for (const e of r.errors) console.error(formatError(e, source, file) + '\n');
      status = Math.max(status, 1);
    } else if (file === '-') process.stdout.write(r.text);
    else if (r.changed && check) {
      console.log(file);
      status = Math.max(status, 1);
    } else if (r.changed) {
      writeFileSync(file, r.text);
      console.log(`formatted ${file}`);
    }
  }
  process.exit(status);
}

async function main(argv) {
  const [cmd, file, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || !file) {
    process.stdout.write(USAGE);
    process.exit(cmd ? 0 : 2);
  }
  if (cmd === 'fmt') fmtFiles([file, ...rest]);
  if (cmd === 'check' && rest.includes('--fix')) fixFile(file);
  const result = load(file, { profile: cmd === 'profile' });
  const stem = basename(file).replace(/\.kiln$/, '');
  try {
    switch (cmd) {
      case 'check':
        console.log(`ok: ${result.stats.bytes} bytes of wasm, ${result.stats.functions} functions (${result.time.toFixed(1)} ms)`);
        break;
      case 'build': {
        const out = arg(rest, '-o', `${stem}.wasm`);
        // The map sits next to the binary, which refers to it by name.
        writeFileSync(`${out}.map`, JSON.stringify(result.sourceMap));
        writeFileSync(out, withSourceMapURL(result.binary, `${basename(out)}.map`));
        console.log(`wrote ${out} (${result.binary.length} bytes) and ${out}.map`);
        break;
      }
      case 'wat':
        console.log(result.wat);
        break;
      case 'run': {
        const inst = await instantiate(result);
        inst.main();
        const frames = Number(arg(rest, '--frames', 0));
        for (let i = 0; i < frames; i++) inst.frame(i / 60);
        break;
      }
      case 'render': {
        const secs = Number(arg(rest, '-t', 2));
        const scale = Number(arg(rest, '--scale', 2));
        const out = arg(rest, '-o', `${stem}.png`);
        const inst = await instantiate(result, { print: () => {}, random: seeded(1234) });
        inst.main();
        const frames = Math.round(secs * 60);
        for (let i = 0; i <= frames; i++) inst.frame(i / 60);
        writeFileSync(out, encodePNG(inst.pixels(), inst.width, inst.height, scale));
        console.log(`wrote ${out} (t = ${secs}s)`);
        break;
      }
      case 'html': {
        const out = arg(rest, '-o', `${stem}.html`);
        const { bundle } = await import('../scripts/build.js');
        const html = playerHTML({ name: stem, compiled: result, player: bundle('web/player.js') });
        writeFileSync(out, html);
        console.log(`wrote ${out} (${(html.length / 1024).toFixed(0)} KB, with ${result.binary.length} bytes of wasm)`);
        break;
      }
      case 'gif': {
        const secs = Number(arg(rest, '-t', 3));
        const from = Number(arg(rest, '--from', 0));
        const scale = Number(arg(rest, '--scale', 2));
        const fps = Number(arg(rest, '--fps', 30));
        const out = arg(rest, '-o', `${stem}.gif`);
        if (!(secs > 0) || !(from >= 0) || !Number.isInteger(scale) || scale < 1 || scale > 8 || !(fps >= 1 && fps <= 50)) {
          console.error('kiln gif: -t must be above 0, --from at least 0, --scale a whole number from 1 to 8, --fps from 1 to 50');
          process.exit(2);
        }
        const inst = await instantiate(result, { print: () => {}, random: seeded(1234), sound: () => {} });
        inst.main();
        const enc = new GifEncoder(inst.width, inst.height, { scale, fps });
        const px = new Uint8ClampedArray(inst.width * inst.height * 4);
        if (!inst.hasFrame) {
          enc.addFrame(inst.pixels(px), 0); // a still picture
        } else {
          // frames run at 60 a second from the start; the GIF keeps the ones from `from` on
          const first = Math.round(from * 60);
          const last = Math.round((from + secs) * 60);
          for (let i = 0; i < last; i++) {
            inst.frame(i / 60);
            if (i >= first) enc.addFrame(inst.pixels(px), (i - first) / 60);
          }
        }
        const gif = enc.finish(inst.hasFrame ? secs : undefined);
        writeFileSync(out, gif);
        const size = gif.length < 1 << 20 ? `${(gif.length / 1024).toFixed(0)} KB` : `${(gif.length / (1 << 20)).toFixed(1)} MB`;
        console.log(`wrote ${out} (${enc.length} frame${enc.length === 1 ? '' : 's'}, ${inst.width * scale}×${inst.height * scale}, ${size})`);
        break;
      }
      case 'profile': {
        const frames = Number(arg(rest, '--frames', 60));
        const top = Number(arg(rest, '--top', 20));
        const inst = await instantiate(result, { print: () => {}, random: seeded(1234), sound: () => {} });
        inst.main();
        // A program with frame() is profiled per frame; one without, by what main() did.
        const onlyMain = !inst.hasFrame || frames <= 0;
        let counts = takeProfile(inst);
        if (!onlyMain) {
          for (let i = 0; i < frames; i++) inst.frame(i / 60);
          counts = takeProfile(inst);
        }
        const p = profileLines(result.profile, counts, onlyMain ? 1 : frames);
        console.log(onlyMain ? `${file}: main() ran about ${count(p.total)} wasm instructions` : `${file}: about ${count(p.total)} wasm instructions a frame, over ${frames} frames`);
        if (!p.total) break;
        console.log(`by function: ${p.fns.slice(0, 6).map((f) => `${f.fn} ${share(f.cost / p.total)}`).join(' · ')}\n`);
        const lines = { user: result.source.split('\n'), prelude: PRELUDE.split('\n') };
        console.log(`  share  ${'line'.padEnd(14)}${(onlyMain ? 'runs' : 'runs/frame').padStart(12)}  code`);
        for (const l of p.lines.slice(0, top)) {
          const where = l.origin === 'user' ? String(l.line) : `${l.fn} (prelude)`;
          const runs = l.runs >= 100 ? Math.round(l.runs).toLocaleString('en-US') : String(Number(l.runs.toFixed(2)));
          const code = (lines[l.origin]?.[l.line - 1] ?? '').trim();
          console.log(`${share(l.cost / p.total).padStart(7)}  ${where.padEnd(14)}${runs.padStart(12)}  ${code.length > 70 ? code.slice(0, 69) + '…' : code}`);
        }
        break;
      }
      case 'audio': {
        const secs = Number(arg(rest, '-t', 4));
        const out = arg(rest, '-o', `${stem}.wav`);
        const events = [];
        const rate = 44100;
        const inst = await instantiate(result, { print: () => {}, random: seeded(1234), sound: (e) => events.push(e), sampleRate: rate });
        inst.main();
        // audio(t) runs between frames, as in the playground, so it sees what frame() changed
        const stream = inst.hasAudio ? new Float32Array(Math.ceil(secs * rate)) : null;
        let done = 0;
        const frames = Math.round(secs * 60);
        for (let i = 0; i <= frames; i++) {
          inst.frame(i / 60);
          if (stream) {
            const end = Math.min(stream.length, Math.round(((i + 1) / 60) * rate));
            if (end > done) stream.set(inst.audio(done / rate, end - done, rate), done);
            done = Math.max(done, end);
          }
        }
        writeFileSync(out, encodeWav(renderSounds(events, secs, rate, 1, stream), rate));
        const what = [`${events.length} sound${events.length === 1 ? '' : 's'}`, ...(stream ? ['audio(t)'] : [])].join(' + ');
        console.log(`wrote ${out} (${secs}s, ${what})`);
        break;
      }
      default:
        console.error(`kiln: unknown command '${cmd}'\n`);
        process.stdout.write(USAGE);
        process.exit(2);
    }
  } catch (e) {
    console.error(`runtime error: ${e.message}`);
    process.exit(1);
  }
}

// Deterministic rand() for reproducible renders.
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

main(process.argv.slice(2));
