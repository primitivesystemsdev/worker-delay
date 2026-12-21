import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Queue, Worker } from "bullmq";
import { createMonitor } from "../index.mjs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv")) {
  throw new Error("Run sh reproduce/run.sh deploy in the disposable lab");
}

// Both processes can see these two stores. Neither survives container removal.
const connection = { host: "127.0.0.1", port: 6379 };
const options = {
  connection, autorun: false, lockDuration: 1_800, lockRenewTime: 900,
  stalledInterval: 300, runRetryDelay: 100,
};
const workload = { statement: "acme-april-v1", units: 27 };
function busyWorker(queue, handler) {
  const worker = new Worker(queue, handler, options);
  worker.on("error", (error) => {
    console.error(error.name);
    process.exitCode = 1;
  });
  return worker;
}

// The unique receipt is also the result. Store both in one atomic operation.
// A stand-alone "processed" flag followed by a separate write has a crash gap.
function commit(db, data, keyed) {
  const op = keyed ? data.statement : randomUUID();
  db.prepare("INSERT INTO totals VALUES (?, ?, ?) ON CONFLICT (op) DO NOTHING")
    .run(op, data.units, data.units * 7);
  const saved = db.prepare("SELECT units, total FROM totals WHERE op=?").get(op);
  if (saved.units !== data.units) throw new Error("changed input for a saved operation");
  return saved.total;
}

async function departing(name, mode) {
  assert.match(name, /^drain-[0-9a-f-]{36}$/);
  const db = new DatabaseSync("/tmp/" + name);
  const canFinish = Promise.withResolvers();
  const worker = busyWorker(name, async ({ data }) => {
    // Simulate a stopped process at an exact application boundary.
    if (mode !== "before") commit(db, data, mode !== "unkeyed");
    process.send("ready");
    await canFinish.promise;
    return data.units * 7;
  });
  process.once("SIGTERM", async () => {
    const closing = worker.close();
    process.send("closing");
    if (mode === "graceful") canFinish.resolve();
    await closing;
    db.close();
    process.disconnect();
  });
  await worker.run();
}

async function verify(mode, graceMs) {
  const name = "drain-" + randomUUID();
  const db = new DatabaseSync("/tmp/" + name);
  const count = () => db.prepare("SELECT count(*) AS n FROM totals").get().n;
  db.exec("CREATE TABLE totals(op TEXT PRIMARY KEY, units INTEGER, total INTEGER) STRICT");
  const queue = new Queue(name, { connection });
  const child = fork(fileURLToPath(import.meta.url), ["depart", name, mode], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  const waitForMessage = () => once(child, "message", { signal: AbortSignal.timeout(8_000) });
  let replacement;
  let monitor;
  try {
    const ready = waitForMessage();
    const job = await queue.add("statement", workload);
    assert.equal((await ready)[0], "ready");
    const before = count();
    assert.equal(before, mode === "before" ? 0 : 1);
    assert.equal(await job.getState(), "active");

    const closing = waitForMessage();
    const start = performance.now();
    child.kill("SIGTERM");
    assert.equal((await closing)[0], "closing");
    await Promise.race([exited, sleep(Math.max(0, graceMs - (performance.now() - start)), null, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    const [exit, signal] = await exited;
    const drainMs = Math.round(performance.now() - start);
    const stopped = performance.now();
    assert.deepEqual([exit, signal], mode === "graceful" ? [0, null] : [null, "SIGKILL"]);

    let stalled = 0;
    if (signal) {
      // The replacement only starts after the first process is dead.
      replacement = busyWorker(name, async ({ data }) => commit(db, data, mode !== "unkeyed"));
      monitor = createMonitor({
        lockDurationMs: options.lockDuration, lockRenewTimeMs: options.lockRenewTime,
        stalledIntervalMs: options.stalledInterval, shutdownGraceMs: graceMs,
      });
      monitor.attach(replacement);
      const completed = once(replacement, "completed", { signal: AbortSignal.timeout(12_000) });
      const running = replacement.run();
      await completed;
      await replacement.close();
      await running;
      stalled = monitor.stop().signals.stalled;
      assert.ok(stalled > 0);
    }

    const saved = await queue.getJob(job.id);
    const state = await saved.getState();
    const rows = count();
    assert.equal(state, "completed");
    assert.equal(saved.attemptsStarted, signal ? 2 : 1);
    assert.equal(saved.returnvalue, workload.units * 7);
    assert.equal(rows, mode === "unkeyed" ? 2 : 1);
    if (mode !== "unkeyed") {
      assert.throws(() => commit(db, { ...workload, units: 28 }, true), /changed input/);
      assert.equal(count(), 1);
    }
    console.log(JSON.stringify({
      mode, graceMs, drainMs, exit: signal ?? exit, writesBeforeSignal: before,
      starts: saved.attemptsStarted, stallsOnReplacement: stalled, state,
      writtenRows: rows, recoveryMs: signal ? Math.round(performance.now() - stopped) : null,
    }));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    monitor?.stop();
    await replacement?.close(true);
    await queue.close();
    db.close();
  }
}

if (process.argv[2] === "depart") {
  await departing(process.argv[3], process.argv[4]);
} else if (process.argv[2] === "30s") {
  await verify("keyed", 30_000);
} else {
  for (const mode of ["graceful", "before", "unkeyed", "keyed"]) await verify(mode, 1_200);
}
