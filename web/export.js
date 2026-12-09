// A compiled Kiln program as one standalone web page: the module, what the
// runtime needs to explain its errors, and the player (web/player.js, bundled).
// Pure string building, so the playground's Export button and `kiln html`
// share it.

import { PAD_CSS } from './pad.js';

// Written in pieces, so this file can itself sit inside an inline <script>.
const END_SCRIPT = '<' + '/script>';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** JSON that is safe inside an inline <script>. */
const scriptJSON = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

function base64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Does the program make sound? Then the page offers to turn it on. */
const makesSound = (wat) => /\(import "env" "__sound"/.test(wat) || /\(export "audio"/.test(wat);

const ICONS = {
  restart: '<path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3"/>',
  fullscreen: '<path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/>',
};

const CSS = `*{box-sizing:border-box}
html,body{margin:0;height:100%;background:#0b0b10;color:#c8c8d0;font:14px/1.4 system-ui,sans-serif}
main{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:12px}
.wrap{position:relative;width:min(100%,calc((100vh - 24px) * 4 / 3))}
.has-out .wrap{width:min(100%,calc((70vh - 34px) * 4 / 3))}
canvas{display:block;width:100%;aspect-ratio:4/3;image-rendering:pixelated;image-rendering:crisp-edges;background:#000;outline:none;touch-action:none;cursor:crosshair}
.wrap:fullscreen{display:flex;align-items:center;justify-content:center;width:100%;background:#000}
.wrap:fullscreen canvas{width:auto;height:100%;max-width:100%}
.tools{position:absolute;top:8px;right:8px;display:flex;gap:6px;opacity:0;transition:opacity .2s}
.wrap:hover .tools,.tools:focus-within{opacity:1}
@media (hover:none){.tools{opacity:.7}}
.tools button{width:32px;height:32px;padding:0;border-radius:7px;border:1px solid #ffffff40;background:#00000080;color:#fff;cursor:pointer;display:grid;place-items:center}
.tools svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round}
.tools svg .body{fill:currentColor;stroke:none}
.hint{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);padding:5px 12px;border-radius:999px;background:#000000b3;color:#fff;font-size:13px;white-space:nowrap;pointer-events:none}
.error{position:absolute;left:8px;right:8px;bottom:8px;margin:0;padding:8px 10px;border-radius:6px;background:#1c0808eb;color:#ff8a80;font:13px/1.4 ui-monospace,monospace}
#out{width:min(100%,640px);height:30vh;overflow:auto;margin:0;padding:8px 10px;background:#15151d;border-radius:6px;font:12.5px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
[hidden]{display:none!important}
.has-pad .wrap{width:min(100%,calc((100vh - 190px) * 4 / 3))}
.pad{width:min(100%,640px);--pad-bg:#ffffff12;--pad-key:#ffffff26;--pad-ink:#fff;--pad-down:#4f7cff}
${PAD_CSS.trim()}`;

/**
 * The page for a successful compile() result. `name` titles it; `player` is
 * the bundled source of web/player.js.
 */
export function playerHTML({ name, compiled, player }) {
  if (/<\/script|<!-{2}/i.test(player)) throw new Error('the player contains a sequence that would break an inline <script>');
  const program = {
    name,
    binary: base64(compiled.binary),
    traps: compiled.traps,
    positions: compiled.positions,
    width: compiled.width,
    height: compiled.height,
    sound: makesSound(compiled.wat),
    keys: compiled.keys ?? [],
  };
  const icon = (k) => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[k]}</svg>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Kiln">
<title>${esc(name)}</title>
<style>
${CSS}
</style>
</head>
<body>
<main>
<div class="wrap" id="wrap">
<canvas id="screen" width="${compiled.width}" height="${compiled.height}" tabindex="0" aria-label="${esc(name)}"></canvas>
<div class="tools"><button id="sound" hidden></button><button id="restart" title="Start over" aria-label="Start over">${icon('restart')}</button><button id="fullscreen" title="Full screen" aria-label="Full screen">${icon('fullscreen')}</button></div>
<div class="hint" id="hint" hidden>Click or press a key for sound</div>
<p class="error" id="error" role="alert" hidden></p>
</div>
<div class="pad" id="pad" hidden></div>
<pre id="out" hidden></pre>
</main>
<script>window.KILN_PROGRAM = ${scriptJSON(program)};${END_SCRIPT}
<script>${player}${END_SCRIPT}
</body>
</html>
`;
}
