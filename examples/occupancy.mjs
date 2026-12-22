// In-process processor occupancy for ONE fixed-concurrency worker.
//
// Measure time with at least `concurrency` processor callbacks outstanding.
// Separately count entries, exits and callbacks spanning the whole window.
// This does not observe queue depth, lock or
// reservation state, CPU use, event-loop delay, ability to serve, throughput
// or other processes, and a high result is not proof of cause.
//
// Contract: create before the worker starts any job (it assumes zero
// outstanding callbacks at creation), and call enter() at the top of EVERY
// processor call with its end() in a finally block. No timers, listeners,
// patching, logging or job data. Updates are O(1); a query is
// O(intervals scanned), at most `maxIntervals`.

const MAX_CONCURRENCY = 1024;
const MAX_INTERVALS = 1 << 20;

export function createOccupancy({ concurrency, maxIntervals, now } = {}) {
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_CONCURRENCY
  )
    throw new RangeError(
      `concurrency must be an integer from 1 to ${MAX_CONCURRENCY}`,
    );
  if (
    !Number.isInteger(maxIntervals) ||
    maxIntervals < 1 ||
    maxIntervals > MAX_INTERVALS
  )
    throw new RangeError(
      `maxIntervals must be an integer from 1 to ${MAX_INTERVALS}`,
    );
  if (typeof now !== "function")
    throw new TypeError("now must be a function returning monotonic ms");
  const origin = now();
  if (typeof origin !== "number" || !Number.isFinite(origin))
    throw new RangeError("now() must return a finite number of ms");

  // Closed full intervals as [start, end] pairs, oldest at `head`.
  const ring = new Float64Array(maxIntervals * 2);
  let head = 0;
  let size = 0;
  let last = origin; // latest accepted clock reading
  let knownFrom = origin; // nothing before this is claimed; Infinity = suspect
  let outstanding = 0;
  let fullSince = NaN; // start of the open full interval
  const faults = { clock: 0, overCapacity: 0, repeatedEnd: 0 };

  // Never throws. A bad or backward reading is clamped, and all history up to
  // the next good reading becomes unknown, since transition times are lost.
  function read() {
    let t;
    try {
      t = now();
    } catch {
      t = NaN;
    }
    if (typeof t === "number" && t >= last && t < Infinity) {
      if (knownFrom === Infinity) knownFrom = t;
      return (last = t);
    }
    faults.clock++;
    knownFrom = Infinity;
    return last;
  }

  function close(start, end) {
    if (!(end > start)) return;
    if (size === maxIntervals) {
      const evictedEnd = ring[head * 2 + 1];
      if (evictedEnd > knownFrom) knownFrom = evictedEnd;
      head = (head + 1) % maxIntervals;
      size--;
    }
    const i = ((head + size) % maxIntervals) * 2;
    ring[i] = start;
    ring[i + 1] = end;
    size++;
  }

  // Track actual processor entries independently of queue events and the
  // bounded timing history. Only a single reader should roll the window.
  let window = { openAtStart: 0, entered: 0, exited: 0, carried: 0 };
  function takeActivity() {
    const report = { ...window, openAtEnd: outstanding };
    window = {
      openAtStart: outstanding,
      entered: 0,
      exited: 0,
      carried: outstanding,
    };
    return report;
  }

  function enter() {
    const t = read();
    const startedIn = window;
    window.entered++;
    outstanding++;
    if (outstanding === concurrency) fullSince = t;
    else if (outstanding > concurrency) faults.overCapacity++;
    let open = true;
    return function end() {
      if (!open) {
        faults.repeatedEnd++;
        return;
      }
      open = false;
      const t = read();
      if (outstanding === concurrency) {
        close(fullSince, t);
        fullSince = NaN;
      }
      window.exited++;
      if (startedIn !== window) window.carried--;
      outstanding--;
    };
  }

  function measure(from, to, windowMs) {
    const lo = from > knownFrom ? from : knownFrom;
    let fullMs = 0;
    let coveredMs = 0;
    if (lo < to) {
      coveredMs = to - lo;
      if (outstanding >= concurrency) fullMs += to - Math.max(fullSince, lo);
      for (let k = size - 1; k >= 0; k--) {
        const i = ((head + k) % maxIntervals) * 2;
        const end = ring[i + 1];
        if (end <= lo) break;
        fullMs += Math.min(end, to) - Math.max(ring[i], lo);
      }
      coveredMs = Math.min(windowMs, coveredMs);
      fullMs = Math.min(coveredMs, fullMs); // floating point rounding
    }
    return {
      valid: true,
      windowMs,
      fullMs,
      coveredMs,
      unknownMs: Math.max(0, windowMs - coveredMs),
      outstanding,
      concurrency,
      faults: { ...faults },
    };
  }

  function invalid(reason) {
    return {
      valid: false,
      reason,
      windowMs: NaN,
      fullMs: NaN,
      coveredMs: NaN,
      unknownMs: NaN,
      outstanding,
      concurrency,
      faults: { ...faults },
    };
  }

  // Window [now - ms, now]. Call before enter() to exclude the caller.
  function lookback(ms) {
    if (typeof ms !== "number" || !(ms >= 0) || ms === Infinity)
      return invalid("lookback must be a finite non-negative number");
    const to = read();
    return measure(to - ms, to, ms);
  }

  // Window [start, now], `start` on the same clock as `now`. Avoids the
  // drift of computing a lookback from a separate clock reading.
  function since(start) {
    if (typeof start !== "number" || !Number.isFinite(start))
      return invalid("start must be a finite number");
    const to = read();
    if (start > to) return invalid("start is after now");
    if (!Number.isFinite(to - start))
      return invalid("interval exceeds numeric range");
    return measure(start, to, to - start);
  }

  return { enter, lookback, since, takeActivity };
}
