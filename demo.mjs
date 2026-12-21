// Synthetic comparison: no Redis, no BullMQ, no network.
// A FakeWorker emits the same events, with the same argument order, as a
// BullMQ Worker. Three processors run the same four jobs:
//
//   control  - jobs wait on simulated I/O; one stall signal is injected as if
//              another process had lost a lock (cf. Bull #412, where stalls
//              continued after the computation moved elsewhere)
//   blocked  - jobs burn CPU on the main thread for 1.1 s each
//   thread   - the same CPU burn runs in a node:worker_threads thread
//
// Thresholds are scaled down so the demo takes about 15 seconds.
// Usage: node demo.mjs [--json]

import { EventEmitter } from "node:events";
import { Worker as Thread } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import { createMonitor } from "./index.mjs";

const CPU_MS = 1100;
const JOBS = 4;
const options = {
  lockDurationMs: 1000,
  lockRenewTimeMs: 500,
  stalledIntervalMs: 1000,
  shutdownGraceMs: 3000,
  blockThresholdMs: 50,
  probeIntervalMs: 10,
  windowMs: 500,
  minObservationMs: 3000,
  minJobs: JOBS,
};

const spin = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

class FakeWorker extends EventEmitter {
  async run(processor, { stallAfterJob } = {}) {
    for (let i = 1; i <= JOBS; i++) {
      const job = {}; // stands in for a BullMQ Job; the monitor never reads it
      this.emit("active", job, "waiting");
      await processor();
      await sleep(5); // stands in for the Redis round trip before "completed"
      this.emit("completed", job, undefined, "active");
      if (i === stallAfterJob) this.emit("stalled", "synthetic-id", "active");
    }
    await sleep(200);
  }
}

const thread = new Thread(
  `const { parentPort } = require("node:worker_threads");
   parentPort.on("message", (ms) => {
     const end = performance.now() + ms;
     while (performance.now() < end);
     parentPort.postMessage("done");
   });`,
  { eval: true },
);
const inThread = (ms) =>
  new Promise((resolve) => {
    thread.once("message", resolve);
    thread.postMessage(ms);
  });

const scenarios = {
  control: { processor: () => sleep(800), stallAfterJob: 3 },
  blocked: { processor: async () => spin(CPU_MS), stallAfterJob: 2 },
  thread: { processor: () => inThread(CPU_MS) },
};

const results = {};
for (const [name, { processor, stallAfterJob }] of Object.entries(scenarios)) {
  const worker = new FakeWorker();
  const monitor = createMonitor(options);
  monitor.attach(worker);
  await worker.run(processor, { stallAfterJob });
  results[name] = monitor.stop();
}
await thread.terminate();

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const t = results.control.thresholdsMs;
  console.log(
    `Thresholds: lock at risk >= ${t.lockAtRisk} ms, full duration >= ${t.lockExpired} ms, shutdown grace ${t.shutdownGrace} ms\n`,
  );
  console.log(
    [
      "scenario",
      "observed s",
      "max delay ms",
      ">= at risk",
      ">= expired",
      "event window ELU",
      "stall signals",
    ]
      .map((h) => h.padEnd(16))
      .join(""),
  );
  for (const [name, s] of Object.entries(results)) {
    console.log(
      [
        name,
        (s.observedMs / 1000).toFixed(1),
        s.delay.maxLateMs,
        s.delay.atOrAbove.lockAtRisk,
        s.delay.atOrAbove.lockExpired,
        s.utilization.windowsWithJobEvents ?? "n/a",
        s.signals.stalled,
      ]
        .map((v) => String(v).padEnd(16))
        .join(""),
    );
  }
  for (const [name, s] of Object.entries(results)) {
    console.log(`\n${name}:`);
    for (const f of s.findings) console.log(`  [${f.level}] ${f.code}: ${f.message}`);
  }
}
