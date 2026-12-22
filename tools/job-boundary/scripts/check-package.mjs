// Run after npm ci. Uses npm's existing cache and installs only in a fresh temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "job-boundary-pack-"));
const npm = process.env.npm_execpath;
const flags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
function run(args, cwd = temp, status = 0) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return result.stdout;
}

try {
  const packed = JSON.parse(run([npm, "pack", ...flags, "--json", "--pack-destination", temp], project));
  // npm 12 keys results by package name. Older npm returns an array.
  const name = "@primitivesystemsdev/job-boundary";
  const pack = Array.isArray(packed) ? packed[0] : packed[name];
  assert.equal(Object.keys(packed).length, 1);
  assert.equal(pack.name, name);
  assert.equal(path.basename(pack.filename), pack.filename);
  assert.ok(pack.filename.endsWith(".tgz"));
  const paths = pack.files.map((item) => item.path);
  assert.ok(paths.includes("src/scan.d.mts"));
  assert.ok(paths.includes("example/after/allocate.ts"));
  assert.ok(paths.includes("example/README.md"));
  assert.ok(paths.includes("example/compare-allocation.mjs"));
  assert.ok(paths.includes("example/worker/src/notifications/web.ts"));
  assert.ok(!paths.some((name) => /^(test|scripts|node_modules)\//.test(name)));
  fs.writeFileSync(path.join(temp, "package.json"), '{"private":true,"type":"module"}');
  // npm ci can cache the parser tarball without its registry metadata.
  // Reuse the pinned resolution so a fresh cache works offline too.
  fs.copyFileSync(path.join(project, "package-lock.json"), path.join(temp, "package-lock.json"));
  run([npm, "install", ...flags, "--prefix", temp, "./" + pack.filename]);
  fs.writeFileSync(path.join(temp, "worker.ts"), 'export * from "./db.js";');
  fs.writeFileSync(path.join(temp, "db.ts"), 'import "pg"; throw new Error("never execute this file");');
  fs.writeFileSync(path.join(temp, "calculation.ts"), 'export const add = (x: number) => x + 1;');
  const cli = path.join(temp, "node_modules/@primitivesystemsdev/job-boundary/cli.mjs");
  if (process.platform !== "win32") {
    const bin = path.join(temp, "node_modules/.bin/job-boundary");
    const installed = spawnSync(bin, ["worker.ts", "--json"], { cwd: temp, encoding: "utf8" });
    assert.equal(installed.status, 1);
    assert.equal(JSON.parse(installed.stdout).counts.database, 1);
  }
  assert.equal(JSON.parse(run([cli, "worker.ts", "--json"], temp, 1)).counts.database, 1);
  assert.equal(JSON.parse(run([cli, "calculation.ts", "--json"])).reviewRequired, false);
  fs.writeFileSync(path.join(temp, "notify.ts"), 'import "@/db";');
  const mapped = JSON.parse(run([cli, "notify.ts", "--at-root", ".", "--json"], temp, 1));
  assert.equal(mapped.imports[0].alias, "@/");
  assert.equal(mapped.counts.database, 1);
  const consumer = `
    import { scan } from "@primitivesystemsdev/job-boundary";
    const report = scan("notify.ts", { atRoot: ".", limits: { maxFiles: 2 } });
    if (!report.reviewRequired || report.findings[0].file !== "db.ts") throw Error("missing transitive finding");
  `;
  fs.writeFileSync(path.join(temp, "consumer.mts"), consumer);
  run([path.join(project, "node_modules/typescript/bin/tsc"), "--strict", "--noEmit", "--module", "nodenext", "consumer.mts"]);
  run(["--input-type=module", "--eval", consumer]);
  console.log("Packed CLI, ESM API and TypeScript declarations verified offline.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
