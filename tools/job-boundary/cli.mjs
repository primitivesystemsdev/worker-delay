#!/usr/bin/env node
import { parseArgs } from "node:util";

const USAGE = `Usage: job-boundary <entry-file> [--root <dir>] [--at-root <dir>] [--why <package> | --json] [--max-files <n>]

Inspect a Node job and its local JS/TS imports without running the job.
Entry and root paths are relative to the current working directory.

  --root <dir>      restrict source reads to this directory (default .)
  --at-root <dir>   map @/ to a directory relative to root (use . for root itself)
  --why <package>   show matching package findings and their import paths
  --json            print a JSON report, including on refusal
  --max-files <n>   visit up to n source files (default 300, maximum 10000)
  -h, --help        show this help

Exit codes
  0  no visible boundary findings beyond type-only declarations
  1  review recommended, including any incomplete scan
  2  invalid usage, refused entry or scanner error`;

function fail(code, message) {
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify({ schemaVersion: 1, tool: "job-boundary", error: { code, message } }) + "\n");
  } else {
    process.stderr.write(`job-boundary (${code}) ${message}\n`);
    if (code === "usage") process.stderr.write(USAGE + "\n");
  }
  process.exitCode = 2;
}

function format(report, why) {
  const parsed = report.files.filter((file) => file.status === "parsed").length;
  const count = report.findings.length;
  const lines = [
    `${report.entry}  |  ${parsed} parsed  |  ${count} finding${count === 1 ? "" : "s"}${report.truncated ? "  |  TRUNCATED" : ""}`,
  ];
  const parents = new Map(report.files.map((file) => [file.path, file.importedBy]));
  if (why) {
    const matches = report.findings.filter((f) => f.module === why).length;
    lines.push(`Package "${why}"  |  ${matches} matching finding${matches === 1 ? "" : "s"}  |  exit code covers the full scan`);
    if (!matches) lines.push("No match in scanned code. Unresolved imports and package internals can hide dependencies.");
    if (report.findings.some((f) => f.code === "unresolved_at_alias"))
      lines.push("Unresolved @/ imports. Check your mapping and supply --at-root if appropriate.");
    if (count > matches) lines.push("Omit --why for all locations.");
  }
  let previous;
  for (const finding of report.findings) {
    if (why && finding.module !== why) continue;
    const { file, line, column, category, message } = finding;
    if (file !== previous) {
      lines.push("");
      // importedBy is a first-visit tree, even when the graph has cycles.
      // Bound repeated output when a large tree has many findings.
      const chain = [];
      let parent = parents.get(file);
      while (parent && chain.length < 8) {
        chain.push(`${parent.from}:${parent.line}:${parent.column}`);
        parent = parents.get(parent.from);
      }
      if (parent) chain.push("… (earlier imports in --json)");
      if (chain.length) lines.push("Imported from " + chain.reverse().join(" -> "));
      previous = file;
    }
    lines.push(`${file}:${line}:${column}  ${category.padEnd(15)} ${message}`);
  }
  if (!report.reviewRequired) lines.push("", "No visible runtime boundary findings.");
  else {
    lines.push("", why ? "Full scan" : "Review");
    for (const [category, tip] of Object.entries(report.advice)) {
      lines.push(`  ${category} (${report.counts[category]})  ${tip}`);
    }
  }
  lines.push("", report.notice);
  return lines.join("\n");
}

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        root: { type: "string" },
        "at-root": { type: "string" },
        why: { type: "string" },
        json: { type: "boolean" },
        "max-files": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    return fail("usage", "Check the command options.");
  }
  if (args.values.help) return process.stdout.write(USAGE + "\n");
  if (args.positionals.length !== 1) return fail("usage", "Expected one entry file.");
  const limits = {};
  if (args.values["max-files"] !== undefined) {
    const value = args.values["max-files"];
    if (!/^[1-9]\d*$/.test(value) || Number(value) > 10_000) return fail("usage", "Expected --max-files from 1 to 10000.");
    limits.maxFiles = Number(value);
  }
  let scanner;
  try {
    scanner = await import("./src/scan.mjs");
  } catch {
    return fail("installation", "Cannot load the scanner. Reinstall its dependencies.");
  }
  try {
    const why = args.values.why;
    if (why !== undefined) {
      if (args.values.json) return fail("usage", "Choose either --why or --json.");
      const target = scanner.classifySpecifier(why);
      if (target.kind !== "package" || target.name !== why)
        return fail("usage", "Use an npm package name without a subpath, such as server-only.");
    }
    const report = scanner.scan(args.positionals[0], { root: args.values.root, atRoot: args.values["at-root"], limits });
    process.stdout.write((args.values.json ? JSON.stringify(report, null, 2) : format(report, why)) + "\n");
    process.exitCode = report.reviewRequired ? 1 : 0;
  } catch (error) {
    if (error instanceof scanner.ScanRefused) return fail(error.code, error.message);
    fail("internal_error", "Scan failed. Details withheld to protect source and paths.");
  }
}

await main();
