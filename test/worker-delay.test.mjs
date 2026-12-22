import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createMonitor, SCHEMA } from "../index.mjs";

const spin = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};
const codes = (snap) => snap.findings.map((f) => f.code);
const EVENTS = ["active", "completed", "failed", "stalled", "lockRenewalFailed", "locksRenewed"];

// Short lock settings: lock-risk threshold is 400 - 200 = 200 ms.
const fast = {
  lockDurationMs: 400,
  lockRenewTimeMs: 200,
  stalledIntervalMs: 400,
  shutdownGraceMs: 10_000,
  blockThresholdMs: 50,
  probeIntervalMs: 10,
  windowMs: 100,
};

test("config: defaults are echoed and flagged, units are explicit", () => {
  const snap = createMonitor().stop();
  assert.equal(snap.schema, SCHEMA);
  assert.equal(snap.units.time, "ms");
  assert.equal(snap.config.lockDurationMs, 30_000);
  assert.equal(snap.config.lockRenewTimeMs, 15_000);
  assert.ok(snap.config.defaulted.includes("lockDurationMs"));
  assert.ok(snap.config.defaulted.includes("lockRenewTimeMs"));
  assert.deepEqual(snap.thresholdsMs, {
    block: 100,
    lockAtRisk: 15_000,
    lockExpired: 30_000,
    shutdownGrace: 30_000,
  });
});

test("config: configured values are not flagged as defaulted", () => {
  const snap = createMonitor({ lockDurationMs: 1000, shutdownGraceMs: 5000 }).stop();
  assert.ok(!snap.config.defaulted.includes("lockDurationMs"));
  assert.ok(!snap.config.defaulted.includes("shutdownGraceMs"));
  assert.equal(snap.thresholdsMs.lockAtRisk, 500);
});

test("config: invalid or unknown options are rejected", () => {
  assert.throws(() => createMonitor({ lockDuration: 1000 }), TypeError);
  assert.throws(() => createMonitor({ lockDurationMs: "1000" }), TypeError);
  assert.throws(() => createMonitor({ lockDurationMs: -1 }), RangeError);
  assert.throws(() => createMonitor({ lockDurationMs: Infinity }), RangeError);
  assert.throws(() => createMonitor({ maxWindows: 1.5 }), RangeError);
  assert.throws(() => createMonitor({ lockDurationMs: 1000, lockRenewTimeMs: 1000 }), RangeError);
  assert.throws(() => createMonitor({ probeIntervalMs: 50, windowMs: 10 }), RangeError);
  assert.throws(() => createMonitor(null), TypeError);
  assert.throws(() => createMonitor({ probeIntervalMs: 0.2 }), RangeError);
  assert.throws(() => createMonitor({ maxSignals: 10001 }), RangeError);
});

test("healthy control: idle timers produce no blocks or lock findings", async () => {
  const m = createMonitor({ ...fast, blockThresholdMs: 150, minObservationMs: 200 });
  await sleep(300);
  const snap = m.stop();
  assert.ok(snap.delay.probes > 5);
  assert.equal(snap.blocks.length, 0);
  assert.equal(snap.delay.atOrAbove.lockAtRisk, 0);
  assert.ok(codes(snap).includes("no-long-delays"));
  assert.ok(codes(snap).includes("not-attached"));
  assert.ok(!codes(snap).some((c) => c.startsWith("delay-")));
});

test("short samples are labelled and never reported as clean", async () => {
  const m = createMonitor({ ...fast, blockThresholdMs: 150 });
  await sleep(50);
  const snap = m.stop();
  assert.ok(codes(snap).includes("short-sample"));
  assert.ok(!codes(snap).includes("no-long-delays"));
});

test("blocked: a delay above lockDuration − lockRenewTime but below lockDuration", async () => {
  const m = createMonitor(fast);
  await sleep(40);
  spin(300);
  await sleep(40);
  const snap = m.stop();
  assert.ok(snap.delay.maxLateMs >= 250, `maxLateMs ${snap.delay.maxLateMs}`);
  assert.ok(snap.delay.atOrAbove.lockAtRisk >= 1);
  assert.equal(snap.delay.atOrAbove.lockExpired, 0);
  assert.ok(codes(snap).includes("delay-may-expire-locks"));
  assert.ok(!codes(snap).includes("delay-exceeded-lock-duration"));
  assert.ok(snap.blocks.some((b) => b.lateMs >= 250 && b.jobEvent === null));
});

test("blocked: a delay above lockDuration", async () => {
  const m = createMonitor(fast);
  await sleep(40);
  spin(500);
  await sleep(40);
  const snap = m.stop();
  assert.ok(snap.delay.atOrAbove.lockExpired >= 1);
  assert.ok(codes(snap).includes("delay-exceeded-lock-duration"));
  const histogramTotal = snap.delay.histogram.counts.reduce((a, b) => a + b, 0);
  assert.equal(histogramTotal, snap.delay.probes);
  assert.equal(snap.delay.histogram.counts.length, snap.delay.histogram.boundsMs.length + 1);
});

test("a block without nearby worker events has jobEvent false", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  m.attach(worker);
  await sleep(30);
  spin(300);
  await sleep(30);
  const snap = m.stop();
  const finding = snap.findings.find((f) => f.code === "delay-may-expire-locks");
  assert.ok(finding);
  assert.equal(snap.blocks[0].jobEvent, false);
});

test("a processor can block between probes without a new job event", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  m.attach(worker);
  const job = {};
  worker.emit("active", job);
  await sleep(40);
  spin(300);
  await sleep(40);
  worker.emit("completed", job);
  const snap = m.stop();
  assert.equal(snap.jobs.matched, 1);
  assert.ok(snap.blocks.some((b) => b.lateMs >= 250 && b.jobEvent === false));
});

test("signal with only a partial lookback stays inconclusive", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  m.attach(worker);
  await sleep(30);
  worker.emit("stalled", "job-secret-123", "active");
  const snap = m.stop();
  assert.equal(snap.signals.stalled, 1);
  assert.ok(codes(snap).includes("signals-incomplete-history"));
  assert.ok(!codes(snap).includes("signals-without-local-delay"));
  assert.ok(!codes(snap).includes("signals-with-local-delay"));
});

test("signals after a local delay are reported as overlap, not cause", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  m.attach(worker);
  await sleep(30);
  spin(300);
  await sleep(30);
  worker.emit("stalled", "job-1", "active");
  const snap = m.stop();
  const f = snap.findings.find((x) => x.code === "signals-with-local-delay");
  assert.ok(f);
  assert.match(f.message, /does not prove/);
});

test("job durations are compared with the shutdown grace period", async () => {
  const worker = new EventEmitter();
  const m = createMonitor({ ...fast, shutdownGraceMs: 100 });
  m.attach(worker);
  const job = {};
  worker.emit("active", job, "waiting");
  await sleep(130);
  worker.emit("completed", job, "result", "active");
  const short = {};
  worker.emit("active", short, "waiting");
  worker.emit("failed", short, new Error("x"), "active");
  const snap = m.stop();
  assert.equal(snap.jobs.started, 2);
  assert.equal(snap.jobs.finished, 2);
  assert.equal(snap.jobs.unpairedStarts, 0);
  assert.equal(snap.jobs.overShutdownGrace, 1);
  assert.ok(snap.jobs.maxDurationMs >= 100);
  assert.ok(codes(snap).includes("jobs-exceeded-shutdown-grace"));
  assert.ok(codes(snap).includes("few-jobs"));
});

test("attached but idle is labelled as idle", async () => {
  const m = createMonitor(fast);
  m.attach(new EventEmitter());
  await sleep(20);
  assert.ok(codes(m.stop()).includes("no-jobs-observed"));
});

test("data minimisation: job and error objects are never read", async () => {
  const trap = () =>
    new Proxy(
      {},
      Object.fromEntries(
        [
          "get",
          "has",
          "set",
          "ownKeys",
          "getOwnPropertyDescriptor",
          "getPrototypeOf",
          "defineProperty",
          "deleteProperty",
        ].map((k) => [
          k,
          () => {
            throw new Error(`read via ${k}`);
          },
        ]),
      ),
    );
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  m.attach(worker);
  const job = trap();
  worker.emit("active", job, "waiting");
  worker.emit("completed", job, trap(), "active");
  const failed = trap();
  worker.emit("active", failed, "waiting");
  worker.emit("failed", failed, trap(), "active");
  worker.emit("failed", undefined, trap(), "active");
  worker.emit("stalled", "secret-stalled-id", "active");
  worker.emit("lockRenewalFailed", ["secret-a", "secret-b"]);
  await sleep(20);
  const snap = m.stop();
  assert.equal(snap.jobs.finished, 3);
  assert.equal(snap.jobs.unmatchedEnds, 1);
  assert.equal(snap.signals.lockRenewalFailed, 2);
  const json = JSON.stringify(snap);
  for (const secret of ["secret-stalled-id", "secret-a", "secret-b"])
    assert.ok(!json.includes(secret));
  assert.deepEqual(JSON.parse(json), snap);
});

test("data minimisation: no console output or warnings", async () => {
  const names = ["log", "info", "warn", "error", "debug", "trace"];
  const saved = names.map((n) => console[n]);
  const savedWarning = process.emitWarning;
  let calls = 0;
  for (const n of names) console[n] = () => calls++;
  process.emitWarning = () => calls++;
  try {
    const worker = new EventEmitter();
    const m = createMonitor(fast);
    m.attach(worker);
    const job = {};
    worker.emit("active", job);
    spin(250);
    await sleep(30);
    worker.emit("failed", job, new Error("boom"));
    worker.emit("stalled", "x");
    m.snapshot();
    m.stop();
  } finally {
    names.forEach((n, i) => (console[n] = saved[i]));
    process.emitWarning = savedWarning;
  }
  assert.equal(calls, 0);
});

test("lifecycle: attach adds no error listener and stop removes everything", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  const detach = m.attach(worker);
  assert.equal(typeof detach, "function");
  assert.equal(worker.listenerCount("error"), 0);
  for (const e of EVENTS) assert.equal(worker.listenerCount(e), 1);
  assert.throws(() => m.attach(worker), /already attached/);
  assert.throws(() => m.attach({}), /already attached/);
  const first = m.stop();
  for (const e of EVENTS) assert.equal(worker.listenerCount(e), 0);
  assert.equal(first.running, false);
  const probes = first.delay.probes;
  await sleep(50);
  const second = m.stop();
  assert.deepEqual(second, first);
  assert.equal(m.snapshot().delay.probes, probes);
  worker.emit("stalled", "late");
  assert.equal(m.snapshot().signals.stalled, 0);
  assert.throws(() => m.attach(new EventEmitter()), /stopped/);
});

test("lifecycle: detach function removes listeners but keeps measuring", async () => {
  const worker = new EventEmitter();
  const m = createMonitor(fast);
  const detach = m.attach(worker);
  detach();
  for (const e of EVENTS) assert.equal(worker.listenerCount(e), 0);
  await sleep(40);
  assert.ok(m.snapshot().running);
  assert.ok(m.snapshot().delay.probes > 0);
  m.stop();
});

test("lifecycle: rejects objects that are not emitters", () => {
  const m = createMonitor(fast);
  assert.throws(() => m.attach(null), TypeError);
  assert.throws(() => m.attach({ on() {} }), TypeError);
  m.stop();
});

test("bounded storage: windows and signals are capped with drop counts", async () => {
  const worker = new EventEmitter();
  const m = createMonitor({
    ...fast,
    probeIntervalMs: 5,
    windowMs: 20,
    maxWindows: 2,
    maxSignals: 3,
  });
  m.attach(worker);
  for (let i = 0; i < 10; i++) worker.emit("stalled", `id-${i}`);
  await sleep(150);
  const snap = m.stop();
  assert.ok(snap.windows.length <= 2);
  assert.ok(snap.dropped.windows >= 1);
  assert.equal(snap.signals.events.length, 3);
  assert.equal(snap.dropped.signals, 7);
  assert.equal(snap.signals.stalled, 10);
  assert.ok(codes(snap).includes("storage-truncated"));
});

test("snapshots are copies that callers cannot use to mutate state", async () => {
  const m = createMonitor(fast);
  await sleep(30);
  const a = m.snapshot();
  a.delay.histogram.counts[0] = -1;
  a.config.defaulted.push("x");
  const b = m.stop();
  assert.notEqual(b.delay.histogram.counts[0], -1);
  assert.ok(!b.config.defaulted.includes("x"));
});

test("a pending probe at the renewal margin rules out a below-margin finding", (t) => {
  let now = 0;
  let probe;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback) => {
    probe = callback;
    return { unref() {} };
  });
  const worker = new EventEmitter();
  const monitor = createMonitor(fast);
  monitor.attach(worker);
  now = 70;
  probe(); // 60 ms late, above the block threshold but below the 200 ms margin.
  now = 279.96; // Rounds to 200 ms late but has yet to reach the margin.
  assert.ok(codes(monitor.snapshot()).includes("delays-below-lock-risk"));
  now = 280; // Next probe due at 80 ms, still pending as the stall arrives.
  worker.emit("stalled");
  const live = monitor.snapshot();
  assert.equal(live.delay.atOrAbove.lockAtRisk, 0);
  assert.equal(live.signals.overlap.observed, 1);
  assert.match(live.findings.find((f) => f.code === "pending-probe").message, /renewal margin/);
  assert.match(live.findings.find((f) => f.code === "signals-with-local-delay").message, /800 ms/);
  assert.ok(!codes(live).includes("delays-below-lock-risk"));
  assert.equal(monitor.stop().delay.atOrAbove.lockAtRisk, 1);
});

test("a late probe is visible on immediate stop and a signal need not wait for it", () => {
  const worker = new EventEmitter();
  const m = createMonitor({ ...fast, lockDurationMs: 100, lockRenewTimeMs: 50 });
  m.attach(worker);
  spin(180);
  worker.emit("lockRenewalFailed", ["drop", "drop2"]);
  assert.ok(codes(m.snapshot()).includes("pending-probe"));
  const snap = m.stop();
  assert.equal(snap.delay.atOrAbove.lockExpired, 1);
  assert.equal(snap.signals.overlap.observed, 1);
  assert.equal(snap.signals.lockRenewalFailed, 2);
  assert.equal(snap.signals.events.length, 1);
  assert.equal(snap.signals.events[0].lastRiskAgeMs, 0);
  assert.equal(snap.delay.pendingLateMs, 0);
});

test("later delay cannot explain an earlier stall, even with discarded history", async () => {
  const worker = new EventEmitter();
  const m = createMonitor({
    ...fast,
    lockDurationMs: 140,
    lockRenewTimeMs: 60,
    stalledIntervalMs: 60,
    maxSignals: 1,
  });
  m.attach(worker);
  await sleep(260);
  worker.emit("stalled", "old");
  spin(180);
  worker.emit("stalled", "new");
  const snap = m.stop();
  assert.deepEqual(snap.signals.overlap, { observed: 1, absent: 1, incomplete: 0 });
  assert.equal(snap.signals.events[0].evidence, "observed");
  assert.equal(snap.dropped.signals, 1);
});

test("signal ages preserve earlier delays outside the lookback and ignore future delays", (t) => {
  const worker = new EventEmitter();
  let now = 0;
  let probe;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback) => {
    probe = callback;
    return { unref() {} };
  });
  const monitor = createMonitor({ ...fast, maxBlocks: 1 });
  monitor.attach(worker);
  worker.emit("stalled", "early");
  now = 310;
  probe(); // 300 ms late, above the 200 ms renewal margin
  now = 1111;
  worker.emit("stalled", "late"); // this pending probe is also overdue
  probe();
  while (now < 2011) {
    now += 10;
    probe();
  }
  worker.emit("stalled", "after-multiple-checks");
  now = 2411;
  probe(); // evict the previous block without changing any signal
  now = 2451;
  worker.emit("lockRenewalFailed", ["one", "two"]);
  const snap = monitor.stop();
  assert.equal(snap.dropped.blocks, 2);
  assert.deepEqual(
    snap.signals.events.map(({ evidence, lastRiskAgeMs }) => [evidence, lastRiskAgeMs]),
    [["incomplete", null], ["observed", 0], ["absent", 900], ["observed", 40]],
  );
  assert.deepEqual(snap.signals.overlap, { observed: 2, absent: 1, incomplete: 1 });
});

test("completion of an unknown job cannot erase a paired duration", () => {
  const worker = new EventEmitter();
  const m = createMonitor();
  const off = m.attach(worker);
  const job = {};
  worker.emit("active", job);
  worker.emit("failed", undefined);
  assert.equal(m.snapshot().jobs.unpairedStarts, 1);
  worker.emit("completed", job);
  worker.emit("locksRenewed", {});
  off();
  assert.throws(() => m.attach(new EventEmitter()), /fresh/);
  assert.equal(m.stop().jobs.matched, 1);
  assert.equal(m.stop().signals.renewalBatches, 1);
  assert.equal(m.stop().jobs.unpairedStarts, 0);
});

test("a signal can follow a completed delay by almost the entire lookback", (t) => {
  let now = 0;
  let probe;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback) => {
    probe = callback;
    return { unref() {} };
  });
  const worker = new EventEmitter();
  const monitor = createMonitor({ ...fast, stalledIntervalMs: 1_100 });
  monitor.attach(worker);
  now = 210;
  probe();
  for (let n = 0; n < 150; n++) {
    now += 10;
    probe();
  }
  worker.emit("stalled");
  now += 1;
  worker.emit("stalled");
  const report = monitor.stop();
  assert.deepEqual(report.signals.events.map(({ lastRiskAgeMs, evidence }) =>
    [lastRiskAgeMs, evidence]), [[1500, "observed"], [1501, "absent"]]);
  const message = report.findings.find((f) => f.code === "signals-with-local-delay").message;
  assert.match(message, /preceding 1500 ms/);
  assert.doesNotMatch(message, /coincided/);
});
