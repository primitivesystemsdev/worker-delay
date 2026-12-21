// This opt-in example executes only the reviewed allocation fixture.
// Run from a separate verified tools project. The scanner never calls it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const sourceHash = "89c64709107a3565b100b40bcd37e77a4f9adfbd23f7f80403e917849d8a0d5c";
const bundleHash = "1f4eac43127cbbf6f4f86b5521d8717f2f609e504ed1a104c503e130ecbfed65";
const bytes = text => Buffer.byteLength(text, "utf8");

if (import.meta.main && !isMainThread) {
  const { source, inputs } = workerData;
  assert.equal(hash("sha256", source), bundleHash);
  const url = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  const { default: job } = await import(url);
  const results = [];
  for (const input of inputs) {
    const parsed = job.input.parse(JSON.parse(input));
    results.push(JSON.stringify(await job.run(parsed, {})));
  }
  parentPort.postMessage(results);
} else if (import.meta.main) {
  assert.equal(process.argv.length, 2, "This example accepts no files or arguments.");
  const tools = createRequire(resolve("package.json"));
  assert.equal(tools("./node_modules/@primitivesystems/cli/package.json").version, "0.2.0");
  assert.equal(tools("./node_modules/esbuild/package.json").version, "0.28.2");
  assert(!process.env.ESBUILD_BINARY_PATH, "Use the installed esbuild binary.");
  const source = readFileSync(new URL("./after/allocate.ts", import.meta.url));
  assert.equal(hash("sha256", source), sourceHash, "Review the changed calculator first.");

  // Keep the temporary plan and the unchanged TypeScript copy out of the application.
  using stage = mkdtempDisposableSync(resolve(".allocation-review-"));
  const jobs = join(stage.path, "jobs");
  mkdirSync(jobs);
  // Explicit ESM works in CommonJS tools projects too. Node erases the type-only import.
  writeFileSync(join(jobs, "allocate.mts"), source);
  writeFileSync(join(jobs, "check-allocation.ts"), `
    import { allocate, parseAllocationInput } from "./allocate.mjs";
    export default { input: { parse: parseAllocationInput }, run: allocate };
  `);
  const rows = maxItems => ({ type: "array", maxItems, items: { type: "object" } });
  const inputSchema = {
    type: "object", required: ["skus", "warehouses"], additionalProperties: false,
    properties: { skus: rows(5000), warehouses: rows(64) },
  };
  const limits = { timeoutSeconds: 30, maxAttempts: 1 };
  writeFileSync(join(jobs, "check-allocation.json"),
    JSON.stringify({ name: "check-allocation", inputSchema, ...limits }));

  const cli = resolve("node_modules/.bin/primitivectl");
  const entry = "jobs/check-allocation.ts";
  const preview = JSON.parse(execFileSync(process.execPath,
    [cli, "validate", entry, "--environment", "development", "--json"],
    { cwd: stage.path, env: { HOME: stage.path }, timeout: 15000 }));
  assert.equal(preview.status, "preview");
  assert.equal(preview.mode, "offline");
  assert.equal(preview.target.environment, "development");
  assert.deepEqual(preview.files.map(f => f.file).sort(),
    ["jobs/allocate.mts", "jobs/check-allocation.json", entry]);

  // The signed preview returns hashes. Rebuild and require the exact bytes.
  const { build } = tools("./node_modules/esbuild");
  const { outputFiles: [bundle] } = await build({
    absWorkingDir: stage.path, entryPoints: [entry], bundle: true, write: false,
    platform: "node", target: "node24", format: "esm", legalComments: "none",
    minify: true, tsconfigRaw: {},
  });
  const digest = hash("sha256", bundle.contents);
  assert.equal(digest, preview.digest);
  assert.equal(digest, bundleHash);
  const body = { bundle: bundle.text, digest, inputSchema, ...limits };
  assert.equal(hash("sha256", JSON.stringify(body)), preview.bodyHash);

  const plan = skus => ({ skus, warehouses: [{ id: "W", capacity: 5 }] });
  const sku = (id, demand) => ({ id, priority: 1, demand: [demand] });
  const batch = count => plan(Array.from({ length: count }, (_, i) =>
    sku("SKU-" + String(i).padStart(4, "0"), 2)));
  const cases = [plan([sku("B", 4), sku("A", 4)]), batch(3853), batch(3854)];
  const inputs = cases.map(value => JSON.stringify(value));
  assert(inputs.every(input => bytes(input) <= 262144));
  const module = pathToFileURL(join(jobs, "allocate.mts"));
  const { allocate, parseAllocationInput } = await import(module);
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { source: bundle.contents, inputs }, env: {},
  });
  try {
    const response = once(worker, "message", { signal: AbortSignal.timeout(10000) });
    const local = cases.map(value => allocate(parseAllocationInput(value)));
    assert.deepEqual(local[0], { lines: [["A", 4, 0], ["B", 1, 3]], unmet: 3 });
    assert.equal(local[1].unmet, 3853 * 2 - 5);
    assert.equal(local[2].unmet, 3854 * 2 - 5);
    const [results] = await response;
    assert.deepEqual(results.map(text => JSON.parse(text)), local);
    assert.deepEqual(results.map(text => bytes(text) <= 65536), [true, true, false]);
    for (const [i, result] of results.entries()) {
      const fit = bytes(result) <= 65536 ? "fits" : "exceeds 65536 bytes, keep local";
      console.log(`${cases[i].skus.length} SKUs matched. Input ${bytes(inputs[i])} B. Result ${bytes(result)} B · ${fit}`);
    }
  } finally {
    await worker.terminate();
  }
}
