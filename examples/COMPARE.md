# Did the worker stall again?

A cumulative summary can still show an 18-second delay hours after the worker recovered. Compare two [periodic summaries](log-worker-delay.ts) from a single monitor to see what changed. This local example uses Node 22 or later with no dependencies or network access.

## Before comparing

Check the worker, process, thread and monitor start in your own records. A host and PID can be reused. If a process runs several workers or reattaches a monitor, find a way to tell their records apart. Check for restarts, deployments, gaps in logging and a time difference consistent with `observedMs`. If you cannot establish that both rows came from one monitor lifetime, stop here.

The script requires `--same-monitor` to record that assumption. A decreasing counter or a changed threshold can disprove a match. An unrelated worker with higher counters can still pass.

One monitor runs its probes in sequence. For example, five new delays of at least 15 seconds need at least 75 seconds in total. The script rejects those counts in a 60-second gap if the first row has no pending delay, even when both rows show the same old maximum. If the first probe was already 16 seconds overdue, the counts could fit. The check allows for rounding and includes time spent waiting for an overdue probe at the end.

## Try it

Run from the repository root. This synthetic example puts an 18.3-second delay in the first hour. By hour four the maximum is unchanged. Nine new probes reached 100 ms of lateness and none reached the 15-second renewal margin.

```sh
node examples/compare-summaries.mjs --same-monitor <<'EOF'
{"level":30,"time":1766300000000,"pid":4242,"hostname":"queue-worker-1","event":"worker-delay.cumulative","final":false,"observedMs":3600012.4,"probes":178512,"finished":4210,"overGrace":0,"maxLateMs":18342.7,"pendingLateMs":0,"blockMs":100,"renewalMarginMs":15000,"blocksBelowMargin":37,"blocksAtRisk":1,"stalls":2,"renewalFailureCount":0,"signalsNearDelay":2,"signalsWithoutNearbyDelay":0,"signalsIncomplete":0,"skipped":0,"writeErrors":0}
{"level":30,"time":1766310800031,"pid":4242,"hostname":"queue-worker-1","event":"worker-delay.cumulative","final":false,"observedMs":14400031.9,"probes":714112,"finished":17100,"overGrace":0,"maxLateMs":18342.7,"pendingLateMs":0,"blockMs":100,"renewalMarginMs":15000,"blocksBelowMargin":46,"blocksAtRisk":1,"stalls":2,"renewalFailureCount":0,"signalsNearDelay":2,"signalsWithoutNearbyDelay":0,"signalsIncomplete":0,"skipped":1,"writeErrors":0}
EOF
```

```text
You confirmed that both rows came from one monitor, earlier row first. These counters cannot verify that.
Monitor interval 10800019.5 ms (rounded). Record 2 is a periodic row.

9 of 535600 probes completed between the rows were at least 100 ms late. None reached 15000 ms (renewalMarginMs).
maxLateMs stayed at 18342.7 ms. That value can predate the first sample. The exact maximum between samples is unknown.
Job endings observed: 12890. Of the matched jobs, 0 ran at least as long as the shutdown grace period. Some may have started before the interval.
The monitor recorded no stalled or lockRenewalFailed events between samples. Check the original worker's error logs and Redis logs before ruling out a lost lock.
Periodic samples skipped while an earlier write was pending: 1.
Missing intermediate rows do not change the differences in cumulative counters. Downstream log loss is invisible here.

Counter changes
  probes                     +535600  timer probes completed
  blocksBelowMargin          +9  probes late by >= blockMs and < renewalMarginMs
  finished                   +12890  completed + failed job events
  skipped                    +1  rows not written: earlier write pending
  Other counters stayed unchanged. Use --json for all values.
```

Reverse those rows and the command exits with code 2.

```text
compare-summaries: rejected [order-or-reset]: observedMs decreased from record 1 to record 2. The rows are reversed or come from different monitor lifetimes (restart, redeploy or another worker).
```

## Check your own summaries

Use exactly two UTF-8 JSON objects, earlier first, one per line or together in an array. Keep the flat fields from `worker-delay.cumulative`. Do not use the preload example's shorter `worker-delay.main-window` rows. Limit the entire input to 65,536 bytes. Supply complete, trusted records and avoid repeated keys. JavaScript's JSON parser keeps the last value for a repeated key.

```sh
node examples/compare-summaries.mjs --same-monitor --json < two-rows.ndjson
```

Exit 0 means the comparison ran. Exit 2 rejects the arguments or rows. Exit 1 indicates a read or internal error. Logger metadata such as hostname, PID, timestamp and message stays out of the output. Keep the counters and timings private too.

## Interpret the interval

| Field | Meaning | Common misreading |
| --- | --- | --- |
| `observedMs` | Time since this monitor started, on a monotonic clock, rounded to 0.1 ms. | Process uptime or wall-clock time. |
| `maxLateMs` | Largest completed probe delay since the monitor started. | The current delay, or the worst delay in the latest minute. |
| `pendingLateMs` | Rounded lateness of the next probe. Always 0 on a final row. | A completed probe or proof that a rounded reading equal to the margin reached it. |
| `blocksBelowMargin` | Probes late by at least `blockMs` and less than `renewalMarginMs`. | Harmless. Callbacks can still be slow. |
| `blocksAtRisk` | Probes late by at least `renewalMarginMs` (lock duration minus renew time). | Lost locks. This is a timing heuristic. |
| `stalls` | `stalled` events received by this worker. | Stalls caused by this worker. The job can belong to another worker. |
| `renewalFailureCount` | Job IDs in `lockRenewalFailed` events, repeats included. | A failure rate, or proof that 0 means no lost lock. A thrown renewal error reaches the `error` listener instead. |
| `signalsNearDelay` / `signalsWithoutNearbyDelay` / `signalsIncomplete` | How each signal compared with the lookback window (lock duration plus stall interval). | Cause, or the absence of cause. |
| `finished` | `completed` plus `failed` events. | Successful jobs. |
| `overGrace` | Matched jobs that lasted at least the configured shutdown grace. | Jobs that started within the interval. |
| `skipped` / `writeErrors` | Rows the helper did not write because a write was still pending, or whose write failed. | All missing rows. Transport loss is invisible to the helper. |
| `final` | The monitor stopped. No later row can belong to this lifetime. | A row your logger received. Check `delivery` on the value returned by `finish()`. |

A delay pending when the first row was taken can finish inside this interval. The pending gauge itself stays out of the completed probe counts. An overdue timer can already affect the classification of a signal before the timer callback runs. The logger rounds to 0.1 ms, so a pending reading of 15,000 ms can fall on either side of a 15,000 ms margin.

A final row belongs second. On shutdown the monitor records a probe only if due. The helper samples `writeErrors` before the final write. Its returned `delivery` value distinguishes a resolved write, failure, timeout or a previous write still in progress. An accepted write can still be lost downstream.

The monitor counts each `stalled` or `lockRenewalFailed` event as one signal. An empty list of failed IDs still adds one signal. A thrown renewal error can reach the worker's `error` listener without adding any signal. A replacement can report a stall, so use the [incident checklist](../skills/node-worker-stalls/SKILL.md) to find the original worker and check its error logs for the same interval.

## Could a quiet parent miss a busy thread?

Yes. Run the following from the root of the checkout on a development machine. It deliberately spins one CPU for about 250 ms twice and needs no queue.

```sh
node examples/thread-probe.mjs
node examples/thread-probe.mjs --reverse
```

Each row samples timer lateness on two separate event loops. During the asynchronous wait, each loop can keep servicing timers. During the CPU cases, look for a pause on the loop doing the work. The other loop can look healthy. The two measurements overlap, but they do not start at exactly the same instant. CPU contention or scheduling can delay both.

A main-thread preload cannot measure a worker thread’s own timers. Put the monitor on the loop responsible for the action you are investigating. A slow processor thread alone does not establish a missed lock renewal on the parent. Check actual renewal and queue events before changing lock settings.
