import { Queue, Worker } from "bullmq";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import burn from "./burn.cjs";
import { existsSync } from "node:fs";

if (process.env.DISPOSABLE_WORKER_LAB !== "1" || !existsSync("/.dockerenv")) {
  throw new Error("Use sh reproduce/run.sh sandbox in the disposable lab");
}
const connection = { host: "127.0.0.1", port: 6379 };
const timeout = setTimeout(() => process.exit(2), 100000);
try {
  for (let round = 1; round <= 3; round++) {
    for (const mode of ["inline", "child"]) {
      const name = "test-" + randomUUID();
      const queue = new Queue(name, { connection });
      const processor =
        mode === "inline" ? burn : new URL("./burn.cjs", import.meta.url);
      const worker = new Worker(name, processor, {
        connection,
        lockDuration: 750,
        stalledInterval: 500,
        maxStalledCount: 1,
        concurrency: 1,
      });
      const events = { starts: 0, stalls: 0, errors: [] };
      worker.on("active", () => events.starts++);
      worker.on("stalled", () => events.stalls++);
      worker.on("error", (e) => events.errors.push(e.message));
      try {
        const job = await queue.add("cpu", {});
        let state;
        do {
          await wait(200);
          state = await job.getState();
        } while (!["failed", "completed"].includes(state));
        const end = await queue.getJob(job.id);
        console.log(
          JSON.stringify({
            round,
            mode,
            state,
            ...events,
            reason: end.failedReason,
          }),
        );
      } finally {
        await worker.close(true);
        await queue.close();
      }
    }
  }
} finally {
  clearTimeout(timeout);
}
