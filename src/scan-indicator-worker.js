import { workerData } from 'node:worker_threads';
import { ADDING, DRAWING, FRAME_MS, LOOKING, RUNNING, SLOT, STOPPED, back, frameWriter, scanFrame } from './scan-indicator.js';

// Draws the scan indicator straight to the terminal's file descriptor, so it
// keeps time while the CLI's thread is busy reading logs. See scan-indicator.js
// for the shared slots.
const { shared, fd, colors, plain, labels } = workerData;
const slots = new Int32Array(shared);
const write = frameWriter(fd);
for (let tick = 0; ; tick++) {
  // Sleeps one frame, or less if the CLI stops the indicator meanwhile.
  Atomics.wait(slots, SLOT.state, RUNNING, FRAME_MS);
  if (Atomics.compareExchange(slots, SLOT.state, RUNNING, DRAWING) !== RUNNING) break;
  let next = RUNNING;
  try {
    const step = Atomics.load(slots, SLOT.step);
    const lines = scanFrame({ tick, step: step === ADDING ? null : step === LOOKING ? undefined : labels[step],
      count: Atomics.load(slots, SLOT.files), columns: Atomics.load(slots, SLOT.columns), rows: Atomics.load(slots, SLOT.rows), colors, plain });
    const height = Atomics.load(slots, SLOT.height);
    // Each line clears what a longer one left behind; the end clears a taller frame.
    const frame = (height ? back(height) : '\x1b[?25l') + lines.join('\x1b[K\n') + '\x1b[K\x1b[J';
    if (write(frame)) Atomics.store(slots, SLOT.height, lines.length);
  } catch { next = STOPPED; } // The terminal is gone: draw nothing more.
  // The CLI may have given up waiting and stopped the indicator already.
  if (Atomics.compareExchange(slots, SLOT.state, DRAWING, next) !== DRAWING || next === STOPPED) break;
  Atomics.notify(slots, SLOT.state);
}
Atomics.notify(slots, SLOT.state);
