// Run only the synthetic workload. Keep the CPU profile in this process.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Session } from "node:inspector/promises";
import { setImmediate, setTimeout } from "node:timers/promises";
import { createMonitor } from "../index.mjs";

const count = 24_000;
const rates = Array.from({ length: count }, (_, i) => [count - i, i + 1]);
const expected = (count * (count + 1)) / 2;

// Same prices and same orders. The slow version searches from the start
// of the rate table for every order. These synthetic keys are unique.
function scanRates(first, end) {
  let total = 0;
  for (let id = first; id < end; id++) {
    for (let j = 0; j < rates.length; j++) {
      if (rates[j][0] === id) {
        total += rates[j][1];
        break;
      }
    }
  }
  return total;
}

function indexedRates() {
  const index = new Map(rates);
  let total = 0;
  for (let id = 1; id <= count; id++) total += index.get(id);
  return total;
}

const round = (ms) => Math.round(ms * 10) / 10;

async function exercise(placement) {
  const worker = new EventEmitter();
  const monitor = createMonitor({ probeIntervalMs: 5, blockThresholdMs: 30 });
  monitor.attach(worker);
  const start = Promise.withResolvers();
  const turns = {};

  // Only bracket synchronous work. A pending timer can already be overdue
  // when this function begins. An await would mix in unrelated callbacks.
  function measure(label, operation, ...args) {
    const before = monitor.snapshot().delay;
    const value = operation(...args);
    const after = monitor.snapshot().delay;
    assert.equal(after.probes, before.probes);
    const growthMs = round(after.pendingLateMs - before.pendingLateMs);
    if (!turns[label] || turns[label].growthMs < growthMs) {
      turns[label] = { enteredLateMs: before.pendingLateMs, growthMs };
    }
    return value;
  }

  async function handler(fn) {
    const job = {};
    worker.emit("active", job);
    await start.promise;
    await fn();
    worker.emit("completed", job);
  }

  try {
    const invoice = handler(async () => {
      if (placement !== "inline" && placement !== "yield") {
        assert.equal(measure("invoice", indexedRates), expected);
        return;
      }
      const batch = placement === "yield" ? 128 : count;
      let total = 0;
      for (let i = 1; i <= count; i += batch) {
        if (i > 1) await setImmediate();
        total += measure(
          "invoice",
          scanRates,
          i,
          Math.min(i + batch, count + 1),
        );
      }
      assert.equal(total, expected);
    });
    const receipt = handler(() => measure("receipt", () => 1));
    await setTimeout(20); // allow the probe to observe both starts
    const audit =
      placement === "background"
        ? measure("background", scanRates, 1, count + 1)
        : measure("background", indexedRates);
    assert.equal(audit, expected);
    start.resolve();
    await Promise.all([invoice, receipt]);
    await setTimeout(20);
    const snapshot = monitor.stop();
    assert.equal(snapshot.jobs.matched, 2);
    return { placement, maxLateMs: snapshot.delay.maxLateMs, turns };
  } finally {
    monitor.stop();
  }
}

for (const placement of ["inline", "background", "yield", "indexed"]) {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    const result = await exercise(placement);
    const { profile } = await session.post("Profiler.stop");
    // JIT inlining can charge samples to a caller. Keep all the counts.
    const scriptNodes = new Set(
      profile.nodes
        .filter(({ callFrame }) => callFrame.url === import.meta.url)
        .map(({ id }) => id),
    );
    let scriptSamples = 0;
    for (const id of profile.samples) if (scriptNodes.has(id)) scriptSamples++;
    console.log(
      JSON.stringify({
        ...result,
        scriptSamples,
        samples: profile.samples.length,
      }),
    );
  } finally {
    session.disconnect();
  }
}
