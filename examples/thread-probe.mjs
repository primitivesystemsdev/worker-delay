// Run from the source checkout with node examples/thread-probe.mjs.
// Each monitor observes local timer lateness. No queue, job events or lock simulation.
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { createMonitor } from "../index.mjs";

const workMs = 250;
const probeIntervalMs = 10;

// Both loops spend the same target time in each case. Only one can spin.
async function measure(spin) {
  const monitor = createMonitor({ probeIntervalMs });
  let elapsedMs, delay;
  try {
    await sleep(4 * probeIntervalMs); // let probes tick before the work
    const started = performance.now();
    if (spin) {
      while (performance.now() - started < workMs) {} // intentionally synchronous
    } else {
      await sleep(workMs);
    }
    elapsedMs = Math.round(performance.now() - started);
    await sleep(4 * probeIntervalMs); // let any overdue timer fire before stop
  } finally {
    delay = monitor.stop().delay;
  }
  return { elapsedMs, maxLateMs: delay.maxLateMs, probes: delay.probes };
}

async function compare(scenario) {
  const thread = new Worker(new URL(import.meta.url));
  try {
    await once(thread, "message"); // keep thread startup outside both probes
    const reply = once(thread, "message");
    thread.postMessage(scenario === "thread CPU");
    const [parent, [child]] = await Promise.all([
      measure(scenario === "parent CPU"),
      reply,
    ]);
    return { scenario, parent, child };
  } finally {
    await thread.terminate();
  }
}

if (!isMainThread) {
  parentPort.postMessage("ready");
  const [spin] = await once(parentPort, "message");
  parentPort.postMessage(await measure(spin));
} else {
  const cases = ["async wait", "parent CPU", "thread CPU"];
  if (process.argv.includes("--reverse")) cases.reverse();
  const results = [];
  for (const scenario of cases) results.push(await compare(scenario));
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(results));
  } else {
    console.table(results.map(({ scenario, parent, child }) => ({
      scenario,
      parentWorkMs: parent.elapsedMs,
      threadWorkMs: child.elapsedMs,
      parentMaxLateMs: parent.maxLateMs,
      threadMaxLateMs: child.maxLateMs,
    })));
    console.log("Check both loops. A quiet parent can miss a blocked worker thread.");
  }
}
