# Why is a short BullMQ job waiting when the event loop looks healthy?

**Check the callbacks that were already running when the job arrived.** A handler waiting for a promise still occupies a worker slot. In this experiment a notice waited about 378 ms even with priority 1. Three different causes produced almost the same wait.

| What overlaps a slow start? | Check next |
| --- | --- |
| All local callbacks are busy, timers are on time | Check long I/O and work waiting on other processes. Try a reserved slot and measure the cost to the batch. |
| Local callbacks have room, timers are on time | Check the [global limit](https://docs.bullmq.io/guide/queues/global-concurrency), rate limits, paused queues, job eligibility and Redis latency. |
| Timers are late | Check the event loop, CPU limits and synchronous work before raising concurrency. |

A single worker cannot explain a whole queue. More than one condition can hold at once.

## Did a job reach this worker?

A queue can be open while one of its workers stays paused. Check both states on the **affected instance**. These read-only calls are separate observations, so they may disagree during a transition.

```js
const queuePaused = await queue.isPaused();
const localPaused = worker.isPaused();
const running = worker.isRunning();
const counts = await queue.getJobCounts("waiting", "paused", "active");
```

Use the queue flag for the queue-wide pause. On BullMQ 6.7.16 and 6.8.0 we observed a globally paused queue with a running worker and one ordinary job. The job stayed in `waiting` and the `paused` count was **zero**. The [pause command](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/commands/pause-7.lua) sets a metadata flag. The counts describe jobs.

If both scopes are open, check that polling started, that a job was eligible and that local and global capacity allowed it to run. A [worker event](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/classes/worker.ts#L969-L1028) can precede an early exit. Count entries inside the processor. Leave intentional pauses in place. After an authorized resume, verify that the affected worker actually handles a new job.

### Reproduce six quiet intervals

Use a fresh checkout of `main` with npm and Docker. This [lab](../reproduce/pickup.mjs) and the new activity counts were added after v0.1.3. It runs BullMQ 6.7.16 on Node 24.20.0 with disposable Redis on private loopback. Use a standalone directory outside any npm workspace.

```sh
git clone --depth 1 --branch main https://github.com/primitivesystemsdev/worker-delay.git worker-pickup
cd worker-pickup
npm ci --ignore-scripts --prefix reproduce
sh reproduce/run.sh pickup
```

All six cases record zero new entries on the original worker during a 200 ms observation. For each pending job the lab then changes one condition and checks which handler returned the result.

| Case | Why was the interval quiet? | What happens next? |
| --- | --- | --- |
| idle | No work arrived. | Nothing runs. |
| busy | A callback has been awaiting a promise since before the interval. | The original worker takes the next job when the callback returns. |
| before-run | Redis is ready but polling has never started. | Calling `run()` starts processing. |
| global | The worker resumed. The queue is paused. | Resuming the queue releases the job. |
| local | The queue resumed. The worker is paused. | Resuming the worker releases the job. |
| peer | The original worker is still paused. | Starting a peer completes the job while the original stays paused. |

The table reports both pause flags, job counts and original handler activity **before** that final change. Only `probeHandler` describes the outcome after it. Timer lateness covers the setup too. The experiment uses controlled pauses on one Redis instance. It cannot diagnose a connection outage or predict cluster recovery.

## Reproduce the wait

Use the [v0.1.3 source checkout](../README.md#try-it-locally) with Docker and npm. Run from the repository root. The [lab](../reproduce/capacity.mjs) runs BullMQ against a disposable Redis with no published ports. The npm package omits these files.

```sh
npm ci --ignore-scripts --prefix reproduce
sh reproduce/run.sh capacity
# Run all six cases six times, rotating the order.
sh reproduce/run.sh capacity-repeat
```

In [this recording](capacity.ndjson) all 138 jobs completed. Each row shows medians in milliseconds over six runs on Node 24.20.0, BullMQ 6.7.16 and Redis 7.4, with two CPUs available to the Node container. The final column counts notices that waited over 100 ms.

| Case | Notice wait | All local slots busy during wait | Worst timer delay | Bulk time | Late notices |
| --- | ---: | ---: | ---: | ---: | ---: |
| Four waiting handlers | 378.3 | 374.4 | 6.1 | 423.0 | 6 / 6 |
| Same, urgent priority 1 | 378.4 | 375.1 | 5.3 | 424.6 | 6 / 6 |
| Three waiting handlers | 2.8 | 0.0 | 7.3 | 422.4 | 0 / 6 |
| One handler, global limit 1 | 380.3 | 0.0 | 5.4 | 421.7 | 6 / 6 |
| One blocking handler | 382.9 | 0.0 | 421.5 | 423.6 | 6 / 6 |
| One slot reserved for notices | 2.7 | 0.0 | 13.9 | 844.6 | 0 / 6 |

**Start with the first two rows.** Four jobs each await a 420 ms timer. Another Node thread submits a notice about 45 ms later. In the priority case the notice has priority 1 and each bulk job has priority 10. [Priority](https://docs.bullmq.io/guide/jobs/prioritized) orders waiting jobs. It cannot interrupt running handlers. Starting three jobs instead leaves room for the notice.

**Keep the bulk work constant in the last row.** A separate queue and worker reserve one of the four slots. The notice starts quickly, but three bulk slots force the fourth job to wait for another turn. Check both deadlines before changing routing. The [larger comparison](https://github.com/primitivesystemsdev/examples/blob/main/queue-bridge/RESULTS.md#should-notices-have-their-own-queue) uses real calculations and a stream of notices.

**Check the controls.** With the whole queue limited to one job, one waiting handler suffices to delay the notice even though local concurrency is four. With no global limit, a single synchronous pause using `Atomics.wait` makes the timer late too. A late timer by itself cannot establish CPU use.

Notice wait runs from just before `queue.add` to handler entry, including transport. The producer's add round trip was at most 3.2 ms. Both threads use the same monotonic time origin. The timer probe runs every 10 ms on the notice worker's event loop. Bulk time starts at the release of the initial group of handlers and ends when the final bulk handler returns. It excludes setup and queue acknowledgement. These short trials do not test lock expiry or predict production latency.

## Measure one worker

**Use the wrapper below for an in-process function processor.** All calls must share the same counter. If you pass a file or URL to BullMQ, each sandbox has separate state. A counter inside one child process or worker thread cannot report how busy its siblings are.

In a four-slot test, we held four handlers together at a barrier, then waited 380 ms before returning. The inline counter saw all four. In both sandbox modes, every local counter saw one handler and reported `fullMs: 0` with concurrency set to four. All four handlers were busy. This happened in three runs per mode on both BullMQ 5.81.6 and 6.7.16 with Node 24.20.0.

For sandboxes, compare handler start and finish intervals on a common timeline, with known clock precision and coverage across children. If you have only a parent worker trace, label its intervals as job activity. Dispatch and acknowledgement can extend those intervals. Do not treat zero in one sandbox as proof of a free slot.

Copy [occupancy.mjs](occupancy.mjs) from this checkout. It uses no packages, timers, queue listeners or job data. Start it before the first job. Use a fresh instance for each worker and a fixed concurrency. In an async processor, include every call, including retries. The `await` inside `try` keeps the interval open until the operation settles.

```js
import { createOccupancy } from "./occupancy.mjs";

const concurrency = 4; // Use this same value in the Worker options.
const busy = createOccupancy({
  concurrency,
  maxIntervals: 512,
  now: () => performance.now(),
});

async function processor(job, token, signal) {
  const end = busy.enter();
  try {
    return await handle(job, token, signal);
  } finally {
    end();
  }
}

// Read from an existing monitoring callback, once per sample.
const recent = busy.lookback(10_000);
```

`recent.fullMs` measures time with at least four callbacks outstanding. Compare it with `coveredMs` and report `unknownMs` separately. Time before startup, discarded history and invalid clock spans can be unknown. Check `valid` and `faults` before interpreting a sample. A clock fault, an extra end or more starts than the configured concurrency warrants checking the instrumentation. Avoid adding successive overlapping windows.

For one notice, call `busy.since(sentAt)` **before** entering its handler only if the producer timestamp uses this same monotonic time origin. A BullMQ wall-clock timestamp, a different host's clock or another process's `performance.now()` is unsuitable. For separate services, use local windows alongside independently measured queue latency. Keep identities and payloads out of the measurements.

A callback can finish before BullMQ finishes acknowledging the job. This probe cannot tell whether another worker could have accepted it. To remove the probe, restore the original processor and stop sampling.

## Count callbacks across intervals

With the `main` version of [occupancy.mjs](occupancy.mjs), use the same `enter()` and `finally` shown above. Keep the original processor signature. BullMQ 6.7.16 [checks the declared parameter count](https://github.com/taskforcesh/bullmq/blob/v6.7.16/src/classes/worker.ts) to decide whether to supply the cancellation signal.

Call `busy.takeActivity()` from one monitoring callback. Each call starts a new interval. The first covers the time since creation. `lookback()` and `since()` leave these counters alone.

* `openAtStart` counts attempts already in progress. `carried` counts how many of those remained open through the whole interval.
* `entered` and `exited` count handler entries and exits during the interval, including retries and errors. An exit says nothing about a committed result or queue acknowledgement.
* `openAtEnd` equals `openAtStart + entered - exited`. One new start and one exit can leave this count unchanged. Check `carried` to tell whether an earlier attempt finished.

Use a fresh counter after a restart. Keep the scope to one worker and process with every callback instrumented.
