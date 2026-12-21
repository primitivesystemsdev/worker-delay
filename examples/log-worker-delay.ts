import { createMonitor, type MonitorOptions, type Snapshot, type WorkerLike } from "@primitivesystemsdev/worker-delay";

// Fixed fields only. Counts and maxima cover this worker since attachment.
// A nearby delay cannot identify the affected worker or prove why a lock was lost.
function summary(s: Snapshot, skipped: number, writeErrors: number) {
  const counts = s.delay.atOrAbove;
  return {
    event: "worker-delay.cumulative",
    final: !s.running,
    observedMs: s.observedMs,
    probes: s.delay.probes,
    finished: s.jobs.finished,
    overGrace: s.jobs.overShutdownGrace,
    maxLateMs: s.delay.maxLateMs,
    pendingLateMs: s.delay.pendingLateMs,
    blockMs: s.thresholdsMs.block,
    renewalMarginMs: s.thresholdsMs.lockAtRisk,
    // Delays from blockMs up to (excluding) the margin can still slow callbacks.
    blocksBelowMargin: counts.block - counts.lockAtRisk,
    blocksAtRisk: counts.lockAtRisk,
    stalls: s.signals.stalled,
    renewalFailureCount: s.signals.lockRenewalFailed, // Count, including repeats.
    signalsNearDelay: s.signals.overlap.observed,
    signalsWithoutNearbyDelay: s.signals.overlap.absent,
    signalsIncomplete: s.signals.overlap.incomplete,
    skipped, writeErrors,
  };
}

// Attach before worker.run(), outside request context. Keep the worker's
// existing error handling. Return the logger's promise to bound pending writes.
// Await finish() before flushing your logger. A "returned" status only means
// the write call resolved. A timed-out write may still be running.
export function logWorkerDelay(
  worker: WorkerLike,
  write: (row: ReturnType<typeof summary>) => unknown,
  options: { enabled?: boolean; monitor?: MonitorOptions } = {},
) {
  if (options.enabled !== true) return async () => undefined;
  const monitor = createMonitor(options.monitor);
  try { monitor.attach(worker); }
  catch (error) { monitor.stop(); throw error; }

  let skipped = 0, writeErrors = 0;
  let pending: ReturnType<typeof send> | undefined;
  async function send(row: ReturnType<typeof summary>) {
    try { await write(row); return "returned" as const; }
    catch { writeErrors++; return "failed" as const; }
  }

  const timer = setInterval(() => {
    if (pending) { skipped++; return; }
    pending = send(summary(monitor.snapshot(), skipped, writeErrors))
      .finally(() => { pending = undefined; });
  }, 60_000);
  timer.unref();

  async function finish() {
    clearInterval(timer);
    const last = monitor.stop();
    // Share one shutdown budget. A stuck write cannot be cancelled, so never
    // queue behind it. Always return the final observation, even if unsent.
    let timeout: NodeJS.Timeout | undefined;
    const budget = new Promise<"timeout">(resolve => {
      timeout = setTimeout(() => resolve("timeout"), 250);
    });
    try {
      if (pending) await Promise.race([pending, budget]);
      const row = summary(last, skipped, writeErrors);
      const delivery = pending ? "busy" : await Promise.race([send(row), budget]);
      return { ...row, delivery };
    } finally { clearTimeout(timeout); }
  }
  let done: ReturnType<typeof finish> | undefined;
  return () => done ??= finish();
}
