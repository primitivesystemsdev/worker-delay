import { strict as assert } from "node:assert";
import { once } from "node:events";
import {
  Worker as Thread,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createOccupancy } from "../examples/occupancy.mjs";
import { createMonitor } from "../index.mjs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv"))
  throw new Error("Use sh reproduce/run.sh capacity in the disposable lab");

const connection = { host: "127.0.0.1", port: 6379 };
const clock = () => performance.now();
const HOLD = 420;
const waitMessage = async (thread) =>
  (await once(thread, "message", { signal: AbortSignal.timeout(7000) }))[0];

if (!isMainThread) {
  const q = new Queue(workerData.name, { connection });
  assert.equal(performance.timeOrigin, workerData.origin);
  await q.waitUntilReady();
  parentPort.postMessage("ready");
  await once(parentPort, "message");
  await sleep(45);
  // Include producer and transport time. These two threads share a time origin.
  const sent = clock();
  const job = await q.add(
    "notice",
    { sent },
    workerData.priority ? { priority: 1 } : {},
  );
  parentPort.postMessage({ ack: clock(), id: job.id });
  await q.close();
  parentPort.close();
}

async function trial(mode, index) {
  const name = "capacity-" + randomUUID();
  const q = new Queue(name, { connection });
  const reserve = mode === "reserve";
  const priority = mode === "priority";
  const local = reserve ? 1 : 4;
  const blockers = ["blocked", "global"].includes(mode)
    ? 1
    : mode === "free"
      ? 3
      : 4;
  if (mode === "global") {
    await q.setGlobalConcurrency(1);
    assert.equal(await q.getGlobalConcurrency(), 1);
  }
  const channel = reserve ? name + "-urgent" : name;
  const urgent = reserve ? new Queue(channel, { connection }) : q;
  const thread = new Thread(new URL(import.meta.url), {
    workerData: { name: channel, origin: performance.timeOrigin, priority },
  });
  assert.equal(await waitMessage(thread), "ready");
  const armed = Promise.withResolvers(),
    received = Promise.withResolvers();
  const done = waitMessage(thread),
    exited = once(thread, "exit");
  let note = null,
    started = 0,
    trigger = 0,
    finished = 0,
    errors = 0;
  const stamps = [];
  const monitor = createMonitor({ probeIntervalMs: 10, blockThresholdMs: 40 });
  const observed = createOccupancy({
    concurrency: local,
    maxIntervals: 8,
    now: clock,
  });
  const service = reserve
    ? createOccupancy({ concurrency: 3, maxIntervals: 8, now: clock })
    : observed;
  const hold = async (job) => {
    const time = [clock(), null];
    const finish = service.enter();
    stamps.push(time);
    try {
      assert.equal(job.name, "hold");
      // Release the bulk handlers together. In reserve mode the fourth waits.
      if (++started === (reserve ? 3 : blockers)) {
        trigger = clock();
        armed.resolve();
        thread.postMessage("send");
      }
      await armed.promise;
      if (mode === "blocked")
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD);
      else await sleep(HOLD);
      return 1;
    } finally {
      finish();
      time[1] = clock();
    }
  };
  async function dispatch(job) {
    if (job.name === "hold") {
      assert(!reserve);
      return hold(job);
    }
    // Read the window before counting the notice itself.
    const overlap = observed.since(job.data.sent);
    assert(overlap.valid);
    const wait = overlap.windowMs;
    assert.deepEqual(overlap.faults, {
      clock: 0,
      overCapacity: 0,
      repeatedEnd: 0,
    });
    const finish = observed.enter();
    try {
      assert.equal(job.name, "notice");
      assert(!note);
      assert(wait >= 0);
      note = { ...overlap, wait, sent: job.data.sent, id: job.id };
      return 1;
    } finally {
      finish();
    }
  }
  const worker = new Worker(channel, dispatch, {
    connection,
    concurrency: local,
    autorun: false,
  });
  const bulk = reserve
    ? new Worker(name, hold, { connection, concurrency: 3, autorun: false })
    : null;
  const workers = bulk ? [worker, bulk] : [worker];
  monitor.attach(worker);
  workers.forEach((w) => {
    w.on("completed", () => {
      if (++finished === blockers + 1) received.resolve();
    });
    w.on("error", () => {
      errors++;
    });
    w.on("failed", () => {
      received.reject(Error("fixture did not finish"));
    });
  });
  const runs = workers.map((w) => w.run());
  await Promise.all(workers.map((w) => w.waitUntilReady()));
  await sleep(55);
  const jobs = await q.addBulk(
    Array.from({ length: blockers }, () => ({
      name: "hold",
      data: {},
      opts: priority ? { priority: 10 } : {},
    })),
  );
  const confirm = await done;
  await received.promise;
  assert.equal((await exited)[0], 0);
  await sleep(32);
  const report = monitor.stop();
  assert.equal(note.id, confirm.id);
  assert.equal(finished, blockers + 1);
  assert.equal(started, blockers);
  assert.equal(errors, 0);
  const records = await Promise.all([
    ...jobs.map((j) => q.getJob(j.id)),
    urgent.getJob(confirm.id),
  ]);
  for (const job of records) {
    assert.equal(await job.getState(), "completed");
    assert.equal(job.returnvalue, 1);
  }
  await Promise.all(workers.map((w) => w.close()));
  await Promise.all(runs);
  if (reserve) await urgent.close();
  await q.close();
  // Independent surrounding timestamps give an upper bound even if this
  // process pauses between entering a callback and recording the probe.
  const common =
    reserve || stamps.length < local
      ? 0
      : Math.max(
          0,
          Math.min(note.sent + note.wait, ...stamps.map((v) => v[1])) -
            Math.max(note.sent, ...stamps.map((v) => v[0])),
        );
  assert(note.fullMs <= common + 1e-6);
  assert.equal(note.unknownMs, 0);
  assert.equal(note.coveredMs, note.wait);
  const round = (ms) => Math.round(ms * 10) / 10;
  console.log(
    JSON.stringify({
      mode,
      index,
      localConcurrency: local,
      bulkJobs: blockers,
      waitMs: round(note.wait),
      fullMs: round(note.fullMs),
      addRoundTripMs: round(confirm.ack - note.sent),
      maxLateMs: report.delay.maxLateMs,
      bulkMs: round(Math.max(...stamps.map((t) => t[1])) - trigger),
      completed: records.length,
    }),
  );
}
if (isMainThread) {
  const modes = ["full", "free", "priority", "global", "blocked", "reserve"];
  const count = Number(process.argv[2] ?? 1);
  assert([1, 6].includes(count));
  // Rotate the first mode for each repeat.
  for (let i = 0; i < count; i++)
    for (let j = 0; j < modes.length; j++)
      await trial(modes[(i + j) % modes.length], i);
}
