import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { createMonitor } from "../../index.mjs";
import { combine, sheet } from "./updates.mjs";

function request(worker, input) {
  const response = once(worker, "message");
  worker.postMessage(input);
  return response.then(([value]) => value);
}

if (workerData === "merge") {
  parentPort.on("message", async (updates) => {
    parentPort.postMessage(await combine("groups", updates));
  });
} else if (workerData?.port) {
  // Issue a real request from another event loop, even during a long merge.
  parentPort.on("message", () => {
    const start = performance.now();
    let sent;
    // Use a fresh connection. A blocked server can outlive a keep-alive timeout.
    const req = get(
      {
        agent: false,
        host: "127.0.0.1",
        port: workerData.port,
        path: "/health",
      },
      (res) => {
        assert.equal(res.statusCode, 204);
        res.resume();
        res.on("end", () =>
          parentPort.postMessage({
            sent,
            ms: performance.now() - start,
            origin: performance.timeOrigin,
          }),
        );
      },
    );
    req.on("finish", () => {
      sent = performance.now();
    });
  });
} else {
  await compare();
}

async function compare() {
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/health" ? 204 : 404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL(import.meta.url);
  const probe = new Worker(url, {
    workerData: { port: server.address().port },
  });
  const pool = new Worker(url, { workerData: "merge" });
  const strategies = [
    "rolling",
    "all",
    "transaction",
    "keep",
    "groups",
    "yield",
    "thread",
  ];
  const results = [];
  try {
    await Promise.all([
      request(probe, null),
      request(pool, sheet(160).updates),
    ]);
    const sizes = [160, 1000];
    if (process.argv.includes("--backlog")) sizes.push(4096);

    for (const count of sizes) {
      const { updates, verify } = sheet(count);
      for (let round = 0; round <= 5; round++) {
        for (let i = 0; i < strategies.length; i++) {
          const strategy = strategies[(i + round) % strategies.length];
          const monitor = createMonitor({ probeIntervalMs: 5 });
          const start = performance.now();
          const response = request(probe, null);
          const result =
            strategy === "thread"
              ? await request(pool, updates)
              : await combine(strategy, updates);
          const end = performance.now();
          const { sent, ms, origin } = await response;
          assert.equal(origin, performance.timeOrigin);
          const lateMs = monitor.stop().delay.maxLateMs;
          verify(result);
          if (round === 0) continue;
          results.push({
            count,
            strategy,
            round,
            mergeMs: end - start,
            lateMs,
            healthMs: ms,
            sentDuringMerge: sent >= start && sent < end,
            outputBytes: result.byteLength,
          });
        }
      }
    }
  } finally {
    await Promise.all([probe.terminate(), pool.terminate()]);
    server.close();
  }
  const summary = [];
  for (const count of new Set(results.map((x) => x.count))) {
    for (const strategy of strategies) {
      const group = results.filter(
        (x) => x.count === count && x.strategy === strategy,
      );

      const median = (key, samples = group) => {
        if (!samples.length) return null;
        const sorted = samples.map((r) => r[key]).sort((a, b) => a - b);
        const half = Math.floor(samples.length / 2);
        const value =
          samples.length % 2
            ? sorted[half]
            : (sorted[half - 1] + sorted[half]) / 2;
        return +value.toFixed(2);
      };
      const overlap = group.filter((x) => x.sentDuringMerge);
      summary.push({
        count,
        strategy,
        mergeMs: median("mergeMs"),
        lateMs: median("lateMs"),
        healthMsDuring: median("healthMs", overlap),
        during: overlap.length,
        over100msDuring: overlap.filter((x) => x.healthMs > 100).length,
        outputBytes: median("outputBytes"),
      });
    }
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ node: process.version, summary, results }));
  } else {
    console.log(
      "Five runs. Health median uses overlapping probes only. All restored sheets and later edits matched.",
    );
    console.table(summary);
  }
}
