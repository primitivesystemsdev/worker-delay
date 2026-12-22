// Only for the two disposable containers in run.sh.
import assert from "node:assert/strict";
import { once, on } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import { createMonitor } from "../index.mjs";
import { createOccupancy } from "../examples/occupancy.mjs";

assert(existsSync("/.dockerenv") && process.env.DISPOSABLE_WORKER_LAB === "1");
const connection = { host: "127.0.0.1", port: 6379 };
const fail = (error) => {
  throw error;
};
const listener = (emitter, event) =>
  once(emitter, event, { signal: AbortSignal.timeout(8000) });

async function observe(mode) {
  const name = "pickup-" + mode;
  const queue = new Queue(name, { connection });
  queue.on("error", fail);
  const busy = createOccupancy({
    concurrency: 1,
    maxIntervals: 16,
    now: () => performance.now(),
  });
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const monitor = createMonitor({ probeIntervalMs: 10 });
  function makeWorker(owner) {
    const worker = new Worker(
      name,
      async (job) => {
        const end = owner === "original" ? busy.enter() : null;
        try {
          if (job.name === "hold") {
            held.resolve();
            await release.promise;
          }
          return owner;
        } finally {
          end?.();
        }
      },
      { connection, autorun: false, concurrency: 1 },
    );
    worker.on("error", fail);
    return worker;
  }

  const worker = makeWorker("original");
  monitor.attach(worker);
  await worker.waitUntilReady();
  if (mode !== "before-run") {
    const drained = listener(worker, "drained");
    worker.run().catch(fail);
    await drained;
  }
  if (mode === "busy") {
    await queue.add("hold", {});
    await held.promise;
  }
  if (["local", "global", "peer"].includes(mode)) {
    await worker.pause();
    await queue.pause();
    if (mode === "global") await worker.resume();
    else await queue.resume();
  }

  // Only ordinary jobs in this disposable queue. Both pause scopes matter.
  busy.takeActivity();
  const probe = mode === "idle" ? null : await queue.add("probe", {});
  await wait(200);
  const queuePaused = await queue.isPaused();
  const localPaused = worker.isPaused();
  const running = worker.isRunning();
  const { waiting, paused, active } = await queue.getJobCounts(
    "waiting",
    "paused",
    "active",
  );
  const activity = busy.takeActivity();
  const { probes, maxLateMs } = monitor.stop().delay;
  assert.equal(queuePaused, mode === "global");
  assert.equal(localPaused, mode === "local" || mode === "peer");
  assert.equal(running, !localPaused && mode !== "before-run");
  assert.equal(activity.entered, 0);
  assert.equal(activity.carried, Number(mode === "busy"));
  assert.equal(active, activity.carried);
  // In a fresh BullMQ 6.7.16 queue, a global pause still leaves the
  // ordinary job in waiting. The paused count is not the queue flag.
  assert.equal(paused, 0);
  assert.equal(waiting, Number(!!probe));
  if (probe) assert.equal(await probe.getState(), "waiting");
  assert(probes > 0);

  // Release only the gate chosen for this trial. Check who actually ran.
  let peer;
  if (mode === "peer") peer = makeWorker("peer");
  if (probe) {
    const completions = on(peer ?? worker, "completed", {
      signal: AbortSignal.timeout(8000),
    });
    if (peer) peer.run().catch(fail);
    else if (mode === "global") await queue.resume();
    else if (mode === "local") await worker.resume();
    else if (mode === "before-run") worker.run().catch(fail);
    else release.resolve();
    for await (const [job] of completions) {
      if (job.id !== probe.id) continue;
      assert.equal(job.returnvalue, peer ? "peer" : "original");
      break;
    }
    if (peer) assert(worker.isPaused());
  }
  const after = busy.takeActivity();
  assert.equal(after.entered, Number(!!probe && !peer));
  assert.equal(after.openAtEnd, 0);
  const completed = await queue.getCompletedCount();
  assert.equal(completed, Number(!!probe) + Number(mode === "busy"));
  await peer?.close();
  await worker.close();
  await queue.close();
  return {
    mode,
    queuePaused,
    localPaused,
    running,
    waiting,
    paused,
    entered: activity.entered,
    carried: activity.carried,
    maxLateMs,
    probeHandler: peer ? "peer" : probe ? "original" : "none",
  };
}

const rows = [];
for (const mode of ["idle", "busy", "before-run", "global", "local", "peer"])
  rows.push(await observe(mode));
console.table(rows);
