// A deliberately short lease in an isolated Redis. Never load application data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep, setImmediate as yieldTurn } from "node:timers/promises";
import { Worker as Thread, isMainThread, parentPort, workerData } from "node:worker_threads";
import { Queue, Worker } from "bullmq";
import { createMonitor } from "../index.mjs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv")) {
  throw new Error("Use reproduce/run.sh with the disposable database");
}

const connection = { host: "127.0.0.1", port: 6379 };
const opts = {
  connection,
  lockDuration: 900,
  lockRenewTime: 450,
  stalledInterval: 250,
  runRetryDelay: 100,
};
const here = fileURLToPath(import.meta.url);
const budget = 1500;

// Repeat an identical integer calculation in three placements. Count the same
// iterations for each by calibrating once. No promise of equal elapsed time.
function simulate(batches, state = 353) {
  for (let b = 0; b < batches; b++) {
    for (let i = 0; i < 100000; i++) state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  }
  return state;
}
function calibrate() {
  let n = 128;
  for (;;) {
    const t = performance.now();
    simulate(n);
    const elapsed = performance.now() - t;
    if (elapsed > 150) return Math.ceil((n * budget) / elapsed);
    n *= 2;
  }
}

async function run(mode, batches) {
  const name = "local-" + randomUUID();
  const queue = new Queue(name, { connection });
  const monitor = createMonitor({
    lockDurationMs: opts.lockDuration,
    lockRenewTimeMs: opts.lockRenewTime,
    stalledIntervalMs: opts.stalledInterval,
    probeIntervalMs: 10,
    blockThresholdMs: 80,
    windowMs: 250,
    shutdownGraceMs: 1000,
    minJobs: 1,
    minObservationMs: 1000,
  });
  let child;
  let passes = 0,
    renewals = 0,
    errors = 0;
  const hashes = [];
  const worker = new Worker(
    name,
    async () => {
      passes++;
      if (mode === "other-process" || mode === "idle") {
        await sleep(budget);
      } else if (mode === "yield") {
        // Return to the event loop between chunks so timers and Redis replies
        // can run. An already-resolved Promise only schedules a microtask.
        let state = 353;
        for (let start = 0; start < batches; start += 64) {
          state = simulate(Math.min(64, batches - start), state);
          if (start + 64 < batches) await yieldTurn();
        }
        hashes.push(state);
      } else if (mode === "thread") {
        const thread = new Thread(here, { workerData: batches });
        try {
          hashes.push((await once(thread, "message"))[0]);
        } finally {
          await thread.terminate();
        }
      } else {
        hashes.push(simulate(batches));
        // Let a late renewal attempt complete after the CPU loop.
        await sleep(120);
      }
      return hashes.at(-1) ?? 0;
    },
    { ...opts, autorun: false },
  );
  worker.on("error", () => {
    errors++;
  });
  worker.on("locksRenewed", () => {
    renewals++;
  });
  monitor.attach(worker);
  let terminal;
  worker.on("completed", () => {
    terminal = "completed";
  });
  worker.on("failed", () => {
    terminal = "failed";
  });
  try {
    await queue.waitUntilReady();
    const task = await queue.add("sample", { sentinel: "never-include-this" });
    if (mode === "other-process") {
      child = fork(here, ["take", name], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      await once(child, "message", { signal: AbortSignal.timeout(6000) });
      // Only kill this test's child, after it has acknowledged its own claim.
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    const running = worker.run();
    const start = performance.now();
    while (!terminal && performance.now() - start < 12_000) await sleep(30);
    await worker.close();
    await running;
    const report = monitor.stop();
    const state = await task.getState();
    assert.doesNotMatch(JSON.stringify(report), /never-include-this|local-[a-f0-9]{8}-/);
    assert.equal(report.signals.renewalBatches, renewals);
    const result = {
      mode,
      state,
      localStarts: passes,
      errors,
      renewalBatches: renewals,
      overlap: report.signals.overlap,
      stalled: report.signals.stalled,
      failedRenewals: report.signals.lockRenewalFailed,
      maxLateMs: report.delay.maxLateMs,
      hashes,
      findings: report.findings.map((f) => f.code),
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    monitor.stop();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await worker.close(true);
    await queue.close();
  }
}

if (!isMainThread) {
  parentPort.postMessage(simulate(workerData));
} else if (process.argv[2] === "take") {
  new Worker(
    process.argv[3],
    async () => {
      process.send("claimed");
      await sleep(10_000);
    },
    opts,
  );
} else {
  const batches = calibrate();
  console.log(JSON.stringify({ node: process.version, batches, lockDurationMs: opts.lockDuration }));
  const control = await run("idle", batches);
  const blocked = await run("inline", batches);
  const sliced = await run("yield", batches);
  const thread = await run("thread", batches);
  const other = await run("other-process", batches);
  assert.equal(control.state, "completed");
  assert.equal(blocked.state, "failed");
  assert.ok(blocked.localStarts > 1 && blocked.stalled > 0);
  assert.ok(blocked.maxLateMs > opts.lockDuration);
  assert.ok(blocked.overlap.observed > 0);
  assert.equal(sliced.state, "completed");
  assert.equal(sliced.localStarts, 1);
  assert.ok(sliced.renewalBatches > 0);
  assert.deepEqual(sliced.hashes, thread.hashes);
  assert.equal(thread.state, "completed");
  assert.equal(thread.localStarts, 1);
  assert.ok(thread.renewalBatches > 0);
  assert.deepEqual([...new Set(blocked.hashes)], thread.hashes);
  assert.equal(thread.overlap.observed, 0);
  assert.equal(other.state, "completed");
  assert.equal(other.overlap.observed, 0);
  assert.ok(other.stalled > 0 && other.localStarts === 1);
}
