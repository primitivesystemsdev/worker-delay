import test from "node:test";
import assert from "node:assert/strict";
import { createOccupancy } from "./occupancy.mjs";

function fakeClock(start = 0) {
  const clock = { t: start, now: () => clock.t };
  return clock;
}

function setup({ concurrency = 2, maxIntervals = 64, start = 0 } = {}) {
  const clock = fakeClock(start);
  // Delegate so a test can swap in a faulty clock later.
  const now = () => clock.now();
  const occupancy = createOccupancy({ concurrency, maxIntervals, now });
  const at = (t, fn) => {
    clock.t = t;
    return fn();
  };
  return { clock, occupancy, at };
}

function pick(r) {
  return { fullMs: r.fullMs, coveredMs: r.coveredMs, unknownMs: r.unknownMs };
}

test("rejects invalid configurations", () => {
  const now = () => 0;
  for (const concurrency of [0, 1025, 1.5, "4", NaN, undefined])
    assert.throws(
      () => createOccupancy({ concurrency, maxIntervals: 8, now }),
      RangeError,
    );
  for (const maxIntervals of [0, -1, 2.5, 2 ** 21, "8", undefined])
    assert.throws(
      () => createOccupancy({ concurrency: 1, maxIntervals, now }),
      RangeError,
    );
  assert.throws(
    () => createOccupancy({ concurrency: 1, maxIntervals: 8 }),
    TypeError,
  );
  assert.throws(() => createOccupancy(), RangeError);
  for (const bad of [NaN, Infinity, "0", undefined])
    assert.throws(
      () =>
        createOccupancy({ concurrency: 1, maxIntervals: 8, now: () => bad }),
      RangeError,
    );
  assert.ok(createOccupancy({ concurrency: 1024, maxIntervals: 1, now }));
});

test("idle gap is covered and never full", () => {
  const { occupancy, at } = setup();
  assert.deepEqual(pick(at(10, () => occupancy.lookback(5))), {
    fullMs: 0,
    coveredMs: 5,
    unknownMs: 0,
  });
});

test("asking too early reports pre-monitor time as unknown, not full", () => {
  const { occupancy, at } = setup({ concurrency: 1, start: 100 });
  at(100, () => occupancy.enter());
  const r = at(103, () => occupancy.lookback(10));
  assert.deepEqual(pick(r), { fullMs: 3, coveredMs: 3, unknownMs: 7 });
  assert.equal(r.windowMs, 10);
});

test("partial occupancy below concurrency is not full", () => {
  const { occupancy, at } = setup({ concurrency: 2 });
  const end = at(1, () => occupancy.enter());
  at(9, end);
  const r = at(10, () => occupancy.lookback(10));
  assert.deepEqual(pick(r), { fullMs: 0, coveredMs: 10, unknownMs: 0 });
  assert.equal(r.outstanding, 0);
});

test("overlapping handlers count only saturated time, clipped to the window", () => {
  const { occupancy, at } = setup({ concurrency: 2 });
  const a = at(1, () => occupancy.enter());
  const b = at(3, () => occupancy.enter()); // full from 3
  at(6, a); // full ends 6
  const c = at(7, () => occupancy.enter()); // full from 7
  at(9, b); // full ends 9
  at(12, c);
  assert.equal(at(15, () => occupancy.lookback(15)).fullMs, 5);
  assert.equal(at(15, () => occupancy.lookback(10)).fullMs, 3); // [5,15]
  assert.equal(at(15, () => occupancy.since(8)).fullMs, 1);
  assert.equal(at(15, () => occupancy.lookback(0)).fullMs, 0);
});

test("ongoing saturation includes the open interval with sub-ms precision", () => {
  const { occupancy, at } = setup({ concurrency: 1 });
  at(2.125, () => occupancy.enter());
  const r = at(10.25, () => occupancy.lookback(5));
  assert.deepEqual(pick(r), { fullMs: 5, coveredMs: 5, unknownMs: 0 });
  assert.equal(at(10.25, () => occupancy.since(2)).fullMs, 8.125);
  assert.equal(r.outstanding, 1);
});

test("exact transition boundaries", () => {
  const { occupancy, at } = setup({ concurrency: 1 });
  const end = at(3, () => occupancy.enter());
  at(6, end);
  assert.equal(at(10, () => occupancy.since(6)).fullMs, 0);
  assert.equal(at(10, () => occupancy.since(3)).fullMs, 3);
  assert.equal(at(10, () => occupancy.since(5.5)).fullMs, 0.5);
  // A zero-length saturation records nothing and evicts nothing.
  at(10, () => occupancy.enter())();
  assert.deepEqual(pick(at(10, () => occupancy.lookback(10))), {
    fullMs: 3,
    coveredMs: 10,
    unknownMs: 0,
  });
});

test("history boundary turns evicted time into unknown, never idle", () => {
  const { occupancy, at } = setup({ concurrency: 1, maxIntervals: 2 });
  for (const [s, e] of [
    [1, 2],
    [3, 4],
    [5, 6],
  ]) {
    const end = at(s, () => occupancy.enter());
    at(e, end);
  }
  // [1,2] evicted: everything before 2 is unknown.
  assert.deepEqual(pick(at(10, () => occupancy.lookback(10))), {
    fullMs: 2,
    coveredMs: 8,
    unknownMs: 2,
  });
  assert.deepEqual(pick(at(10, () => occupancy.lookback(7))), {
    fullMs: 2,
    coveredMs: 7,
    unknownMs: 0,
  });
});

test("double finish is idempotent; over-capacity is flagged", () => {
  const { occupancy, at } = setup({ concurrency: 1 });
  const a = at(0, () => occupancy.enter());
  const b = at(1, () => occupancy.enter()); // more than declared
  at(2, a);
  at(3, a);
  assert.equal(occupancy.lookback(0).outstanding, 1);
  at(4, b);
  const r = at(10, () => occupancy.lookback(10));
  assert.equal(r.fullMs, 4);
  assert.equal(r.outstanding, 0);
  assert.deepEqual(r.faults, { clock: 0, overCapacity: 1, repeatedEnd: 1 });
});

test("nonmonotonic, non-finite or throwing clocks never throw and become unknown", () => {
  const { clock, occupancy, at } = setup({ concurrency: 1 });
  const end = at(5, () => occupancy.enter());
  clock.now = () => 3; // backward
  assert.doesNotThrow(end);
  assert.equal(occupancy.lookback(5).coveredMs, 0);
  clock.now = () => {
    throw Error("clock");
  };
  assert.doesNotThrow(() => occupancy.enter()());
  clock.now = () => NaN;
  const r = occupancy.lookback(1);
  assert.equal(r.valid, true);
  assert.equal(r.coveredMs, 0);
  assert.equal(r.faults.clock, 5);
  // Coverage resumes from the first good reading afterwards.
  clock.now = () => clock.t;
  at(20, () => occupancy.lookback(0));
  assert.deepEqual(pick(at(30, () => occupancy.lookback(30))), {
    fullMs: 0,
    coveredMs: 10,
    unknownMs: 20,
  });
});

test("invalid query readings return NaN measures, not zero", () => {
  const { occupancy, at } = setup();
  for (const ms of [-1, NaN, Infinity, "5", undefined]) {
    const r = at(10, () => occupancy.lookback(ms));
    assert.equal(r.valid, false);
    assert.ok(Number.isNaN(r.fullMs) && Number.isNaN(r.coveredMs));
  }
  assert.equal(at(10, () => occupancy.since(11)).valid, false);
  assert.equal(at(10, () => occupancy.since(Infinity)).valid, false);
});

test("try/finally preserves async throws and retries", async () => {
  const { occupancy } = setup({ concurrency: 1 });
  const processor = async (fail) => {
    const end = occupancy.enter();
    try {
      await null;
      if (fail) throw Error("job failed");
      return "ok";
    } finally {
      end();
    }
  };
  await assert.rejects(processor(true), /job failed/);
  assert.equal(await processor(false), "ok"); // retry
  assert.equal(occupancy.lookback(0).outstanding, 0);
});

test("matches a brute-force reference on random schedules", () => {
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let run = 0; run < 50; run++) {
    const concurrency = 1 + Math.floor(rand() * 3);
    const { occupancy, at } = setup({ concurrency, maxIntervals: 1000 });
    const ends = [];
    const events = []; // [time, outstanding after]
    let t = 0;
    for (let i = 0; i < 40; i++) {
      t += Math.floor(rand() * 4) * 0.25;
      if (ends.length && (ends.length >= concurrency + 1 || rand() < 0.5))
        at(t, ends.splice(Math.floor(rand() * ends.length), 1)[0]);
      else ends.push(at(t, () => occupancy.enter()));
      events.push([t, ends.length]);
    }
    const to = t + 1;
    const from = rand() * to * 1.1 - to * 0.1; // may precede monitor start
    let expected = 0;
    for (let i = 0; i < events.length; i++) {
      if (events[i][1] < concurrency) continue;
      const s = Math.max(events[i][0], from, 0);
      const e = Math.min(i + 1 < events.length ? events[i + 1][0] : to, to);
      if (e > s) expected += e - s;
    }
    const r = at(to, () => occupancy.since(from));
    assert.ok(Math.abs(r.fullMs - expected) < 1e-9, `run ${run}`);
    assert.ok(r.fullMs <= r.coveredMs && r.coveredMs <= r.windowMs);
    assert.ok(Math.abs(r.coveredMs + r.unknownMs - r.windowMs) < 1e-9);
  }
});

test("roundoff cannot report more than the interval", () => {
  const { occupancy, at } = setup({ concurrency: 1 });
  at(0, () => occupancy.enter());
  const r = at(1_000_000.3, () => occupancy.lookback(0.1));
  assert.ok(0 <= r.fullMs && r.fullMs <= r.coveredMs && r.coveredMs <= 0.1);
  const c = createOccupancy({
    concurrency: 1,
    maxIntervals: 1,
    now: () => Number.MAX_VALUE,
  });
  assert.equal(c.since(-Number.MAX_VALUE).valid, false);
});

test("handler entries distinguish new work from callbacks spanning multiple windows", () => {
  const { occupancy: busy } = setup();
  const first = busy.enter();
  assert.deepEqual(busy.takeActivity(), {
    openAtStart: 0,
    entered: 1,
    exited: 0,
    carried: 0,
    openAtEnd: 1,
  });
  assert.deepEqual(busy.takeActivity(), {
    openAtStart: 1,
    entered: 0,
    exited: 0,
    carried: 1,
    openAtEnd: 1,
  });
  const next = busy.enter();
  first();
  first(); // duplicate end cannot settle a second callback
  busy.lookback(100);
  assert.deepEqual(busy.takeActivity(), {
    openAtStart: 1,
    entered: 1,
    exited: 1,
    carried: 0,
    openAtEnd: 1,
  });
  next();
  assert.deepEqual(busy.takeActivity(), {
    openAtStart: 1,
    entered: 0,
    exited: 1,
    carried: 0,
    openAtEnd: 0,
  });
});
