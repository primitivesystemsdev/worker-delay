#!/usr/bin/env node
// Compare two "worker-delay.cumulative" rows (from examples/log-worker-delay.ts)
// that you have confirmed come from one monitor lifetime.
//
//   node compare-summaries.mjs --same-monitor [--json] < two-rows.ndjson
//
// Reads stdin only. Opens no files, accepts no paths, makes no network
// requests, sends no telemetry. Rejections never print input fields or values.
// Node >= 22, no dependencies. See COMPARE.md.

import { isUtf8 } from "node:buffer";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAX_INPUT_BYTES = 64 * 1024;
const EVENT = "worker-delay.cumulative";
const HALF_STEP = 0.05; // half of the monitor's 0.1 ms rounding step
const DELIVERY = new Set(["returned", "failed", "timeout", "busy"]);
const ARGS = new Set(["--same-monitor", "--json", "--help", "-h"]);

// Cumulative integer counters in the row, with the meaning of a difference.
const LABELS = [
  ["probes", "timer probes completed"],
  ["blocksBelowMargin", "probes late by >= blockMs and < renewalMarginMs"],
  ["blocksAtRisk", "probes late by >= renewalMarginMs"],
  ["finished", "completed + failed job events"],
  ["overGrace", "matched jobs that lasted >= shutdown grace"],
  ["stalls", "stalled events received by this worker"],
  ["renewalFailureCount", "failed renewal job IDs, repeats included"],
  ["signalsNearDelay", "signals with a margin delay in lookback"],
  ["signalsWithoutNearbyDelay", "signals without one"],
  ["signalsIncomplete", "signals before a full lookback existed"],
  ["skipped", "rows not written: earlier write pending"],
  ["writeErrors", "rows whose write failed"],
];
const COUNTERS = LABELS.map(([k]) => k);
const TIMINGS = ["observedMs", "maxLateMs", "pendingLateMs"]; // rounded to 0.1 ms
const THRESHOLDS = ["blockMs", "renewalMarginMs"];

const ASSUMPTION =
  "You confirmed that both rows came from one monitor, earlier row first. These counters cannot verify that.";
const CHECKS =
  "The thresholds match, the first row is periodic and no cumulative value went down.";
const UNKNOWABLE = Object.freeze([
  "Whether both rows came from one monitor. A replacement can have larger counters.",
  "Whether a lock was lost, which worker held it, or why a delay occurred.",
  "Exactly when a pause happened or which jobs it affected.",
  "Process uptime and any missing logs after a write returned.",
]);

const USAGE = `Usage: node compare-summaries.mjs --same-monitor [--json] < rows

Reads exactly two worker-delay.cumulative JSON rows from stdin. Use one per line,
or a JSON array of two. Earlier row first. Extra logger fields are ignored.

  --same-monitor  Required. You confirm both rows come from one monitor
                  lifetime in the same process, with no restart.
  --json          Print the comparison as JSON.

Exit 0 compared, 2 rejected, 1 internal error. Reads no files.
`;

export class Rejected extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const reject = (code, message) => {
  throw new Rejected(code, message);
};
const r1 = (n) => Math.round(n * 10) / 10;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

export function parseRecords(text) {
  if (typeof text !== "string") reject("no-input", "Pipe two rows on stdin.");
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES)
    reject("too-large", `Input exceeds ${MAX_INPUT_BYTES} bytes. Supply two summary rows only.`);
  const body = text.trim();
  let records;
  try {
    records = body.startsWith("[")
      ? JSON.parse(body)
      : body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    // JSON.parse messages quote the input, so they are never shown.
    reject("not-json", "Input must be two JSON objects, one per line, or a JSON array of two objects.");
  }
  if (!Array.isArray(records) || records.length !== 2)
    reject("not-two", "Input must contain exactly two summary rows, earlier first.");
  return records;
}

// A probe schedules its successor only after it fires. Late periods
// cannot overlap. If a new maximum is known, count it once in place of
// the largest applicable threshold. Round its lower bound down.
function minimumLateMs(counts, row, includesMax) {
  const risk = counts.blocksAtRisk;
  const below = counts.blocksBelowMargin;
  const threshold = risk ? row.renewalMarginMs : below ? row.blockMs : 0;
  const extra = includesMax ? Math.max(0, row.maxLateMs - HALF_STEP - threshold) : 0;
  return risk * row.renewalMarginMs + below * row.blockMs + extra;
}

function validateRecord(rec, n) {
  const at = `Record ${n}`;
  if (rec === null || typeof rec !== "object" || Array.isArray(rec))
    reject("not-object", `${at} is not a JSON object.`);
  const has = (k) => Object.hasOwn(rec, k);
  if (!has("event") || rec.event !== EVENT) reject("wrong-event", `${at} is not a ${EVENT} row.`);
  if (!has("final") || typeof rec.final !== "boolean")
    reject("invalid-value", `${at}: final must be true or false.`);
  for (const k of COUNTERS)
    if (!has(k) || !Number.isSafeInteger(rec[k]) || rec[k] < 0)
      reject("invalid-value", `${at}: ${k} must be a non-negative integer.`);
  for (const k of TIMINGS)
    if (!has(k) || !isNum(rec[k]) || rec[k] < 0 || r1(rec[k]) !== rec[k])
      reject("invalid-value", `${at}: ${k} must be a non-negative number rounded to 0.1 ms.`);
  for (const k of THRESHOLDS)
    if (!has(k) || !isNum(rec[k]) || rec[k] <= 0 || rec[k] > 2_147_483_647)
      reject("invalid-value", `${at}: ${k} must be a positive supported threshold.`);
  if (has("delivery") && (rec.final !== true || !DELIVERY.has(rec.delivery)))
    reject("invalid-value", `${at}: delivery is only valid on a final row, as returned, failed, timeout or busy.`);

  const blocks = rec.blocksBelowMargin + rec.blocksAtRisk;
  const classified = rec.signalsNearDelay + rec.signalsWithoutNearbyDelay + rec.signalsIncomplete;
  const max = rec.maxLateMs;
  const broken = [
    [rec.blockMs > rec.renewalMarginMs, "blockMs exceeds renewalMarginMs"],
    [blocks > rec.probes, "more blocks than probes"],
    [rec.blockMs === rec.renewalMarginMs && rec.blocksBelowMargin > 0, "a block below an equal margin"],
    [minimumLateMs(rec, rec, true) + rec.pendingLateMs > rec.observedMs + 2 * HALF_STEP, "serial probe delays exceed the monitor lifetime"],
    [rec.overGrace > rec.finished, "overGrace exceeds finished"],
    [classified < rec.stalls, "fewer classified signals than stalls"],
    [rec.renewalFailureCount > 0 && classified === rec.stalls, "failed renewal IDs without a renewal signal"],
    [Math.max(max, rec.pendingLateMs) > rec.observedMs, "delay exceeds the lifetime of the monitor"],
    [rec.final && rec.pendingLateMs !== 0, "a final row with a pending delay"],
    [rec.probes === 0 && max !== 0, "a maximum without probes"],
    [blocks > 0 && max < rec.blockMs - HALF_STEP, "blocks with a maximum below blockMs"],
    [rec.blocksAtRisk > 0 && max < rec.renewalMarginMs - HALF_STEP, "margin blocks with a maximum below the margin"],
    [blocks === 0 && max > rec.blockMs + HALF_STEP, "a maximum above blockMs without a block"],
    [rec.blocksAtRisk === 0 && max > rec.renewalMarginMs + HALF_STEP, "a maximum above the margin without a margin block"],
  ].find(([bad]) => bad);
  if (broken) reject("inconsistent", `${at}: values are internally inconsistent (${broken[1]}).`);
}

export function compareRecords(a, b) {
  validateRecord(a, 1);
  validateRecord(b, 2);
  if (THRESHOLDS.some((k) => a[k] !== b[k]))
    reject("config-differs", "The rows use different thresholds, so they cannot come from one monitor lifetime.");
  if (a.final)
    reject("first-is-final", "Record 1 is a final row. No later row can belong to the same monitor lifetime.");
  if (b.observedMs < a.observedMs)
    reject("order-or-reset", "observedMs decreased from record 1 to record 2. The rows are reversed or come from different monitor lifetimes (restart, redeploy or another worker).");
  for (const k of [...COUNTERS, "maxLateMs"])
    if (b[k] < a[k])
      reject("order-or-reset", `${k} decreased from record 1 to record 2. Cumulative values never decrease within one monitor lifetime. The rows are reversed or come from different lifetimes.`);

  // The initial overdue probe may finish in this interval. The final
  // pending delay uses time too. Allow rounding of the two timestamps
  // and both pending gauges. The maximum is handled in minimumLateMs.
  const d = Object.fromEntries(COUNTERS.map((k) => [k, b[k] - a[k]]));
  const intervalMs = r1(b.observedMs - a.observedMs);
  const dBlocks = d.blocksBelowMargin + d.blocksAtRisk;
  const dClassified = d.signalsNearDelay + d.signalsWithoutNearbyDelay + d.signalsIncomplete;
  const newMax = b.maxLateMs > a.maxLateMs;
  const broken = [
    [dBlocks > d.probes, "more new blocks than new probes"],
    [d.overGrace > d.finished, "more new overGrace jobs than finished jobs"],
    [dClassified < d.stalls, "fewer new classified signals than new stalls"],
    [d.renewalFailureCount > 0 && dClassified === d.stalls, "new failed renewal IDs without a new renewal signal"],
    [minimumLateMs(d, b, newMax) + b.pendingLateMs > intervalMs + a.pendingLateMs + 4 * HALF_STEP,
      "serial probe delays exceed the interval and the initial pending delay"],
    [newMax && d.probes === 0, "a new maximum without a new probe"],
    [newMax && b.maxLateMs > b.blockMs + HALF_STEP && dBlocks === 0, "a new maximum above blockMs without a new block"],
    [newMax && b.maxLateMs > b.renewalMarginMs + HALF_STEP && d.blocksAtRisk === 0, "a new maximum above the margin without a new margin block"],
  ].find(([bad]) => bad);
  if (broken)
    reject("inconsistent-pair", `The rows cannot come from one monitor lifetime (${broken[1]}).`);

  const block = b.blockMs;
  const margin = b.renewalMarginMs;
  const delays = [];
  if (d.probes === 0)
    delays.push("No probe was recorded between the rows. Probe counts cannot rule out a delay.");
  else if (dBlocks === 0)
    delays.push(`None of the ${d.probes} probes completed between the rows was ${block} ms (blockMs) late or more.`);
  else if (d.blocksAtRisk === 0)
    delays.push(`${dBlocks} of ${d.probes} probes completed between the rows were at least ${block} ms late. None reached ${margin} ms (renewalMarginMs).`);
  else
    delays.push(`Probes at least ${margin} ms late: ${d.blocksAtRisk}. Another ${d.blocksBelowMargin} reached ${block} ms but stayed below the renewal margin.`);
  delays.push(
    newMax
      ? `A newly recorded probe raised maxLateMs from ${a.maxLateMs} to ${b.maxLateMs} ms (rounded to 0.1 ms).`
      : `maxLateMs stayed at ${b.maxLateMs} ms. That value can predate the first sample. The exact maximum between samples is unknown.`
  );

  const pending = [];
  if (a.pendingLateMs > 0)
    pending.push(`At record 1 a probe was already ${a.pendingLateMs} ms overdue (rounded). Its delay enters the probe counts when sampled, possibly after this interval.`);
  if (b.pendingLateMs > 0) {
    const risk = b.pendingLateMs > margin + HALF_STEP ? ", at or past renewalMarginMs"
      : b.pendingLateMs + HALF_STEP >= margin ? ", too close to renewalMarginMs to tell which side it was on" : "";
    pending.push(`At record 2 a probe was already ${b.pendingLateMs} ms overdue${risk}. This rounded value is outside the probe counts and maximum. An overdue probe can already affect signalsNearDelay.`);
  }
  if (b.final)
    pending.push("Record 2 is a final row. Stop records a probe only if due, even if its timer never ran. The monitor has stopped, so no later row can belong to this lifetime.");
  if (b.delivery === "busy")
    pending.push('Record 2 has delivery "busy". The logger never attempted the final write.');
  if (b.delivery === "failed")
    pending.push('Record 2 has delivery "failed". The final write failed after writeErrors was sampled.');
  if (b.delivery === "timeout")
    pending.push('Record 2 has delivery "timeout". The final write may still finish.');

  const signals = [
    `Job endings observed: ${d.finished}. Of the matched jobs, ${d.overGrace} ran at least as long as the shutdown grace period. Some may have started before the interval.`,
  ];
  if (!dClassified)
    signals.push("The monitor recorded no stalled or lockRenewalFailed events between samples. Check the original worker's error logs and Redis logs before ruling out a lost lock.");
  else
    signals.push(`Stall events: ${d.stalls}. Failed renewal IDs including repeats: ${d.renewalFailureCount}. Of ${dClassified} signals, ${d.signalsNearDelay} had a nearby delay at or above the margin, ${d.signalsWithoutNearbyDelay} had none and ${d.signalsIncomplete} had incomplete history. A stall can concern another worker. Proximity does not show cause.`);

  const logging = [];
  if (d.skipped)
    logging.push(`Periodic samples skipped while an earlier write was pending: ${d.skipped}.`);
  if (d.writeErrors)
    logging.push(`Write failures observed between samples: ${d.writeErrors}.`);
  logging.push("Missing intermediate rows do not change the differences in cumulative counters. Downstream log loss is invisible here.");

  const pick = (r) => ({ observedMs: r.observedMs, maxLateMs: r.maxLateMs, pendingLateMs: r.pendingLateMs, final: r.final });
  return {
    assumption: ASSUMPTION,
    checks: CHECKS,
    record2: b.final ? "a final row" : "a periodic row",
    thresholdsMs: { block, renewalMargin: margin },
    intervalMs,
    values: { record1: pick(a), record2: pick(b) },
    newMaximum: newMax,
    deltas: d,
    delays,
    pending,
    signals,
    logging,
    unknowable: [...UNKNOWABLE],
  };
}

export function formatText(r) {
  const out = [
    r.assumption,
    `Monitor interval ${r.intervalMs} ms (rounded). Record 2 is ${r.record2}.`,
    "",
    ...r.delays,
    ...r.pending,
    ...r.signals,
    ...r.logging,
    "",
    "Counter changes",
  ];
  for (const [k, label] of LABELS) {
    const n = r.deltas[k];
    if (n) out.push(`  ${k.padEnd(26)} +${n}  ${label}`);
  }
  out.push("  Other counters stayed unchanged. Use --json for all values.");
  return out.join("\n") + "\n";
}

const fail = (code, message, exit = 2) => ({
  code: exit,
  stdout: "",
  stderr: `compare-summaries: rejected [${code}]: ${message}\n`,
});

export function checkArgs(argv) {
  const flags = new Set();
  for (const arg of argv) {
    if (!ARGS.has(arg))
      return { result: fail("bad-argument", "Unknown argument (not shown). This tool reads only stdin and accepts no file paths.") };
    flags.add(arg);
  }
  if (flags.has("--help") || flags.has("-h")) return { result: { code: 0, stdout: USAGE, stderr: "" } };
  if (!flags.has("--same-monitor"))
    return { result: fail("assumption-required", "Pass --same-monitor only after confirming that both rows come from one monitor lifetime: same process, no restart between them, earlier row first. See COMPARE.md.") };
  return { flags };
}

/** Pure entry point: argv array and stdin text in, { code, stdout, stderr } out. */
export function run(argv, input) {
  const { result, flags } = checkArgs(argv);
  if (result) return result;
  try {
    const [a, b] = parseRecords(input);
    const cmp = compareRecords(a, b);
    return { code: 0, stdout: flags.has("--json") ? `${JSON.stringify(cmp, null, 2)}\n` : formatText(cmp), stderr: "" };
  } catch (error) {
    if (error instanceof Rejected) return fail(error.code, error.message);
    return fail("internal", "Unexpected internal error. No input is shown.", 1);
  }
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) return null;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!isUtf8(bytes)) reject("encoding", "Expected UTF-8 JSON.");
  return bytes.toString("utf8");
}

async function cli() {
  const argv = process.argv.slice(2);
  let out = checkArgs(argv).result;
  if (!out && process.stdin.isTTY) out = fail("no-input", "Pipe two rows on stdin.");
  if (!out) {
    let text;
    try { text = await readStdin(); }
    catch (error) {
      const rejected = error instanceof Rejected;
      const result = rejected
        ? fail(error.code, error.message)
        : fail("read", "Could not read stdin.", 1);
      process.stderr.write(result.stderr);
      process.exitCode = result.code;
      return;
    }
    out = text === null
      ? fail("too-large", `Input exceeds ${MAX_INPUT_BYTES} bytes. Supply two summary rows only.`)
      : run(argv, text);
  }
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exitCode = out.code;
}

// Early Node 22 releases lack import.meta.main. The entry path may
// be a symlink, or it may be absent when this module is imported.
function isMain() {
  if (import.meta.main !== undefined) return import.meta.main;
  const entry = process.argv[1];
  if (!entry) return false;
  if (pathToFileURL(entry).href === import.meta.url) return true;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}
if (isMain()) await cli();
