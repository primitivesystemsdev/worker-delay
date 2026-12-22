// Use Node 22+. Measures one process, with no queue connection or profiler.
import assert from "node:assert/strict";
import { setImmediate as yieldTurn } from "node:timers/promises";

const rates = Array.from({ length: 4096 }, (_, i) => [4096 - i, i + 1]);
const orders = Array.from({ length: 4096 }, (_, id) =>
  Array.from(
    { length: id < 32 ? 1921 : 1 },
    (_, i) => 1 + ((id * 907 + i * 811) % rates.length),
  ),
);
const ids = orders.map((_, id) => id);
const expected = orders.map((lines) =>
  lines.reduce((sum, sku) => sum + rates.length + 1 - sku, 0),
);

// Each layout contains the same 32 large orders and 4,064 small ones.
let small = 32;
const spread = ids.map((i) => (i % 128 === 0 ? i / 128 : small++));
const layouts = { spread, clustered: ids, indivisible: ids };
for (const sequence of Object.values(layouts)) {
  assert.deepEqual(
    sequence.toSorted((a, b) => a - b),
    ids,
  );
}

function price(id, index) {
  let cents = 0;
  for (const sku of orders[id]) {
    if (index) cents += index.get(sku);
    else {
      for (let i = 0; i < rates.length; i++) {
        if (rates[i][0] === sku) {
          cents += rates[i][1];
          break;
        }
      }
    }
  }
  return cents;
}

async function trial(layout, policy) {
  await yieldTurn();
  const sequence = layouts[layout];
  const bills = new Array(orders.length);
  const queued = performance.now();
  const notice = new Promise((resolve) =>
    setImmediate(() => resolve(performance.now())),
  );
  const start = performance.now();
  // Keys are unique. Building the index is included in elapsed time.
  const index = policy === "index" ? new Map(rates) : null;
  let turns = 1,
    since = start,
    end,
    longestMs = 0;
  for (let i = 0; i < sequence.length;) {
    // Model a synchronous dependency that returns a complete batch at once.
    const stop = layout === "indivisible" && i === 0 ? 32 : i + 1;
    while (i < stop) {
      const id = sequence[i++];
      bills[id] = price(id, index);
    }
    end = performance.now();
    longestMs = Math.max(longestMs, end - since);
    if (i === sequence.length) break;
    if (
      (policy === "128 orders" && i % 128 === 0) ||
      (policy === "4 ms" && end - since >= 4) ||
      policy === "one order"
    ) {
      turns++;
      await yieldTurn();
      since = performance.now();
    }
  }
  const observed = await notice;
  assert.deepEqual(bills, expected);
  assert.ok(end > start && observed >= queued);
  const elapsedMs = end - start;
  return {
    layout,
    policy,
    turns,
    elapsedMs,
    ordersPerSecond: (orders.length * 1000) / elapsedMs,
    noticeWaitMs: observed - queued,
    longestMs,
  };
}

const cases = [
  ["spread", "inline"],
  ["spread", "128 orders"],
  ["spread", "one order"],
  ["spread", "4 ms"],
  ["spread", "index"],
  ["clustered", "128 orders"],
  ["clustered", "4 ms"],
  ["indivisible", "4 ms"],
  ["clustered", "index"],
];
const runs = [];
for (let round = 0; round < 5; round++) {
  for (let i = 0; i < cases.length; i++) {
    const [layout, policy] = cases[(round * 2 + i) % cases.length];
    runs.push({ round, ...(await trial(layout, policy)) });
  }
}
// Keep the first pass separate. Summarize each column independently.
const summary = cases.map(([layout, policy]) => {
  const rows = runs.filter(
    (r) => r.round > 0 && r.layout === layout && r.policy === policy,
  );
  assert.equal(rows.length, 4);
  function median(field) {
    const values = rows.map((r) => r[field]).sort((a, b) => a - b);
    return Math.round((values[1] + values[2]) * 50) / 100;
  }
  return {
    layout,
    policy,
    elapsedMs: median("elapsedMs"),
    noticeWaitMs: median("noticeWaitMs"),
    longestMs: median("longestMs"),
    ordersPerSecond: median("ordersPerSecond"),
  };
});
const lines = orders.reduce((n, a) => n + a.length, 0);
assert.equal(lines, 65536);
console.log(
  JSON.stringify(
    {
      node: process.version,
      orders: orders.length,
      lines,
      warmup: 0,
      medians: summary,
      runs,
    },
    null,
    2,
  ),
);
