# Did this BullMQ worker miss a lock renewal?

A stalled job can surface on a healthy worker. Before moving a processor to another thread or extending the lock, check what happened on the event loop that renews it.

**worker-delay** is a local Node.js library. It records timer lateness, listens for BullMQ worker events and compares the two on one monotonic clock. It also flags work that may outlast a deployment's shutdown window. There is no account, telemetry, runtime dependency or new Redis connection. MIT licensed by Agentic Commerce Inc., the company behind [Primitive](https://primitivesystems.dev/).

## Which BullMQ error did you see?

| Symptom | First check |
| --- | --- |
| [`job stalled more than allowable limit`](https://bullmq.io/articles/guides/debugging-stuck-bullmq-jobs/) | Find the worker that started the job. A healthy replacement can report a stall. [Check whether the original handler could still be running](#did-the-original-worker-exit-or-keep-running). |
| [`could not renew lock for job`](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/classes/lock-manager.ts#L53-L85) | Check Redis connectivity and worker errors alongside local timer delays. A thrown renewal error can reach the worker's `error` listener without a `lockRenewalFailed` event. |
| [`Missing lock for job`](https://docs.bullmq.io/guide/troubleshooting) | Check for forced job removal, Redis eviction or lost ownership. Verify the destination before retrying. The [shutdown lab](#did-a-deploy-write-the-same-result-twice) shows how one completed job can leave two rows. |
| Urgent emails wait behind long jobs without a stall | [Measure busy handlers alongside timer delays](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/OCCUPANCY.md). Priority cannot interrupt a running callback. Check the queue-wide limit even when local slots look free. |
| Worker dies while importing `server-only` | [Trace the entry point](#why-does-my-node-worker-import-server-only) before looking for lock events. |
| Timers recovered but this worker still takes no jobs | [Check the queue and the individual worker](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/OCCUPANCY.md#did-a-job-reach-this-worker). In a paused queue, `paused: 0` can coexist with a waiting job. |
| Several handlers were active during a pause | [Compare the delay at entry and exit](#which-handler-blocked-the-event-loop). Check background work on the same thread. |

**No new handler starts?** First check whether there was work due and allowed to run. Count callbacks that were already open when the interval began. A peer can finish a job while the worker you are watching remains paused.

Already have redacted timing summaries? Read the [BullMQ incident checklist](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/skills/node-worker-stalls/SKILL.md) without installing anything.

## Try it locally

### Install the library

Use Node.js 22 or later. Install the package in your project directory.

```sh
npm install --ignore-scripts --save-exact @primitivesystemsdev/worker-delay
```

The package contains the ESM monitor, TypeScript declarations, README, license and `package.json`. It has no CLI. The demo, tests and queue labs live in the [source checkout](#run-the-source-demo). You can also [install from a pinned archive](#install-from-an-archive).

### Can a job exceed its shutdown window while timers keep running?

Save this as `check-worker.mjs` in the same directory. It uses Node's event emitter to stand in for a worker. You don't need BullMQ or Redis.

```js
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { createMonitor } from "@primitivesystemsdev/worker-delay";

const worker = new EventEmitter();
const monitor = createMonitor({ shutdownGraceMs: 50 });
monitor.attach(worker);

const job = {};
worker.emit("active", job);
await wait(100);
worker.emit("completed", job);

const { jobs, delay } = monitor.stop();
console.log({
  matched: jobs.matched,
  overShutdownGrace: jobs.overShutdownGrace,
  durationMs: jobs.maxDurationMs,
  maxLateMs: delay.maxLateMs,
});
```

Run `node check-worker.mjs`. Expect `matched: 1` and `overShutdownGrace: 1`. The job waits about 100 ms. Node can run the monitor’s timer during the wait, so `maxLateMs` can be much smaller. Change `shutdownGraceMs` to 500 and run it again. If the job finishes in under 500 ms, the count drops to zero.

This compares the whole job with a sample grace period. It doesn't simulate a shutdown or a lost lock. For a live queue, [attach before the worker takes a job](#attach-before-the-worker-takes-a-job) and use your supervisor's actual grace period.

### Run the source demo

Use Node 22 or later. This preview uses synthetic events and needs no package installation.

```sh
git clone --depth 1 --branch v0.1.4 https://github.com/primitivesystemsdev/worker-delay.git
cd worker-delay
node demo.mjs
```

Add `--json` for full reports. Run `npm test` for the library checks. To measure a running worker, [install the library](#install-the-library) and attach it before processing begins.

## Why does my Node worker import server-only?

If the worker fails while loading its entry point, it may never run a processor or emit a stall. Start with the import chain. In this example a worker asks for an email subject. An index file also exports a web helper that imports `server-only`.

Use Node 22 or later in a fresh directory. The optional [job-boundary tool](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/tools/job-boundary/README.md) is included in the source checkout. It installs a pinned TypeScript parser separately from the worker-delay library.

```sh
git clone --depth 1 --branch v0.1.4 https://github.com/primitivesystemsdev/worker-delay.git worker-imports
cd worker-imports/tools/job-boundary
npm ci --ignore-scripts
node cli.mjs example/worker/before.ts --root example/worker --at-root src --why server-only
# Exit 1 is expected. Follow the path through notifications/index.ts to web.ts.
node cli.mjs example/worker/after.ts --root example/worker --at-root src --why server-only
# Exit 0. The worker imports the subject formatter directly.
```

A worker can report `ERR_MODULE_NOT_FOUND` without the package and a Client Component error after installing it. [Reproduce both errors](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/worker-import/README.md) with a static import, a dynamic import and a direct import of the formatter. The test checks startup and the first call with and without code splitting.

Keep the web guard in place. Confirm the actual worker can load the rebuilt entry. A static import can disappear during bundling and an unresolved dependency can hide others.

The scan reads local JS and TS files without executing them or sending source anywhere. On your own code, choose a small, trusted root. Supply `--at-root src` only if the worker maps `@/` to `src/`. Omit `--why` to see all findings. Review paths and identifiers before sharing a report.

## Check the worker without editing its code

Does the worker’s main thread pause while jobs wait? Copy [preload.mjs](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/preload.mjs) into an application with [v0.1.4 installed](#install-the-library). The source checkout includes the examples. The library archive omits them. Restart one worker with the extra flag. Remove the flag and restart to roll back.

```sh
node --import ./preload.mjs ./worker.js
```

To leave the application directory untouched, use the file in the v0.1.4 checkout above. Run the worker from its usual working directory with `--import /absolute/path/to/worker-delay/examples/preload.mjs`. Node resolves the library from the checkout.

Look for `worker-delay.main-window` JSON lines on stderr about every five seconds. Each covers a fresh window. Compare startup with a busy minute. `observedMs` is the actual window length, `probes` counts 20 ms timer samples, `maxLateMs` is the worst timer lateness and `late100ms` counts samples at least 100 ms late. One long pause can produce a single late sample and delay the report itself.

Use a draining stderr sink. Synchronous output can block. Short runs, a blocked loop or a stopped process may produce no line. There is no exit report. The example skips worker threads and processes with a Node IPC channel, including many process managers' workers. Other Node processes launched with the same flags can add their own lines.

With Node cluster, a quiet line can come from the primary while a worker is blocked. Check which process created the BullMQ Worker. If it uses IPC, [attach the monitor there](#attach-before-the-worker-takes-a-job) and keep each process’s summaries separate.

Compare recurring pauses with CPU and GC activity. Even a quiet loop can be waiting on Redis. The preload sees no queues, locks or jobs. To correlate events, remove the flag and attach the monitor to the worker that renews the locks.

## Which handler blocked the event loop?

Two handlers were active when a timer ran 304 ms late. The receipt handler started its calculation 304 ms late and added less than a millisecond. Moving that handler to another thread would leave the expensive work in place.

Run the [overlap example](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/overlap.mjs) from a fresh checkout of `v0.1.4` with Node 22 or later. No install, Redis or real jobs are needed.

```sh
git clone --depth 1 --branch v0.1.4 https://github.com/primitivesystemsdev/worker-delay.git worker-overlap
cd worker-overlap
node examples/overlap.mjs
```

An invoice handler and a background audit each look up 24,000 prices. Both must return the same expected total. The receipt handler shares their thread. One run on Node 24.20.0 gave these results in milliseconds.

| Where the table scan runs | Worst timer delay | Largest increase during invoice work | Largest increase during audit | CPU samples in this script |
| --- | ---: | ---: | ---: | ---: |
| Invoice | 304.1 | 302.1 | 1.6 | 219 |
| Background audit | 303.9 | 2.0 | 301.6 | 205 |
| Invoice, yielding every 128 orders | 6.5 | 3.6 | 2.3 | 210 |
| Both use an index | 4.1 | 1.7 | 1.8 | 3 |

Yielding lets timers run while the scans continue. Indexing the unique prices with a `Map` removes the repeated scans. Check duplicate-key semantics before trying that change on your data.

For a short local reproduction, read `monitor.snapshot().delay.pendingLateMs` immediately before and after **one synchronous operation**. The example records the entry reading and the largest increase for each label. Never span an `await`. A timer that isn't due yet can miss short operations. Snapshot copying, garbage collection and CPU contention can all contribute to the increase.

The example keeps a [CPU profile](https://nodejs.org/api/inspector.html#cpu-profiler) in memory and counts samples whose top frame is in the script. A function can be inlined into its caller. Sample counts vary, include measurement overhead and give no proof of lock loss. Repeat the same workload after changing one suspect operation.

### How often should a Node worker yield?

Try the lookup change first. With 32 large orders mixed into 4,064 small ones, a callback waited 4.6 ms when we yielded every 128 orders. Put the 32 large orders first and it waited 139 ms. Indexing the same prices brought the wait down to 2.2 ms, including the time to build the index.

Run the [batch comparison](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/yield-cost.mjs) from the same checkout of `v0.1.4`. Node 22 or later is enough.

```sh
node examples/yield-cost.mjs
```

Every run checks all 4,096 invoices against an independent price formula. The orders contain 65,536 line items. One `setImmediate` callback queues just before billing starts. Its wait measures how soon other work gets a turn. The longest turn measures the largest uninterrupted section observed during billing.

| Order layout and policy | Total ms | Callback wait ms | Longest turn ms | Orders/s |
| --- | ---: | ---: | ---: | ---: |
| Spread, scan all at once | 148.5 | 148.6 | 148.5 | 27,575 |
| Spread, yield every 128 | 147.8 | 4.6 | 5.4 | 27,724 |
| Spread, yield after each order | 156.1 | 4.3 | 5.9 | 26,253 |
| Large first, yield every 128 | 148.4 | 138.8 | 138.7 | 27,606 |
| Large first, check 4 ms between orders | 151.2 | 4.5 | 5.4 | 27,107 |
| First 32 in one call, same time check | 157.8 | 148.0 | 147.9 | 25,985 |
| Large first, index and run inline | 2.2 | 2.2 | 2.2 | 1,868,791 |

One CPU, Node 24.20.0. Each column shows its own median over four rounds with a rotating start, after one warm-up. Node 22.24.0 also showed the wait rising from 4.5 to 137.8 ms at 128 orders. These are synthetic local timings. Your data, host load and lookup rules matter.

If the scan must stay, compare time between yields on the largest inputs while checking throughput. A 4 ms budget can only act when a call returns. Split long calls or isolate the calculation if other callbacks still wait too long. Measure real queue wait and lock renewals separately.

### Why does /health time out during a Yjs merge?

In a [local Yjs comparison](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/merge-updates/README.md), a health request waited 9 seconds while the worker merged 4,096 small updates one at a time. Applying the batch in one document transaction brought the median response to 9 ms. Check how you need to handle deleted content first. The example also compares binary merges, yielding and a warm thread. It installs its own dependencies in a separate directory.

## See a real stall in a disposable queue

The optional reproduction needs Docker, npm and a POSIX shell. It downloads two pinned images on first use, binds no host ports and passes no application credentials. It starts a fresh Redis with no external network and runs Node in the same network namespace. Only a disposable child process in that container is interrupted. No changes to your own worker are needed.

```sh
npm ci --ignore-scripts --prefix reproduce
sh reproduce/run.sh
```

The script runs five scenarios, prints one JSON line per scenario and checks the outcomes. A sample run on Node 24.20, BullMQ 6.7.16 and Redis 7.4 gave these results.

| Work in the monitored process | Largest late timer | Local starts | Stall events | Final queue state |
| --- | ---: | ---: | ---: | --- |
| Wait on a timer | 20.9 ms | 1 | 0 | Completed |
| Calculate inline | 1,501.7 ms | 2 | 2 | Failed |
| Yield between chunks | 14.6 ms | 1 | 0 | Completed |
| Same calculation in a thread | 5.2 ms | 1 | 0 | Completed |
| Take over after another process exits | 19.2 ms | 1 | 1 | Completed |

The lab deliberately uses a **900 ms lock**, a 450 ms renewal setting and a 250 ms stall check. Keep your application's settings. The inline, chunked and threaded calculations returned the same integer, but the inline worker lost its lock. In the last row another worker was stopped after claiming the job. A thread in the surviving worker would have done nothing to prevent that interruption.

The smallest repair here is an explicit yield between bounded chunks. In [the reproduction](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/real.mjs) every 64 batches return control to the loop with `await setImmediate()` from `node:timers/promises`. A chain of already-resolved promises can still starve timers. A [published BullMQ incident](https://dearzubair.dev/blog/the-day-our-agent-workflows-started-running-twice/) describes this distinction. Measure the slowest chunk under real contention. Yielding gives timers a turn, but all of the calculation still consumes the same CPU and a process restart still loses in-memory state.

The workload calibrates once and repeats the same number of operations in all three placements. Timing depends on CPU availability. A heavily throttled machine can change the outcomes. Inspect the printed observations if an assertion fails. This tests the failure mechanism. It cannot predict production throughput.

## Does a sandboxed processor help?

Run `sh reproduce/run.sh sandbox` after installing the reproduction dependencies. This is a separate experiment using BullMQ’s own [sandboxed processor](https://docs.bullmq.io/guide/workers/sandboxed-processors). Each [queue](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/sandbox.mjs) gets one job. The same [two-second busy loop](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/burn.cjs) runs inline or in a child process. Each pair repeats three times, with a 750 ms lock, 500 ms checks and one allowed stall. Expect about 30 seconds of CPU work.

In our run, all three inline jobs failed with `job stalled more than allowable limit`. All three child jobs finished on the first start. Here a separate processor gives the worker time to renew the lock. It still shares host resources. Start with low concurrency and check memory and CPU headroom. The script prints every outcome, including unexpected ones.

## Did the original worker exit or keep running?

**A completed job can still have a handler running in another process.** In this [QueueEvents lab](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/observer.mjs), the original handler reads its own job state from Redis just before returning. A separate process observes transitions and runs the replacement.

Use a fresh v0.1.4 source checkout with Docker running. The script starts disposable Redis with no host port.

```sh
git clone --depth 1 --branch v0.1.4 https://github.com/primitivesystemsdev/worker-delay.git worker-observer
cd worker-observer
npm ci --ignore-scripts --prefix reproduce
sh reproduce/run.sh observer
```

| Original handler | Selected queue events | State read inside the original handler |
| --- | --- | --- |
| Waits asynchronously for one second | active → completed | `active` |
| Blocks the event loop for 1.6 seconds | active → stalled → active → completed | `completed` |
| Process exits during the job | active → stalled → active → completed | No read |

With BullMQ 6.7.16 and a 600 ms lock, all three local repetitions showed the same event names and field names for the two recoveries. The replacement reported the stall in both. Reading `processedBy` after completion showed only the replacement. The lab also checks the owner before starting the replacement. Timing varies. A slow host can miss this ordering and fail the check.

For a real incident, capture which process took the job, its event-loop delay and whether it exited. Check the destination before repeating any effect. A state read can race with another worker. Use a unique operation key or a conditional write at the destination.

## Did a nearby delay cause the stall?

After installing the reproduction dependencies, run `sh reproduce/run.sh signals`. Both cases use a 600 ms lock and a 300 ms renewal setting. A bounded `Atomics.wait` pauses the event loop without a CPU spin.

- **Slow scan.** The first call blocks for 870 ms. Stall checks run every 2.5 seconds. The same worker can repeat the job and report `absent` because the earlier delay has aged out of the 3.1-second lookback. Check `stall.lastRiskAgeMs`.
- **Unrelated delay.** One worker claims the job and closes. After 930 ms, the replacement's event loop pauses for 360 ms before that worker starts. The stall can show `observed` within the 780 ms lookback even though the owner was already gone.

The [lab](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/signals.mjs) checks recovery, the saved result, start counts and a stall signal. The timing and overlap labels can vary. A nearby delay alone cannot establish cause.

## Did a deploy write the same result twice?

Run this after installing the reproduction dependencies above. The lab sends SIGTERM while a real BullMQ job is active. The outgoing process calls [worker.close()](https://docs.bullmq.io/guide/workers/graceful-shutdown). The parent forces it to stop at the deadline if it is still running. The replacement starts after the old worker exits. Check the SQLite rows as well as the queue.

```sh
sh reproduce/run.sh deploy
sh reproduce/run.sh deploy-30s
```

The first command tests four cases with a 1.2-second deadline. The job can finish in the control. In the other three cases, the processor deliberately waits at a known point without blocking its event loop. This exposes the gap between the application commit and the queue acknowledgement.

| Shutdown point | Starts | Stalls on replacement | Final state | Rows in the application |
| --- | ---: | ---: | --- | ---: |
| Finish during grace | 1 | 0 | completed | 1 |
| Stop before write | 2 | 1 | completed | 1 |
| Stop after write, new identity on retry | 2 | 1 | completed | **2** |
| Stop after write, reuse operation key | 2 | 1 | completed | **1** |

The second command tests the last case with a 30-second deadline, the [default shutdown delay on Render](https://render.com/docs/deploys). It keeps the same short lab lock (1.8 s) and stall check interval (300 ms). One local run stopped the worker after 30,016 ms. The replacement completed 1,549 ms later and the application still had one row. This measures a local process boundary. Redis timings, deploy overlap and host scheduling will vary in production.

[The processor](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/reproduce/drain.mjs) saves the operation key, input and result together and rejects changed input for a saved key. The result itself is the receipt. A separate “already processed” check before writing can race. In an application, include the owner, operation type and immutable version in the identity, enforce uniqueness in durable storage and verify the saved input on every replay. The lab only models a local database effect. For email or another external action, check the destination's idempotency and reconciliation support before retrying. The temporary SQLite file survives just long enough for the replacement to read it.

## Install from an archive

Check `npm --version` and your team's package policy first. [npm 12](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-remote) rejects a direct GitHub tarball URL by default with `EALLOWREMOTE`. If your project cannot use archives, [run the source demo](#run-the-source-demo) without installing anything.

### Build the package from reviewed source

Use this path if your team permits [local package archives](https://docs.npmjs.com/cli/v12/using-npm/config/#allow-file) in the application repository. We checked it with npm 11.19.0 and 12.2.3 on Node 24.20.0.

Review the [v0.1.4 checkout](#run-the-source-demo). Compare `git rev-parse HEAD` there with the commit on the [release page](https://github.com/primitivesystemsdev/worker-delay/releases/tag/v0.1.4). From your application's package root, replace the last argument below with the path to that clean checkout. Check that the archive below does not already exist in `vendor/`.

```sh
mkdir -p vendor
npm pack --ignore-scripts --pack-destination ./vendor "/path/to/worker-delay"
shasum -a 256 vendor/primitivesystemsdev-worker-delay-0.1.4.tgz
```

Compare the digest with [SHA256SUMS](https://github.com/primitivesystemsdev/worker-delay/releases/download/v0.1.4/SHA256SUMS). Stop on a mismatch.

```sh
npm install --ignore-scripts --save-exact ./vendor/primitivesystemsdev-worker-delay-0.1.4.tgz
```

Check that the dependency starts with `file:vendor/`. Include the archive, `package.json` and `package-lock.json` in the same change. Check that Git tracks the archive even if your project ignores `*.tgz`. A path outside the project can work locally and fail with `ENOENT` on a teammate's machine. Verify with `npm ci --ignore-scripts` in a clean checkout.

### Install from the GitHub release

If your project already allows remote archives, npm 11.19.0 can install the [pinned release](https://github.com/primitivesystemsdev/worker-delay/releases/tag/v0.1.4) directly. Commit the updated manifest and lockfile.

```sh
npm install --ignore-scripts --save-exact https://github.com/primitivesystemsdev/worker-delay/releases/download/v0.1.4/primitivesystemsdev-worker-delay-0.1.4.tgz
```

The package includes ESM and TypeScript declarations. The library works without BullMQ for timer measurements alone. We checked the event integration on BullMQ 5.81.6, 6.7.16 and 6.9.0, each under Node 22.24 and 24.20. Check the events available on your installed version.

## Attach before the worker takes a job

Create the monitor once at worker startup, outside any request, transaction or job scope. A running timer inherits the current Node.js async context, including data stored with `AsyncLocalStorage`. Call `stop()` when the observation ends.

Use your existing worker, connection, error handler and process supervisor. The example assumes your project exports `connection` and `processor`. Set the measurement thresholds from your own configuration. Install one monitor on each worker you want to inspect, in the same process and thread as the worker that renews the lock.

```js
import { Worker } from "bullmq";
import { createMonitor } from "@primitivesystemsdev/worker-delay";
import { connection, processor } from "./operations.js";

const settings = { lockDuration: 30_000, lockRenewTime: 15_000, stalledInterval: 30_000 };
const monitor = createMonitor({
  lockDurationMs: settings.lockDuration,
  lockRenewTimeMs: settings.lockRenewTime,
  stalledIntervalMs: settings.stalledInterval,
  shutdownGraceMs: 30_000, // Replace with the actual supervisor grace period.
});

const worker = new Worker("operations", processor, {
  connection, ...settings, autorun: false,
});
worker.on("error", (error) => console.error(error.name));
monitor.attach(worker);
const running = worker.run();
running.catch((error) => console.error(error.name));

export function review() {
  const { findings } = monitor.snapshot();
  return findings.map(({ code, message, action }) => ({ code, message, action }));
}

// Call from your existing graceful shutdown path.
export async function drain() {
  try {
    await worker.close();
    await running;
  } finally {
    const report = monitor.stop();
    for (const item of report.findings) console.log(item.code, item.message);
  }
}
```

If the worker already starts automatically, attach as early as possible. An in-progress job can finish without an observed start. Take a snapshot while working as well as during shutdown. A process killed without warning cannot save its own final report.

## Opt in to periodic summaries

Copy [examples/log-worker-delay.ts](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/log-worker-delay.ts) beside your worker entry point. Install [the library](#install-the-library) first. The helper is a separate repository example. This Node 24 ESM example uses a worker created with `autorun: false`. Export the worker and its three numeric lock and stall settings from your application, along with your error handler, a nonblocking process logger and the shutdown grace in milliseconds. Use this startup and drain path **instead of** the manual monitor above.

The `.ts` import below works when Node 24 runs the source directly. For a JavaScript build with `tsc` and NodeNext, import `"./log-worker-delay.js"` in the TypeScript source or use `--rewriteRelativeImportExtensions` with TypeScript 5.7 or later. Both approaches produce the same `.js` import.

```ts
import { logWorkerDelay } from "./log-worker-delay.ts";
import { worker, settings, onWorkerError, logger, shutdownGraceMs } from "./operations.js";

worker.on("error", onWorkerError);
const finish = logWorkerDelay(worker, row => logger.info(row), {
  enabled: process.env.WORKER_DELAY_LOGS === "1",
  monitor: {
    lockDurationMs: settings.lockDuration,
    lockRenewTimeMs: settings.lockRenewTime,
    stalledIntervalMs: settings.stalledInterval,
    shutdownGraceMs,
  },
});
const running = worker.run();
void running.catch(onWorkerError);

export async function drain() {
  try {
    await worker.close();
    await running;
  } finally {
    await finish();
  }
}
```

Set `WORKER_DELAY_LOGS=1` at startup to enable one cumulative summary per minute and a best-effort final record. Otherwise the helper starts no timer and attaches no listeners. Avoid job or request bindings on the logger. Return asynchronous writes so the helper can skip ticks while a write is pending. It waits up to 250 ms during shutdown for asynchronous writes. It cannot cancel them or bound a synchronous writer.

In your existing shutdown handler, flush the logger even if `drain()` rejects. For a promise-based flush, use `try { await drain(); } finally { await logger.flush(); }`. Allow time for your own flush separately. If it can also fail, log that failure separately so it cannot hide a worker error. A stalled write can prevent the helper from sending the final record.

Compare successive rows from the same worker. Counters accumulate across samples and `maxLateMs` is the maximum since startup. `blocksBelowMargin` counts late probes that crossed the block threshold but stayed below the renewal margin. Check slow callbacks even when stalls are zero.

### Was that maximum from the latest minute?

A worker can still show an 18-second maximum three hours after it recovered. [Compare two cumulative summaries](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/COMPARE.md) from the same monitor lifetime. The [local comparison script](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/examples/compare-summaries.mjs) reads two JSON records from stdin. It reports new delays and observed worker events. A thrown renewal error can leave the failed ID counter at zero.

Confirm the worker, process and monitor first. A replacement can have larger counters. If you cannot confirm the pair, use the [checklist](#triage-an-incident-from-a-summary) instead. Keep the records private. From the [source checkout](#run-the-source-demo), run this with the earlier row first. The comparison needs no packages or network.

```sh
node examples/compare-summaries.mjs --same-monitor < /path/to/two-rows.ndjson
```

## Choose the next check

| Observation | Next step |
| --- | --- |
| `delays-below-lock-risk` with slow callbacks | Check how long a small unrelated job waits in this queue. Time it from a separate producer. Compare the same input inline and in a bounded worker thread. Stop the probe before any synchronous test-only recomputation and check the destination rows separately. |
| `signals-with-local-delay` | Compare CPU, garbage collection, synchronous I/O and host scheduling. For confirmed CPU blocking, try yielding between bounded chunks, then compare a bounded thread pool or [sandboxed processor](https://docs.bullmq.io/guide/workers/sandboxed-processors). Keep output checks and retry identity identical. |
| `signals-without-local-delay` | Check `lastRiskAgeMs` and earlier delays. A stall can surface after multiple checks. Inspect every worker for restarts and resource pressure. Check Redis latency, connectivity and renewal configuration. The process reporting a stall may be different from the one that lost the lock. |
| `signals-incomplete-history` or `pending-probe` | Observe longer. An early signal can precede the available history. A late timer can still be pending. |
| `jobs-exceeded-shutdown-grace` | Measure actual drain time with [worker.close()](https://docs.bullmq.io/guide/workers/graceful-shutdown). Test recovery after a partial write. A long job can outlive the grace period even when lock renewals work. |
| `no-long-delays` with representative volume and no other symptoms | Keep the worker if it meets latency, correctness and recovery requirements. Idle time alone gives little evidence. |

**Interpretation.** A probe runs about every 20 ms by default. It records how late its callback ran after the deadline. A stall shorter than the interval can go undetected. The warning margin is the configured lock duration minus the renewal setting. This is a heuristic. Actual renewal timing varies, Redis can be slow and the library does not inspect lock TTL. An expired lock never follows from a timer alone.

The lookback for a signal is one lock duration plus one stall-check interval. Detection time can exceed this comparison window. An overdue timer counts at the signal once it reaches the renewal margin. A future delay cannot explain a past event.

For example, a live snapshot can show an 18,000 ms pending delay, a 15,000 ms renewal margin and zero completed probes at risk. The pending timer already matters to a stall arriving now. Its full delay enters the counters when its callback runs or you call `stop()`. Threshold checks use unrounded times. The displayed `pendingLateMs` rounds to the nearest 0.1 ms.

Each retained signal in `signals.events` includes `lastRiskAgeMs`. It records the time since the most recent probe that reached the renewal margin, measured when the signal arrived. An already overdue probe at that margin contributes zero. A value of `null` means no such probe was seen. For example, a stall reported four seconds after a block can have `evidence: "absent"` with a three-second lookback and `lastRiskAgeMs: 4000`. The earlier block may be unrelated. Check the worker's history before drawing a conclusion.

`signals.overlap` counts events across the observation. `signals.lockRenewalFailed` counts affected IDs, including repeated failures. `renewalBatches` counts [locksRenewed callbacks](https://docs.bullmq.io/api/interfaces/v6.WorkerListener.html), regardless of batch size. Never divide these two values to estimate a failure rate.

**Can a processor block the event loop when `jobEvent` is false?** Yes. A block records whether the monitor saw `active`, `completed` or `failed` since its previous probe. Suppose a processor waits 105 ms, blocks for 280 ms and then awaits another operation. With a 10 ms probe interval, the start event can fall well before the delay and completion can arrive afterward. The processor caused the pause even though the block has `jobEvent: false`. A true value alone cannot identify the cause either. A window uses the whole window for this flag. An unattached sample reports `null`.

A zero count for `lockRenewalFailed` can still accompany a lost lock. In [BullMQ 6.7.16](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/classes/lock-manager.ts#L43-L85), failed IDs returned by a renewal trigger this event. A thrown renewal error goes to the worker’s `error` listener. Keep that handler in place and check your worker logs. In a run of the [slow-scan case](#did-a-nearby-delay-cause-the-stall), the job started twice with two worker errors and zero failed IDs reported.

In a disposable queue with a 600 ms lock and 2,500 ms stall checks, the only worker blocked for 870 ms. BullMQ reported the stall 4.05 to 6.55 seconds after the delayed probe across the six version pairs above. All six signals arrived outside the 3.1-second comparison window. The [stall check](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/commands/moveStalledJobsToWait-9.lua) first examines jobs marked by a previous pass, then marks active jobs for another check. A [stall event](https://docs.bullmq.io/guide/jobs/stalled) can also come from a different worker. In a separate test, a replacement worker paused after the first worker had already lost its lock. The diagnostic saw an overlap even though the replacement could not have caused the initial loss.

## Triage an incident from a summary

Read the [BullMQ incident checklist](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/skills/node-worker-stalls/SKILL.md) directly or explicitly select `node-worker-stalls` in a compatible client. It works with existing metrics. For example, a worker reports a stall with 18 ms of maximum timer lateness and a 500 ms warning margin. Was this the worker that held the lock? Check the previous owner's restart history before moving work to a thread.

The [plugin manifest](https://github.com/primitivesystemsdev/worker-delay/blob/v0.1.4/plugin.json) describes one guidance-only skill. To use just the instructions, copy [the skill folder](https://github.com/primitivesystemsdev/worker-delay/tree/v0.1.4/skills/node-worker-stalls) into a skill location your client supports. Remove that copy to roll back. The repository also contains runnable labs. The skill invokes none of them. Check your client's permissions and data handling before sharing even a redacted summary. Keep full reports and credentials private. The skill ships in the v0.1.4 source checkout. Installing the library alone leaves your client unchanged.

## API and data handling

- `createMonitor(options?)` starts an unreferenced timer. Call `attach(worker)` once. Its return value detaches the listeners without stopping the timer. Use a new monitor for a different worker. No `error` or process signal handler is installed by the library.
- `snapshot()` returns an independent JSON-compatible report. `stop()` removes listeners, includes an overdue final probe, cancels the timer and returns a stable report. Take snapshots periodically. Copying the retained lists and serializing a full report for every job adds work to the same event loop you are measuring.
- Durations match `active` and `completed` or `failed` by object identity in a WeakMap. `unpairedStarts` includes ongoing work, delays, lost locks and missing end events. Use your queue to check real concurrency. Utilization groups whole windows with and without job events. These groups cannot apportion CPU time to individual jobs.
- Defaults include 30 s locks, a half-lock renewal setting, 30 s stall checks and 30 s shutdown grace. `config.defaulted` lists assumptions. The sample warnings default to 60 s and ten matched jobs. See the [types](index.d.ts) for all options and units.
- At most 360 ten-second windows, 500 delay records and 500 signal records are retained by default. Each record limit is configurable up to 10,000. Older records roll off and `dropped` tracks how many. Counters, maxima and histogram buckets cover the full observation. A report contains timing and workload patterns. Keep it private.
- The monitor never reads job names, payloads, error messages or ID values. It counts the length of failed ID arrays. It makes no network requests, changes no lock setting and takes no recovery action. Remove the instrumentation to stop measuring. It cannot tell whether a retry committed the same business effect twice. Check the destination's durable records for that.
