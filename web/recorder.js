// Records what the screen shows as an animated GIF: every frame the runner
// draws, timed by the wall clock, so restarts and live edits are recorded as
// they happened. Stops by itself after MAX_SECONDS or MAX_BYTES.

import { GifEncoder } from '../src/gif.js';

export const MAX_SECONDS = 30;
export const MAX_BYTES = 24 << 20;

export class Recorder {
  constructor(runner, { scale = 2, fps = 30, onTick, onDone } = {}) {
    this.runner = runner;
    this.scale = scale;
    this.fps = fps;
    this.onTick = onTick; // (seconds, bytes) while recording
    this.onDone = onDone; // ({ gif, seconds, frames, limit }) once stopped
    this.enc = null;
    this.timer = 0;
  }

  get recording() {
    return !!this.enc;
  }

  start() {
    const { runner } = this;
    this.enc = new GifEncoder(runner.width, runner.height, { scale: this.scale, fps: this.fps });
    this.t0 = performance.now();
    // what's on the screen now is the first frame, so a still picture records too
    this.add(runner.ctx.getImageData(0, 0, runner.width, runner.height).data);
    runner.onPixels = (rgba) => this.add(rgba);
    this.timer = setInterval(() => this.onTick?.(this.elapsed(), this.enc.byteLength), 250);
    this.onTick?.(0, this.enc.byteLength);
  }

  elapsed() {
    return (performance.now() - this.t0) / 1000;
  }

  add(rgba) {
    if (!this.enc) return;
    const t = this.elapsed();
    if (t >= MAX_SECONDS) return this.stop('time');
    this.enc.addFrame(rgba, t);
    if (this.enc.byteLength >= MAX_BYTES) this.stop('size');
  }

  stop(limit = null) {
    const enc = this.enc;
    if (!enc) return;
    this.enc = null;
    this.runner.onPixels = null;
    clearInterval(this.timer);
    const seconds = Math.min(this.elapsed(), MAX_SECONDS);
    const gif = enc.finish(seconds);
    this.onDone?.({ gif, seconds, frames: enc.length, limit });
  }
}
