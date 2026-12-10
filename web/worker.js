// Web Worker entry point: keeps running programs off the main thread, so an
// infinite loop can be killed instead of freezing the page.
import { createHost } from './host.js';
import { debugFrame } from '../src/debug.js';

const host = createHost((msg, transfer) => self.postMessage(msg, transfer), { debugFrame });
self.onmessage = (e) => host.handle(e.data);
