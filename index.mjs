// worker-delay: observe main-thread timer delay in an existing Node worker
// and relate it to lock, stall and shutdown thresholds.
//
// Zero dependencies. Never reads job payloads, ids, names or errors, never
// opens connections, never writes to the console and keeps no identifiers.
// All times are milliseconds, relative to monitor start unless noted.

import { performance } from "node:perf_hooks";

export const SCHEMA = "worker-delay/1";

const DEFAULTS = Object.freeze({
  lockDurationMs: 30_000, // BullMQ Worker default lockDuration
  stalledIntervalMs: 30_000, // BullMQ Worker default stalledInterval
  shutdownGraceMs: 30_000, // example only, check your supervisor
  blockThresholdMs: 100,
  probeIntervalMs: 20,
  windowMs: 10_000,
  maxWindows: 360,
  maxBlocks: 500,
  maxSignals: 500,
  minObservationMs: 60_000,
  minJobs: 10,
});
const OPTIONS = new Set([...Object.keys(DEFAULTS), "lockRenewTimeMs"]);
const INTEGERS = new Set(["maxWindows", "maxBlocks", "maxSignals", "minJobs"]);
const BOUNDS_MS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000];
const EVENTS = ["active", "completed", "failed", "stalled", "lockRenewalFailed", "locksRenewed"];

const round = (n) => Math.round(n * 10) / 10;
const isRef = (v) => (typeof v === "object" && v !== null) || typeof v === "function";

function check(key, value) {
  if (typeof value !== "number" || Number.isNaN(value))
    throw new TypeError(`${key} must be a number`);
  if (!Number.isFinite(value) || value <= 0)
    throw new RangeError(`${key} must be a positive finite number`);
  if (INTEGERS.has(key) && !Number.isSafeInteger(value))
    throw new RangeError(`${key} must be a positive integer`);
  if ((key.startsWith("max") && value > 10_000) || value > 2_147_483_647)
    throw new RangeError("setting exceeds supported size");
  if (key === "probeIntervalMs" && !Number.isInteger(value))
    throw new RangeError("probeIntervalMs must be an integer");
  if (key === "probeIntervalMs" && value > 60_000)
    throw new RangeError("probeIntervalMs must be at most 60000");
}

function resolveConfig(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("options must be an object");
  for (const key of Object.keys(options)) {
    if (!OPTIONS.has(key)) throw new TypeError("Unknown monitor option");
  }
  const config = {};
  const defaulted = [];
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    if (options[key] === undefined) {
      config[key] = fallback;
      defaulted.push(key);
    } else {
      check(key, options[key]);
      config[key] = options[key];
    }
  }
  if (options.lockRenewTimeMs === undefined) {
    config.lockRenewTimeMs = config.lockDurationMs / 2; // BullMQ default
    defaulted.push("lockRenewTimeMs");
  } else {
    check("lockRenewTimeMs", options.lockRenewTimeMs);
    config.lockRenewTimeMs = options.lockRenewTimeMs;
  }
  if (config.lockRenewTimeMs >= config.lockDurationMs) {
    throw new RangeError("lockRenewTimeMs must be less than lockDurationMs");
  }
  if (config.windowMs < config.probeIntervalMs) {
    throw new RangeError("windowMs must be at least probeIntervalMs");
  }
  return { config, defaulted };
}

function push(list, item, max) {
  list.push(item);
  if (list.length > max) {
    list.shift();
    return 1;
  }
  return 0;
}

export function createMonitor(options = {}) {
  const { config, defaulted } = resolveConfig(options);
  const atRiskMs = config.lockDurationMs - config.lockRenewTimeMs;
  const thresholds = {
    block: Math.min(config.blockThresholdMs, atRiskMs),
    lockAtRisk: atRiskMs,
    lockExpired: config.lockDurationMs,
    shutdownGrace: config.shutdownGraceMs,
  };

  const t0 = performance.now();
  const eluStart = performance.eventLoopUtilization();
  let eluPrev = eluStart;
  let eluEnd = null;
  let stoppedAt = null;
  let running = true;

  const delay = { probes: 0, sum: 0, max: 0, counts: new Array(BOUNDS_MS.length + 1).fill(0) };
  const over = { block: 0, lockAtRisk: 0, lockExpired: 0, shutdownGrace: 0 };
  const windows = [];
  const blocks = [];
  const signals = [];
  const dropped = { windows: 0, blocks: 0, signals: 0 };
  const signalCounts = { stalled: 0, lockRenewalFailed: 0, renewalBatches: 0 };
  const lookbackMs = config.lockDurationMs + config.stalledIntervalMs;
  const overlap = { observed: 0, absent: 0, incomplete: 0 };
  let lastRisk = -Infinity;
  let jobEvent = false;
  const jobs = {
    started: 0,
    finished: 0,
    unmatchedEnds: 0,
    unpairedStarts: 0,
    durations: 0,
    sumDurationMs: 0,
    maxDurationMs: 0,
    overShutdownGrace: 0,
  };
  const starts = new WeakMap(); // job object -> start time; holds no identifiers
  let target = null;
  let handlers = null;
  let attachedEver = false;
  let win = { start: t0, probes: 0, sum: 0, max: 0, jobEvent: false };

  const closeWindow = (t) => {
    const current = performance.eventLoopUtilization();
    const { utilization } = performance.eventLoopUtilization(current, eluPrev);
    eluPrev = current;
    dropped.windows += push(
      windows,
      {
        startMs: round(win.start - t0),
        durationMs: round(t - win.start),
        probes: win.probes,
        maxLateMs: round(win.max),
        meanLateMs: win.probes ? round(win.sum / win.probes) : 0,
        utilization: Math.round(utilization * 1000) / 1000,
        jobEvent: target ? win.jobEvent : null,
      },
      config.maxWindows,
    );
    win = { start: t, probes: 0, sum: 0, max: 0, jobEvent: false };
  };

  const record = (late, t) => {
    delay.probes++;
    delay.sum += late;
    if (late > delay.max) delay.max = late;
    let i = BOUNDS_MS.findIndex((bound) => late <= bound);
    if (i === -1) i = BOUNDS_MS.length;
    delay.counts[i]++;
    win.probes++;
    win.sum += late;
    if (late > win.max) win.max = late;
    if (late >= thresholds.block) {
      over.block++;
      dropped.blocks += push(
        blocks,
        { endMs: round(t - t0), lateMs: round(late), jobEvent: target ? jobEvent : null },
        config.maxBlocks,
      );
    }
    jobEvent = false;
    if (late >= thresholds.lockAtRisk) {
      over.lockAtRisk++;
      lastRisk = t;
    }
    if (late >= thresholds.lockExpired) over.lockExpired++;
    if (late >= thresholds.shutdownGrace) over.shutdownGrace++;
  };

  let expected = t0 + config.probeIntervalMs;
  let timer;
  const schedule = () => {
    timer = setTimeout(tick, config.probeIntervalMs);
    timer.unref(); // never keeps the process alive
  };
  function tick() {
    if (!running) return;
    const t = performance.now();
    record(Math.max(0, t - expected), t);
    if (t - win.start >= config.windowMs) closeWindow(t);
    expected = t + config.probeIntervalMs;
    schedule();
  }
  schedule();

  const end = (job) => {
    if (!running) return;
    jobs.finished++;
    win.jobEvent = jobEvent = true;
    if (isRef(job) && starts.has(job)) {
      const d = performance.now() - starts.get(job);
      starts.delete(job);
      jobs.unpairedStarts--;
      jobs.durations++;
      jobs.sumDurationMs += d;
      if (d > jobs.maxDurationMs) jobs.maxDurationMs = d;
      if (d >= config.shutdownGraceMs) jobs.overShutdownGrace++;
    } else {
      jobs.unmatchedEnds++;
    }
  };
  const signal = (kind, count) => {
    if (!running) return;
    const now = performance.now();
    // A signal may arrive before an overdue timer runs. Classify here, never
    // against a later delay or one that has fallen out of the retained list.
    const pending = now - expected >= thresholds.lockAtRisk;
    // Preserve earlier context even when a stall takes several checks to surface.
    // A pending overdue probe is already at risk at the signal, regardless of its final delay.
    const lastRiskAgeMs = pending ? 0 : Number.isFinite(lastRisk) ? round(now - lastRisk) : null;
    const evidence =
      pending || now - lastRisk <= lookbackMs
        ? "observed"
        : now - t0 < lookbackMs
          ? "incomplete"
          : "absent";
    overlap[evidence]++;
    signalCounts[kind] += count;
    dropped.signals += push(
      signals,
      { atMs: round(now - t0), kind, count, evidence, lastRiskAgeMs },
      config.maxSignals,
    );
  };

  function detach() {
    if (!target) return;
    const off = typeof target.off === "function" ? "off" : "removeListener";
    for (const name of EVENTS) target[off](name, handlers[name]);
    target = null;
    handlers = null;
  }

  // Listens to BullMQ Worker events with their documented signatures.
  // Deliberately adds no "error" listener: that would change how unhandled
  // worker errors behave.
  function attach(worker) {
    if (!running) throw new Error("monitor is stopped");
    if (target) throw new Error("monitor is already attached");
    if (attachedEver) throw new Error("Use a fresh monitor per worker");
    if (!worker || typeof worker.on !== "function")
      throw new TypeError("worker must be an EventEmitter");
    if (typeof worker.off !== "function" && typeof worker.removeListener !== "function") {
      throw new TypeError("worker must support off or removeListener");
    }
    handlers = {
      active: (job) => {
        if (!running) return;
        jobs.started++;
        jobs.unpairedStarts++;
        win.jobEvent = jobEvent = true;
        if (isRef(job)) starts.set(job, performance.now());
      },
      completed: (job) => end(job),
      failed: (job) => end(job),
      stalled: () => signal("stalled", 1),
      locksRenewed: () => {
        if (running) signalCounts.renewalBatches++;
      },
      lockRenewalFailed: (ids) => signal("lockRenewalFailed", Array.isArray(ids) ? ids.length : 1),
    };
    target = worker;
    try {
      for (const name of EVENTS) worker.on(name, handlers[name]);
      attachedEver = true;
    } catch (error) {
      detach();
      throw error;
    }
    return detach;
  }

  function stop() {
    if (running) {
      const t = performance.now();
      running = false;
      clearTimeout(timer);
      // A cleared Node timer can retain the AsyncLocalStorage context that
      // created it. A caller can keep this monitor to read its final report.
      timer = undefined;
      // A synchronous processor may call stop before Node dispatches an
      // overdue probe. Its lateness is already at least this large.
      if (t >= expected) record(t - expected, t);
      if (win.probes > 0) closeWindow(t);
      eluEnd = performance.eventLoopUtilization();
      stoppedAt = t;
      detach();
    }
    return snapshot();
  }

  function snapshot() {
    const endTime = running ? performance.now() : stoppedAt;
    const pendingLateMs = running ? Math.max(0, endTime - expected) : 0;
    const eluNow = running ? performance.eventLoopUtilization() : eluEnd;
    const util = (active) => {
      let ms = 0;
      let busy = 0;
      for (const w of windows) {
        if (w.jobEvent !== active) continue;
        ms += w.durationMs;
        busy += w.utilization * w.durationMs;
      }
      return ms > 0 ? Math.round((busy / ms) * 1000) / 1000 : null;
    };
    const state = {
      schema: SCHEMA,
      running,
      observedMs: round(endTime - t0),
      units: { time: "ms", utilization: "fraction of wall time the event loop was busy, 0..1" },
      config: { ...config, defaulted: [...defaulted] },
      thresholdsMs: { ...thresholds },
      delay: {
        probes: delay.probes,
        pendingLateMs: round(pendingLateMs),
        maxLateMs: round(delay.max),
        meanLateMs: delay.probes ? round(delay.sum / delay.probes) : 0,
        atOrAbove: { ...over },
        histogram: { boundsMs: [...BOUNDS_MS], counts: [...delay.counts] },
      },
      utilization: {
        overall:
          Math.round(performance.eventLoopUtilization(eluNow, eluStart).utilization * 1000) / 1000,
        windowsWithJobEvents: util(true),
        windowsWithoutJobEvents: util(false),
      },
      windows: windows.map((w) => ({ ...w })),
      blocks: blocks.map((b) => ({ ...b })),
      dropped: { ...dropped },
      jobs: {
        attached: attachedEver,
        started: jobs.started,
        finished: jobs.finished,
        unmatchedEnds: jobs.unmatchedEnds,
        unpairedStarts: jobs.unpairedStarts,
        matched: jobs.durations,
        maxDurationMs: round(jobs.maxDurationMs),
        meanDurationMs: jobs.durations ? round(jobs.sumDurationMs / jobs.durations) : null,
        overShutdownGrace: jobs.overShutdownGrace,
      },
      signals: {
        ...signalCounts,
        lookbackMs,
        overlap: { ...overlap },
        events: signals.map((s) => ({ ...s })),
      },
    };
    state.findings = analyze(state, config, pendingLateMs);
    state.caveats = [...CAVEATS];
    return state;
  }

  return { attach, stop, snapshot };
}

const CAVEATS = Object.freeze([
  "Observe on the worker thread responsible for renewing locks. A timer measures this event loop only.",
  "A late probe measures lateness after its deadline. It cannot distinguish JavaScript, synchronous I/O, garbage collection, or host pauses.",
  "The lock comparison is a timing heuristic. Polling, renewal timing and network delays vary. Check your worker configuration and Redis health.",
  "A stalled event can describe another process. Count renewal batches separately from failed lock IDs. Some versions omit these signals.",
  "Job events are sparse. An unpaired start can mean delayed, retried, still running or missing an end event. It is not a queue depth.",
  "The report cannot establish exactly-once delivery. Verify committed effects at their destination.",
  "Check config.defaulted against your actual worker and platform limits.",
]);

function analyze(st, config, pendingLateMs) {
  const out = [];
  const add = (level, code, message, action, evidence = {}) =>
    out.push({ level, code, message, action, evidence });
  const caveat = (code, message, action) => add("caveat", code, message, action);
  const t = st.thresholdsMs;
  const a = st.delay.atOrAbove;
  const { jobs, signals } = st;
  const short = st.observedMs < config.minObservationMs;
  const review =
    "Correlate worker CPU, garbage collection, host scheduling and Redis latency. For confirmed CPU blocking, compare yielding between chunks, a bounded thread pool and a sandboxed processor.";
  const verify =
    "Compare worker restarts, Redis connectivity and latency, renewal settings, and logs from every worker on the queue.";

  if (short)
    caveat(
      "short-sample",
      "The observation was shorter than the configured minimum.",
      "Include the busiest part of a representative workload.",
    );
  if (!jobs.attached)
    caveat(
      "not-attached",
      "No worker was attached. Only timer and utilization observations are available.",
      "Call attach before the worker starts.",
    );
  else if (!jobs.started)
    caveat(
      "no-jobs-observed",
      "No job starts were observed.",
      "Observe the worker under representative load.",
    );
  else if (jobs.matched < config.minJobs)
    caveat(
      "few-jobs",
      "Too few starts had matching completion or failure events to generalize.",
      "Inspect the matched sample and observe more work.",
    );
  if (jobs.unmatchedEnds)
    caveat(
      "unmatched-job-ends",
      "Some completion or failure events had no corresponding start.",
      "Check whether observation started mid-job.",
    );
  if (jobs.unpairedStarts)
    caveat(
      "unpaired-starts",
      "Some starts lack a matching end. Duration comparisons exclude them.",
      "Check for ongoing jobs, lost locks, retry delays or interrupted work.",
    );
  if (Object.values(st.dropped).some(Boolean))
    add(
      "caveat",
      "storage-truncated",
      "Some windows, delays or signal records were discarded. The counters still cover the entire observation.",
      "Use a shorter observation or larger retention settings to see more history.",
      { ...st.dropped },
    );
  if (pendingLateMs >= t.block)
    add(
      "caveat",
      "pending-probe",
      pendingLateMs >= t.lockAtRisk
        ? "An overdue timer has already reached the renewal margin. Its final delay is still unknown."
        : "A timer is already overdue. Its final delay is still unknown.",
      "Take another snapshot when the loop has resumed, or call stop.",
      { pendingLateMs: st.delay.pendingLateMs },
    );
  if (config.probeIntervalMs >= t.lockAtRisk)
    caveat(
      "coarse-probe",
      "The probe interval is as long as the configured renewal margin or longer.",
      "Use a shorter probe interval to reduce gaps.",
    );

  if (a.lockAtRisk) {
    const full = a.lockExpired > 0;
    const thresholdMs = full ? t.lockExpired : t.lockAtRisk;
    const count = full ? a.lockExpired : a.lockAtRisk;
    add(
      "warn",
      full ? "delay-exceeded-lock-duration" : "delay-may-expire-locks",
      full
        ? "A local delay reached the full lock duration. A lock held throughout that interval could have expired."
        : "A local delay reached the configured lock duration minus renewal time. Renewal timing determines whether a lock was affected.",
      review,
      { count, thresholdMs, maxLateMs: st.delay.maxLateMs },
    );
  } else if (a.block && pendingLateMs < t.lockAtRisk)
    add(
      "info",
      "delays-below-lock-risk",
      "Completed probes stayed below the configured renewal margin. Other delays can still affect a lock.",
      "Check the queue and host if callbacks were slow.",
      { count: a.block, thresholdMs: t.lockAtRisk, maxLateMs: st.delay.maxLateMs },
    );
  else if (!short && st.delay.probes && pendingLateMs < t.block)
    add(
      "info",
      "no-long-delays",
      "No recorded delay reached the configured block threshold in this sample.",
      "Keep the current design if representative throughput, latency and recovery are satisfactory.",
      { thresholdMs: t.block, maxLateMs: st.delay.maxLateMs },
    );

  if (a.shutdownGrace)
    add(
      "warn",
      "delay-exceeded-shutdown-grace",
      "A delay lasted at least as long as the configured shutdown grace period. It could have delayed signal handling.",
      review,
      { count: a.shutdownGrace, thresholdMs: t.shutdownGrace },
    );
  if (jobs.overShutdownGrace)
    add(
      "warn",
      "jobs-exceeded-shutdown-grace",
      "Some matched jobs lasted longer than or exactly as long as the shutdown grace period. A shutdown near the start could interrupt them.",
      "Measure drain time around worker.close(). Rehearse restart after a partial write and make completion idempotent.",
      {
        count: jobs.overShutdownGrace,
        matched: jobs.matched,
        thresholdMs: t.shutdownGrace,
        maxDurationMs: jobs.maxDurationMs,
      },
    );

  const { observed, absent, incomplete } = signals.overlap;
  if (observed)
    add(
      "warn",
      "signals-with-local-delay",
      `When a stall or renewal failure arrived, a local timer had reached the renewal margin. Its callback was still pending or ran in the preceding ${signals.lookbackMs} ms. This does not prove the cause or identify the affected worker.`,
      review,
      { signals: observed, thresholdMs: t.lockAtRisk, lookbackMs: signals.lookbackMs },
    );
  if (absent)
    add(
      "warn",
      "signals-without-local-delay",
      "For some signals, no delay reaching the renewal margin was observed within the lookback window. Earlier delays can still matter.",
      "A stall can take multiple checks to surface. Inspect lastRiskAgeMs and earlier blocks. " + verify,
      { signals: absent, thresholdMs: t.lockAtRisk, lookbackMs: signals.lookbackMs },
    );
  if (incomplete)
    add(
      "caveat",
      "signals-incomplete-history",
      "Some signals arrived before a full lookback window and had no observed matching delay. A prior delay could have been missed.",
      verify,
      { signals: incomplete, lookbackMs: signals.lookbackMs },
    );
  return out;
}
