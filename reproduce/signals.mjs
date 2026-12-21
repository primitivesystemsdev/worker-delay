import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import { createMonitor } from "../index.mjs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv")) {
  throw new Error("Use sh reproduce/run.sh signals in the disposable lab");
}

// Hold this event loop for a bounded interval without spinning a CPU.
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const connection = { host: "127.0.0.1", port: 6379 };

async function run(mode) {
  const replacement = mode === "unrelated-delay";
  const name = "signals-" + randomUUID();
  const queue = new Queue(name, { connection });
  const options = {
    connection, autorun: false, lockDuration: 600, lockRenewTime: 300,
    stalledInterval: replacement ? 180 : 2500, runRetryDelay: 80,
  };
  const monitor = createMonitor({
    lockDurationMs: options.lockDuration, lockRenewTimeMs: options.lockRenewTime,
    stalledIntervalMs: options.stalledInterval, probeIntervalMs: 10,
  });
  let calls = 0, errors = 0, owner, task;
  const worker = new Worker(name, async () => {
    calls++;
    if (!replacement && calls === 1) block(870);
    return 42;
  }, options);
  // A lost lock can emit errors before recovery. Count them and check the saved job.
  worker.on("error", () => errors++);
  monitor.attach(worker);
  try {
    if (replacement) {
      task = await queue.add("sample", {});
      owner = new Worker(name, undefined, options);
      owner.on("error", () => errors++);
      const claim = await owner.getNextJob("fixture", { block: false });
      assert.equal(claim?.id, task.id);
      await owner.close(true);
      await sleep(930); // Longer than the departing owner's entire lease.
      block(360); // The replacement has never held this lock.
    }
    const empty = !replacement && once(worker, "drained", { signal: AbortSignal.timeout(5_000) });
    const finished = new Promise((resolve) => {
      worker.once("completed", resolve);
      worker.once("failed", resolve);
    });
    const running = worker.run();
    if (empty) {
      await Promise.race([empty, running]); // Start the checker before the first claim.
      task = await queue.add("sample", {});
    }
    await Promise.race([finished, running, sleep(20_000, null, { ref: false })]);
    await worker.close();
    await running;
    const report = monitor.stop();
    const saved = await queue.getJob(task.id);
    const state = await saved.getState();
    const stall = report.signals.events.find((e) => e.kind === "stalled");
    console.log(JSON.stringify({
      mode, state, starts: saved.attemptsStarted, localCalls: calls, errors,
      failedRenewals: report.signals.lockRenewalFailed, maxLateMs: report.delay.maxLateMs,
      lookbackMs: report.signals.lookbackMs, stall,
    }));
    assert.equal(state, "completed");
    assert.equal(saved.returnvalue, 42);
    assert.equal(saved.attemptsStarted, 2);
    assert.equal(calls, replacement ? 1 : 2);
    assert.equal(report.jobs.started, calls);
    assert.ok(stall && "lastRiskAgeMs" in stall);
  } finally {
    monitor.stop();
    await owner?.close(true);
    await worker.close(true);
    await queue.close();
  }
}

await run("slow-scan");
await run("unrelated-delay");
