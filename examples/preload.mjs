// Run with node --import ./preload.mjs ./worker.js in one worker process.
// Skip inherited worker threads and IPC children such as BullMQ sandboxes.
import { writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { createMonitor } from "@primitivesystemsdev/worker-delay";

if (isMainThread && !process.channel) {
  let monitor = createMonitor();
  setInterval(() => {
    // Include a probe still overdue when this timer runs. Start a fresh
    // window so one slow startup cannot dominate every subsequent report.
    const { observedMs, delay } = monitor.stop();
    monitor = createMonitor();
    const row = {
      event: "worker-delay.main-window",
      observedMs,
      probes: delay.probes,
      maxLateMs: delay.maxLateMs,
      late100ms: delay.atOrAbove.block,
    };
    try {
      // A slow synchronous sink can block this loop. Only use a draining
      // stderr. Drop a row on backpressure or write failure, never retry.
      const sink = process.stderr;
      if (sink.writable && !sink.writableNeedDrain) {
        writeSync(sink.fd, JSON.stringify(row) + "\n");
      }
    } catch { /* best effort */ }
  }, 5_000).unref();
}
