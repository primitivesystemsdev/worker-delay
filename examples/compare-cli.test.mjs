import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a symlinked command prints help and rejects malformed rows", {
  skip: process.platform === "win32" && "Symlinks may require elevated privileges",
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "worker-delay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "compare.mjs");
  symlinkSync(fileURLToPath(new URL("./compare-summaries.mjs", import.meta.url)), link);
  const launch = (flag) => spawnSync(process.execPath, [link, flag], {
    encoding: "utf8", input: "SECRET invalid row\n",
  });
  const help = launch("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const rejected = launch("--same-monitor");
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /not-json/);
  assert.doesNotMatch(rejected.stderr, /SECRET/);
});
