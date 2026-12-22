# Why does a Yjs merge delay my Node health check?

If the worker holds a complete batch of small updates, try applying them to a fresh `Y.Doc` inside one transaction and encoding the result once. In this example, a local HTTP request waited **9 seconds** while we repeatedly merged an expanding buffer. It took **9 ms** with the transaction. Keeping deleted content changed the timing and the output size.

For a binary-only path, merge small groups and repeat on the outputs. Try a worker thread if the request still waits too long. A thread can keep the server responsive even when the handoff makes one merge slower.

## Run the comparison

Use a clean checkout of [v0.1.4](https://github.com/primitivesystemsdev/worker-delay/tree/v0.1.4), Node 22 or 24 and npm. From the repository root, run the following in a separate shell.

```sh
set -e
cd reproduce/merge-updates
test "$(npm prefix)" = "$(pwd -P)"
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm test --silent -- --backlog --json
```

The short run compares 160 and 1,000 edits. The second command adds a backlog of 4,096 and prints every measured trial. Allow a minute or two on one CPU. The install fetches Yjs 13.6.33 and two dependencies. The test uses a synthetic spreadsheet and listens only on an ephemeral loopback port. It runs without a database, Redis or a hosted service.

## What we measured

Eight simulated editors set, replace and delete formulas in separate cells on one sheet. Each strategy starts from the same complete sequence of V1 updates in memory. The output must load into a fresh document, match the expected cells and state vector, accept a later deletion and a new cell, then tolerate replays of an old edit and the whole snapshot. A state vector alone can miss a lost deletion.

Here are median milliseconds over five measured trials after one warmup per strategy on Node 24.20.0, Linux arm64, one CPU and 512 MiB. All five HTTP requests per row below were sent during the operation.

| 4,096 edits | Merge | Worst timer delay | HTTP response | Over 100 ms | Bytes out |
| --- | ---: | ---: | ---: | ---: | ---: |
| Merge each update into the previous result | 8,999 | 8,994 | 9,003 | 5/5 | 69,675 |
| One call to `Y.mergeUpdates` | 216 | 211 | 217 | 5/5 | 69,675 |
| One document transaction, default garbage collection | 8.9 | 4.0 | 9.2 | 0/5 | 34,319 |
| Same transaction with `gc: false` | 12.9 | 7.9 | 13.5 | 0/5 | 69,675 |
| Groups of up to 32, repeated to one result | 16.5 | 11.5 | 16.8 | 0/5 | 69,675 |
| Same groups, yield after 4 ms between calls | 17.9 | 4.0 | 14.2 | 0/5 | 69,675 |
| Same groups in a warm thread | 53.8 | 2.4 | 1.6 | 0/5 | 69,675 |

On Node 22.24.0 at 4,096 edits, the default transaction and the grouped merge also kept all five requests each below 100 ms. Their median response times were 11.5 and 16.1 ms.

At 160 edits on Node 24, the rolling merge took 17.7 ms and none of the five requests exceeded 100 ms. The grouped merge took 0.8 ms on the main thread and 1.5 ms in the worker. Check the backlog you actually see before adding a pool.

Treat the timings as observations from this setup. In an earlier harness with a different warmup, packed input and no HTTP probe, the rolling merge alone took 4.6 seconds on Node 24. The difference between the two setups is unresolved.

[The harness](check.mjs) rotates the strategy order. One thread makes a fresh `GET /health` request while the server starts the merge. `healthMsDuring` includes only requests the client finished sending before the merge ended. Check `during` for the number of overlapping probes. A null median means none overlapped. The example counts responses over 100 ms without aborting requests. Set a budget appropriate for your application.

The [monitor](../../index.mjs) checks a 5 ms timer from merge start until both the merge and request finish. The table reports the median of each trial’s worst delay beyond that timer's due time. A zero can mean the operation finished before the timer was due. The thread comparison includes copying updates and returning merged bytes. It excludes worker startup and contention from other documents.

## Before changing the worker

- Compare a transaction and a grouped merge on a complete, representative history. A single large snapshot and a small delta can behave very differently. A yield cannot interrupt one synchronous call.
- [Binary merging preserves deleted content](https://docs.yjs.dev/api/document-updates). A document can garbage-collect it. If older versions or undo matter, check those behaviors independently. Matching cells or byte counts cannot certify full history or identical bytes. Check event counts separately if listeners depend on observing individual transactions.
- Keep the source log through a trial. Write the candidate separately, replay later edits and compare the reader’s view. Replace only the exact prefix you processed after checking document identity and revision. If a check fails, keep the old reader and original log. Protect both copies as sensitive data.

The [Yjs issue discussion](https://github.com/yjs/yjs/issues/710) describes dividing a large merge and the maintainer's transaction alternative. This [workload](updates.mjs) checks both against the kind of [health check delay a drawing app reported](https://discuss.yjs.dev/t/handling-slow-mergeupdates-on-server/1105). It models small spreadsheet edits. It cannot establish production throughput, a missed queue lock or a safe storage policy for a drawing app.
