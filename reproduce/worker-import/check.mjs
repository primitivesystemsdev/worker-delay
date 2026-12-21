// Run only against the synthetic files in this checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { scan } from "../../tools/job-boundary/src/scan.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(
  new URL("../../tools/job-boundary/example/worker/", import.meta.url),
);

async function bundle(entry, splitting, verbatimModuleSyntax, phase) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    splitting,
    outdir: "out",
    outExtension: { ".js": ".mjs" },
    write: false,
    metafile: true,
    platform: "node",
    target: "node22",
    format: "esm",
    tsconfigRaw: {
      compilerOptions: {
        verbatimModuleSyntax,
        baseUrl: root,
        paths: { "@/*": ["src/*"] },
      },
    },
    external: ["server-only"],
  });
  const guards = Object.entries(result.metafile.outputs).filter(([, out]) =>
    out.imports.some((edge) => edge.external && edge.path === "server-only"),
  );
  assert.equal(guards.length, phase ? 1 : 0);
  const main = entry.replace(/\.ts$/, ".mjs");
  if (guards.length) {
    const inChunk = basename(guards[0][0]) !== main;
    assert.equal(inChunk, splitting && entry === "lazy.ts");
  }
  return { main, files: result.outputFiles };
}

// Check resolution in each fresh Node process before importing our bundle.
// Refuse a parent directory's package rather than running an unrelated copy.
const runner = `
  import assert from "node:assert/strict";
  import { fileURLToPath, pathToFileURL } from "node:url";
  const [file, expected] = process.argv.slice(1);
  let resolved;
  try {
    resolved = fileURLToPath(import.meta.resolve("server-only"));
  } catch (e) {
    if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
  }
  assert.equal(resolved, expected || undefined, "Unexpected marker resolution. Use a clean checkout and temp directory.");
  let phase = "load";
  const values = [];
  try {
    const { reminder } = await import(pathToFileURL(file).href);
    phase = "call";
    for (const count of [0, 1, 3]) values.push(await reminder(count));
    console.log(JSON.stringify({ values }));
  } catch (error) {
    assert.equal(values.length, 0, "Expected failure before any successful reminder");
    if (!expected && error.code === "ERR_MODULE_NOT_FOUND" && error.message.startsWith("Cannot find package 'server-only' imported from ")) {
      console.log(JSON.stringify({ phase, cause: "missing" }));
    } else if (expected && error.stack?.includes(expected + ":") && error.message.includes("cannot be imported from a Client Component")) {
      console.log(JSON.stringify({ phase, cause: "marker" }));
    } else throw error;
  }
`;

// The scanner flags a possible runtime path even when a build drops it.
const cases = [
  { entry: "before.ts", marker: true, phases: ["load", "load"] },
  { entry: "lazy.ts", marker: true, phases: ["load", "call"] },
  { entry: "after.ts", marker: false, phases: [null, null] },
  {
    entry: "inline.ts",
    marker: true,
    phases: [null, "load"],
    types: "inline_types",
  },
  {
    entry: "erased.ts",
    marker: false,
    phases: [null, null],
    types: "type_only",
  },
];

const scratch = [];
try {
  const absent = mkdtempSync(join(tmpdir(), "without-marker-"));
  scratch.push(absent);
  const installed = mkdtempSync(join(here, ".with-marker-"));
  scratch.push(installed);
  const marker = realpathSync(join(here, "node_modules/server-only/index.js"));

  for (const { entry, phases, marker: visible, types } of cases) {
    const source = join(root, entry);
    const skipped = scan(source, { root });
    assert(
      skipped.findings.some((item) => item.code === "unresolved_at_alias"),
    );
    const report = scan(source, { root, atRoot: "src" });
    assert(!report.truncated);
    const findings = report.findings.filter(
      (item) => item.code === "server_only_marker",
    );
    assert.equal(findings.length, visible ? 1 : 0);
    if (types) assert(report.findings.some((item) => item.code === types));
    if (visible) assert.equal(findings[0].file, "src/notifications/web.ts");
    else assert.equal(report.reviewRequired, false);

    for (const [i, phase] of phases.entries()) {
      const splitting = !types && i === 1;
      const verbatim = Boolean(types) && i === 1;
      const { main, files } = await bundle(entry, splitting, verbatim, phase);
      for (const [folder, expected, cause] of [
        [absent, "", "missing"],
        [installed, marker, "marker"],
      ]) {
        const file = join(folder, main);
        for (const output of files)
          writeFileSync(join(folder, basename(output.path)), output.contents);
        const child = spawnSync(
          process.execPath,
          ["--input-type=module", "--eval", runner, file, expected],
          {
            cwd: folder,
            encoding: "utf8",
            env: {},
            timeout: 5000,
          },
        );
        assert.equal(child.status, 0, child.stderr);
        const result = JSON.parse(child.stdout);
        assert.deepEqual(
          result,
          phase
            ? { phase, cause }
            : {
                values: [
                  "0 reminders due",
                  "One reminder due",
                  "3 reminders due",
                ],
              },
        );
        console.log(
          entry,
          types
            ? verbatim
              ? "verbatim"
              : "default"
            : splitting
              ? "split"
              : "single",
          expected ? "installed" : "absent",
          JSON.stringify(result),
        );
      }
    }
  }
} finally {
  for (const folder of scratch)
    rmSync(folder, { recursive: true, force: true });
}
