// Deterministic tests: pure function calls, no timers, files, network or subprocesses.
// Run: node --test examples/compare-summaries.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { run, MAX_INPUT_BYTES } from "./compare-summaries.mjs";

// One hour after attach, default 30 s lock / 15 s renew settings, one earlier
// 18.3 s pause and two stalls. Shaped like summary() in log-worker-delay.ts.
const A = Object.freeze({
  event: "worker-delay.cumulative", final: false,
  observedMs: 3600012.4, probes: 178512, finished: 4210, overGrace: 0,
  maxLateMs: 18342.7, pendingLateMs: 0, blockMs: 100, renewalMarginMs: 15000,
  blocksBelowMargin: 37, blocksAtRisk: 1, stalls: 2, renewalFailureCount: 0,
  signalsNearDelay: 2, signalsWithoutNearbyDelay: 0, signalsIncomplete: 0,
  skipped: 0, writeErrors: 0,
});
// Three hours later, same lifetime: a quiet worker still reporting the old maximum.
const STALE = Object.freeze({
  ...A, observedMs: 14400031.9, probes: 714112, finished: 17100,
  blocksBelowMargin: 46, skipped: 1,
});
// pino-style envelope fields that must be ignored and never printed.
const ENVELOPE = { level: 30, time: 1766300000000, pid: 4242, hostname: "SECRET-host", msg: "SECRET-msg" };

const SAME = ["--same-monitor"];
const lines = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const noLeak = (res) => {
  assert.ok(!res.stdout.includes("SECRET"), "stdout leaked input");
  assert.ok(!res.stderr.includes("SECRET"), "stderr leaked input");
};
const rejected = (res, code) => {
  assert.equal(res.code, 2);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, new RegExp(`^compare-summaries: rejected \\[${code}\\]: `));
  noLeak(res);
};
const json = (input) => {
  const res = run([...SAME, "--json"], input);
  assert.equal(res.code, 0, res.stderr);
  return JSON.parse(res.stdout);
};

test("stale maximum: unchanged maxLateMs is reported as possibly old, not current", () => {
  const res = run(SAME, lines({ ...ENVELOPE, ...A }, { ...ENVELOPE, ...STALE }));
  assert.equal(res.code, 0, res.stderr);
  noLeak(res);
  assert.match(res.stdout, /both rows came from one monitor/);
  assert.match(res.stdout, /Monitor interval 10800019.5 ms/);
  assert.match(res.stdout, /maxLateMs stayed at 18342.7 ms.*predate the first sample/);
  assert.match(res.stdout, /9 of 535600 probes .* None reached 15000 ms/);
  assert.match(res.stdout, /Periodic samples skipped .*: 1/);
  assert.ok(!/\b4242\b/.test(res.stdout), "logger pid echoed");
  const r = json(lines(A, STALE));
  assert.equal(r.newMaximum, false);
  assert.deepEqual(r.deltas, {
    probes: 535600, blocksBelowMargin: 9, blocksAtRisk: 0, finished: 12890, overGrace: 0,
    stalls: 0, renewalFailureCount: 0, signalsNearDelay: 0, signalsWithoutNearbyDelay: 0,
    signalsIncomplete: 0, skipped: 1, writeErrors: 0,
  });
});

test("a quiet interval describes recorded events and points to the original worker's errors", () => {
  const input = lines(A, STALE);
  const message = json(input).signals[1];
  assert.match(message, /The monitor recorded no stalled or lockRenewalFailed events between samples/);
  assert.match(message, /original worker's error logs and Redis logs/);
  assert.ok(run(SAME, input).stdout.includes(message));

  // An empty lockRenewalFailed array adds one signal but no failed IDs.
  const event = json(lines(A, { ...STALE, signalsWithoutNearbyDelay: 1 }));
  assert.equal(event.deltas.renewalFailureCount, 0);
  assert.match(event.signals[1], /Of 1 signal/);
});

test("new maximum and signals in the interval are reported without causal claims", () => {
  const B = { ...A, observedMs: 3660013.1, probes: 181373, finished: 4281, maxLateMs: 21877.3,
    blocksBelowMargin: 39, blocksAtRisk: 2, stalls: 3, renewalFailureCount: 1, signalsNearDelay: 4 };
  const r = json(lines(A, B));
  assert.equal(r.newMaximum, true);
  assert.equal(r.intervalMs, 60000.7);
  assert.match(r.delays[0], /at least 15000 ms late: 1.*Another 2/);
  assert.match(r.delays[1], /raised maxLateMs from 18342.7 to 21877.3/);
  assert.match(r.signals[1], /does not show cause/);
  assert.match(r.signals[1], /another worker/);
  const text = run(SAME, lines(A, B)).stdout;
  assert.ok(!/lost (a|the) lock|caused by|uptime of/i.test(text.replace(/Whether any lock was lost/, "")));
});

test("pending delay at record 2 may affect signals but is outside probe counts", () => {
  const B = { ...A, observedMs: 3660020, probes: 180712, finished: 4250, pendingLateMs: 16020.5 };
  const r = json(lines(A, B));
  assert.equal(r.pending.length, 1);
  assert.match(r.pending[0], /16020.5 ms overdue, at or past renewalMarginMs\. .*outside the probe counts/);
});

test("pending delay at record 1 is attributed to the interval", () => {
  const A2 = { ...A, pendingLateMs: 420.3 };
  const B = { ...A, observedMs: 3660013.1, probes: 181000, blocksBelowMargin: 38 };
  const r = json(lines(A2, B));
  assert.match(r.pending[0], /At record 1 a probe was already 420.3 ms overdue/);
});

test("final record 2 with an undelivered status is accepted and labelled", () => {
  const B = { ...A, final: true, delivery: "timeout", observedMs: 3612000, probes: 179100 };
  const r = json(lines(A, B));
  assert.equal(r.record2, "a final row");
  assert.ok(r.pending.some((s) => s.includes("no later row can belong")));
  assert.ok(r.pending.some((s) => s.includes('delivery "timeout"')));
});

test("dropped rows: skipped and writeErrors deltas are explained", () => {
  const B = { ...STALE, skipped: 3, writeErrors: 2 };
  const r = json(lines(A, B));
  assert.match(r.logging[0], /skipped .*: 3/);
  assert.match(r.logging[1], /Write failures observed .*: 2/);
  assert.match(r.logging[2], /do not change the differences/);
});

test("JSON array input and identical duplicate rows", () => {
  const r = json(JSON.stringify([A, A]));
  assert.equal(r.intervalMs, 0);
  assert.ok(Object.values(r.deltas).every((v) => v === 0));
});

test("the same-monitor assertion is required before input is parsed", () => {
  rejected(run([], lines(A, STALE)), "assumption-required");
  rejected(run(["--json"], "SECRET garbage"), "assumption-required");
});

test("arguments: paths and unknown flags are refused without echo", () => {
  rejected(run([...SAME, "/SECRET/etc/passwd"], lines(A, STALE)), "bad-argument");
  rejected(run(["--file=SECRET"], lines(A, STALE)), "bad-argument");
  const help = run(["--help"], "");
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--same-monitor/);
});

test("resets, restarts and reversed order are rejected", () => {
  const restarted = { ...A, observedMs: 120000.3, probes: 5990, finished: 140, maxLateMs: 35.2,
    blocksBelowMargin: 0, blocksAtRisk: 0, stalls: 0, signalsNearDelay: 0 };
  rejected(run(SAME, lines(A, restarted)), "order-or-reset");
  rejected(run(SAME, lines(STALE, A)), "order-or-reset");
  // Longer-lived replacement whose stall counter is lower.
  rejected(run(SAME, lines(A, { ...STALE, stalls: 0, signalsNearDelay: 0 })), "order-or-reset");
  const res = run(SAME, lines(A, { ...STALE, writeErrors: 0, skipped: 0, finished: 4000 }));
  rejected(res, "order-or-reset");
  assert.match(res.stderr, /finished decreased/);
  assert.ok(!/4000|4210/.test(res.stderr), "values echoed");
});

test("documented limitation: a restart whose counters all happen to be larger is accepted", () => {
  // Nothing in the row can tell this apart from one lifetime. The flag is the user's claim.
  const r = json(lines(A, { ...STALE, maxLateMs: 18342.7 }));
  assert.match(r.unknowable[0], /Whether both rows came from one monitor/);
});

test("incompatible pairs: thresholds, first final, impossible probe counts and maxima", () => {
  rejected(run(SAME, lines(A, { ...STALE, renewalMarginMs: 1000 })), "config-differs");
  rejected(run(SAME, lines(A, { ...STALE, blockMs: 50 })), "config-differs");
  rejected(run(SAME, lines({ ...A, final: true }, STALE)), "first-is-final");
  rejected(run(SAME, lines(A, { ...A, observedMs: 3600112.4, probes: A.probes + 1, maxLateMs: 20000, blocksAtRisk: 2 })), "inconsistent-pair");
  rejected(run(SAME, lines(A, { ...STALE, maxLateMs: 20000 })), "inconsistent-pair");
  rejected(run(SAME, lines(A, { ...STALE, overGrace: 5, finished: 4212 })), "inconsistent-pair");
});

test("invalid values are rejected without printing them", () => {
  const bad = [
    { probes: "SECRET-1" }, { probes: -1 }, { probes: 1.5 }, { probes: 2 ** 53 },
    { maxLateMs: "18342.7" }, { maxLateMs: 18342.71 }, { observedMs: null },
    { blockMs: 0 }, { final: "false" }, { event: "SECRET-event" },
    { blocksAtRisk: 999999 }, { pendingLateMs: -0.1 },
  ];
  for (const patch of bad) {
    const res = run(SAME, lines({ ...A, ...patch }, STALE));
    assert.equal(res.code, 2, JSON.stringify(patch));
    noLeak(res);
    // Rejection messages are fixed text: no input number of 3+ digits can appear.
    assert.ok(!/\d{3,}/.test(res.stderr), `value echoed for ${Object.keys(patch)[0]}`);
  }
  const { probes, ...missing } = A;
  rejected(run(SAME, lines(missing, STALE)), "invalid-value");
  // JSON has no NaN; 1e999 parses to Infinity.
  rejected(run(SAME, lines(A, STALE).replace('"observedMs":3600012.4', '"observedMs":1e999')), "invalid-value");
  rejected(run(SAME, lines({ ...A, delivery: "returned" }, STALE)), "invalid-value");
  rejected(run(SAME, lines(A, { ...STALE, final: true, delivery: "SECRET" })), "invalid-value");
  rejected(run(SAME, lines(A, { ...STALE, final: true, pendingLateMs: 12.5 })), "inconsistent");
  rejected(run(SAME, lines(A, { ...STALE, maxLateMs: 15000.1, blocksAtRisk: 0 })), "inconsistent");
  rejected(run(SAME, lines({ ...A, overGrace: 5000 }, STALE)), "inconsistent");
});

test("malformed input shapes are rejected without echo", () => {
  rejected(run(SAME, '{"event":"worker-delay.cumulative", SECRET'), "not-json");
  rejected(run(SAME, "2026-12-21T10:00:00Z SECRET " + JSON.stringify(A) + "\n" + JSON.stringify(STALE)), "not-json");
  rejected(run(SAME, lines(A)), "not-two");
  rejected(run(SAME, lines(A, STALE, STALE)), "not-two");
  rejected(run(SAME, ""), "not-two");
  rejected(run(SAME, '["SECRET", 1]'), "not-object");
  rejected(run(SAME, JSON.stringify({ a: A, b: STALE })), "not-two");
  rejected(run(SAME, lines(A, STALE) + " ".repeat(MAX_INPUT_BYTES)), "too-large");
  rejected(run(SAME, undefined), "no-input");
});

test("__proto__ and constructor keys in input are inert", () => {
  const evil = `{"__proto__":{"probes":1,"SECRET":1},"constructor":"SECRET",${JSON.stringify(A).slice(1)}`;
  const res = run(SAME, `${evil}\n${JSON.stringify(STALE)}\n`);
  assert.equal(res.code, 0, res.stderr);
  noLeak(res);
  assert.equal({}.probes, undefined);
  const noEvent = `{"__proto__":{"event":"worker-delay.cumulative"},${JSON.stringify(A).slice(1).replace('"event":"worker-delay.cumulative",', "")}`;
  rejected(run(SAME, `${noEvent}\n${JSON.stringify(STALE)}\n`), "wrong-event");
});

test("the displayed pending gauge can round up to the margin", () => {
  const b = { ...STALE, pendingLateMs: 15000 };
  const r = json(lines(A, b));
  assert.match(r.pending[0], /too close/);
  assert.match(r.pending[0], /signalsNearDelay/);
  assert.doesNotMatch(r.pending[0], /at or past/);
});

test("stopping before the deadline need not add a probe or write a final row", () => {
  const r = json(lines(A, { ...A, final: true, delivery: "busy" }));
  assert.equal(r.deltas.probes, 0);
  assert.match(r.pending[0], /only if due/);
  assert.match(r.pending[1], /never attempted/);
});

test("renewal IDs require a distinct signal, even if one event carries many IDs", () => {
  const a = { ...A, signalsNearDelay: 3, renewalFailureCount: 1 };
  const b = { ...STALE, signalsNearDelay: 3, renewalFailureCount: 3 };
  rejected(run(SAME, lines(a, b)), "inconsistent-pair");
  rejected(run(SAME, lines(A, { ...STALE, renewalFailureCount: 1 })), "inconsistent");
  assert.equal(json(lines(A, b)).deltas.renewalFailureCount, 3);
});

test("the previous overdue timer can account for a new maximum", () => {
  const start = { ...A, pendingLateMs: 20000 };
  const end = { ...A, observedMs: A.observedMs + 1, probes: A.probes + 1, maxLateMs: 20001, blocksAtRisk: 2 };
  assert.equal(json(lines(start, end)).newMaximum, true);
  rejected(run(SAME, lines(A, { ...STALE, pendingLateMs: 15000000 })), "inconsistent");
});

test("five serial margin delays need time even when the old maximum is higher", () => {
  const end = { ...A, observedMs: A.observedMs + 60000, probes: A.probes + 5, blocksAtRisk: 6 };
  rejected(run(SAME, lines({ ...ENVELOPE, ...A }, end)), "inconsistent-pair");
  const start = { ...A, pendingLateMs: 16000 };
  assert.equal(json(lines(start, end)).deltas.blocksAtRisk, 5);
  rejected(run(SAME, lines(start, { ...end, pendingLateMs: 1200 })), "inconsistent-pair");
});

test("a new maximum and smaller delays share the same time budget", () => {
  const end = { ...A, observedMs: A.observedMs + 30000, probes: A.probes + 3,
    maxLateMs: 29900, blocksAtRisk: 2, blocksBelowMargin: 39 };
  rejected(run(SAME, lines(A, end)), "inconsistent-pair");
  assert.equal(json(lines(A, { ...end, maxLateMs: 29500 })).deltas.blocksBelowMargin, 2);
});

test("the first record must fit its lifetime and allow for rounded gauges", () => {
  const impossible = { ...A, observedMs: 30000, probes: 4, blocksBelowMargin: 0,
    blocksAtRisk: 2, maxLateMs: 18000 };
  rejected(run(SAME, lines(impossible, STALE)), "inconsistent");
  const equal = { ...A, blockMs: A.renewalMarginMs };
  rejected(run(SAME, lines(equal, equal)), "inconsistent");
  const start = { ...A, pendingLateMs: 15000 };
  const end = { ...A, probes: A.probes + 1, blocksAtRisk: 2 };
  assert.equal(json(lines(start, end)).deltas.blocksAtRisk, 1);
});
