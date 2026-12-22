// QueueEvents describes queue transitions. Compare them with two different
// causes of redelivery in separate Node processes, using disposable Redis.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue, QueueEvents, Worker } from "bullmq";
import { createMonitor } from "../index.mjs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv")) {
  throw new Error("Use sh reproduce/run.sh observer in the disposable lab");
}

const connection = { host: "127.0.0.1", port: 6379 };
const options = {
  connection, autorun: false, lockDuration: 600, lockRenewTime: 300,
  stalledInterval: 160, runRetryDelay: 80,
};

async function original(queue, mode) {
  const worker = new Worker(queue, async (job) => {
    if (mode === "exit") process.exit(19); // Leave the lock to expire.
    if (mode === "block") {
      // Lose the lock without consuming a CPU or stopping the process.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600);
    } else {
      await sleep(1000); // Longer than the lease, but free to renew.
    }
    // Read from Redis inside the callback. Unlike IPC timing, this can show
    // that the replacement's result was already saved before we returned.
    process.send({ event: "returning", state: await job.getState() });
    return 42;
  }, { ...options, name: "original" });
  const monitor = createMonitor({
    lockDurationMs: options.lockDuration, lockRenewTimeMs: options.lockRenewTime,
    stalledIntervalMs: options.stalledInterval,
  });
  let errors = 0;
  worker.on("error", () => errors++);
  monitor.attach(worker);
  await worker.waitUntilReady();
  const finished = once(process, "message");
  const running = worker.run();
  process.send({ event: "ready" });
  await finished;
  await worker.close(true);
  await running;
  const { delay, signals } = monitor.stop();
  process.send({
    event: "summary", errors, renewals: signals.renewalBatches,
    maxLateMs: Math.max(delay.maxLateMs, delay.pendingLateMs),
  });
  process.disconnect();
}

async function observe(mode) {
  const name = "observer-" + randomUUID();
  const queue = new Queue(name, { connection });
  const events = new QueueEvents(name, { connection, lastEventId: "0-0" });
  const replacement = new Worker(name, async () => 42, { ...options, name: "replacement" });
  const stream = [];
  let stalls = 0, local = null;
  replacement.on("stalled", () => stalls++);
  for (const event of ["active", "stalled", "completed", "failed"]) {
    events.on(event, (fields) => {
      stream.push({ event, fields: Object.keys(fields).sort() });
    });
  }

  let child, exit, running;
  try {
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), replacement.waitUntilReady()]);
    const deadline = { signal: AbortSignal.timeout(15_000) };
    child = fork(new URL(import.meta.url), [name, mode]);
    exit = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    const returning = Promise.withResolvers();
    child.on("message", (msg) => {
      if (msg.event === "returning") returning.resolve(msg.state);
      if (msg.event === "summary") local = msg;
    });
    const [ready] = await once(child, "message", deadline);
    assert.equal(ready.event, "ready");
    // Read the current owner before starting another consumer. Reading the
    // same job after recovery will only identify the replacement.
    const [first, , job] = await Promise.all([
      once(events, "active", deadline).then(async ([{ jobId }]) => {
        const current = await queue.getJob(jobId);
        assert.equal(current.processedBy, "original");
        running = replacement.run();
        return current;
      }),
      once(events, "completed", deadline),
      queue.add("sample", {}),
    ]);
    let beforeReturn = null;
    if (mode !== "exit") {
      beforeReturn = await Promise.race([
        returning.promise,
        exit.then(() => { throw new Error("Original exited before sending its state"); }),
        sleep(6000, "timeout", { ref: false }),
      ]);
      assert.equal(beforeReturn, mode === "wait" ? "active" : "completed",
        "Expected the original to observe active work or the replacement's completed job");
      child.send("close");
    }
    const [code, signal] = await exit;
    assert.equal(signal, null);
    assert.equal(code, mode === "exit" ? 19 : 0);

    const last = await queue.getJob(job.id);
    const recovered = mode !== "wait";
    assert.equal(last.returnvalue, 42);
    assert.equal(last.attemptsStarted, recovered ? 2 : 1);
    assert.equal(last.processedBy, recovered ? "replacement" : "original");
    assert.equal(stalls, recovered ? 1 : 0);
    assert.equal(Boolean(local), mode !== "exit");
    // Check only the selected transitions and field names, not timestamps or values.
    const active = { event: "active", fields: ["jobId", "prev"] };
    const stalled = { event: "stalled", fields: ["jobId"] };
    const completed = { event: "completed", fields: ["jobId", "prev", "returnvalue"] };
    assert.deepEqual(stream, recovered
      ? [active, stalled, active, completed]
      : [active, completed]);
    console.log(JSON.stringify({
      mode, stream, firstOwner: first.processedBy, lastOwner: last.processedBy,
      starts: last.attemptsStarted, replacementStalls: stalls, original: local,
      originalSawBeforeReturn: beforeReturn,
    }));
    return stream;
  } finally {
    if (child && child.exitCode == null && child.signalCode == null) child.kill();
    await exit;
    await Promise.all([replacement.close(true), events.close(), queue.close()]);
    await running;
  }
}

if (process.send) {
  await original(...process.argv.slice(2));
} else {
  await observe("wait");
  const blocked = await observe("block");
  const stopped = await observe("exit");
  assert.deepEqual(blocked, stopped);
}
