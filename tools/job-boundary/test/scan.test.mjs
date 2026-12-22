import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scan, ScanRefused } from "../src/scan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const CLI = path.join(PKG, "cli.mjs");
const temps = [];
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jb-"));
  temps.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}
const at = (r, category, line, code) =>
  r.findings.filter((f) => f.category === category && (line === undefined || f.line === line) && (code === undefined || f.code === code));

const MAIN = {
  "app/entry.ts": [
    'import { calc } from "./calc.js";',
    'import type { Plan } from "./types.js";',
    'import { Pool } from "pg";',
    'import { readFile } from "node:fs/promises";',
    'import { createHash } from "node:crypto";',
    'import sharp from "sharp";',
    'import leftPad from "left-pad";',
    'import "./missing.js";',
    'import { shared } from "../outside.js";',
    "const token = process.env.SYNTH_TOKEN;",
    'const secret = "sk_live_SYNTHETIC_DO_NOT_PRINT";',
    "export async function run(name: string, plan: Plan) {",
    '  await fetch("https://example.invalid/hook");',
    "  const mod = await import(name);",
    '  const lazy = await import("./lazy.js");',
    '  return calc(plan) + eval("1");',
    "}",
  ].join("\n"),
  "app/calc.ts": 'import { helper } from "./helpers.js";\nexport const calc = (p: unknown) => helper(p);\n',
  "app/helpers.ts": 'import { calc } from "./calc.js";\nexport const helper = (p: unknown) => 1;\n',
  "app/types.ts": 'import "should-not-be-followed";\nexport type Plan = { id: string };\n',
  "app/lazy.ts": "export const lazy = 1;\n",
  "outside.ts": 'import "mysql2";\nexport const shared = 1;\n',
};

test("reports each boundary category with file and line", () => {
  const dir = fixture(MAIN);
  const r = scan(path.join(dir, "app/entry.ts"), { root: path.join(dir, "app") });
  assert.equal(r.entry, "entry.ts");
  assert.equal(at(r, "type_only", 2).length, 1);
  assert.equal(at(r, "database", 3)[0].module, "pg");
  assert.equal(at(r, "local_files", 4)[0].module, "fs/promises");
  assert.equal(r.findings.filter((f) => f.line === 5 && f.file === "entry.ts").length, 0, "node:crypto is not flagged");
  assert.equal(at(r, "native", 6)[0].module, "sharp");
  assert.equal(at(r, "unknown_import", 7)[0].module, "left-pad");
  assert.equal(at(r, "missing_file", 8).length, 1);
  assert.equal(at(r, "outside_root", 9).length, 1);
  assert.match(at(r, "environment", 10)[0].message, /SYNTH_TOKEN/);
  assert.equal(at(r, "network", 13, "fetch_call").length, 1);
  assert.equal(at(r, "dynamic_loading", 14, "dynamic_import_expression").length, 1);
  assert.equal(at(r, "dynamic_loading", 15, "dynamic_import").length, 1);
  assert.equal(at(r, "dynamic_loading", 16, "eval").length, 1);
  assert.deepEqual(r.cycles, [["calc.ts", "helpers.ts"]]);
  assert.equal(at(r, "cycle").length, 1);
  assert.deepEqual(r.files.map((f) => f.path).sort(), ["calc.ts", "entry.ts", "helpers.ts", "lazy.ts"]);
  assert.equal(r.truncated, false);
  assert.match(r.notice, /does not show/);
});

test("output carries no machine path, source text, literals or outside files", () => {
  const dir = fixture(MAIN);
  const json = JSON.stringify(scan(path.join(dir, "app/entry.ts"), { root: path.join(dir, "app") }));
  for (const banned of [dir, os.tmpdir(), "sk_live", "example.invalid", "outside.ts", "mysql2", "should-not-be-followed", "createHash"]) {
    assert.ok(!json.includes(banned), `output must not contain ${banned}`);
  }
});

test("symlinks are reported, never followed, and refused as entry", () => {
  const dir = fixture({
    "entry.ts": 'import "./link.js";\nimport "./real-dir-link/inner.js";\n',
    "real.ts": 'import "pg";\n',
    "real-dir/inner.ts": 'import "mysql2";\n',
  });
  fs.symlinkSync(path.join(dir, "real.ts"), path.join(dir, "link.ts"));
  fs.symlinkSync(path.join(dir, "real-dir"), path.join(dir, "real-dir-link"));
  const r = scan(path.join(dir, "entry.ts"), { root: dir });
  assert.equal(at(r, "uncertain", undefined, "symlink_not_followed").length, 2);
  assert.equal(at(r, "database").length, 0);
  assert.throws(() => scan(path.join(dir, "link.ts"), { root: dir }), (e) => e instanceof ScanRefused && e.code === "entry_symlink");
});

test("refuses directories, missing files, other extensions and entries outside the root", () => {
  const dir = fixture({ "a/x.ts": "export {};\n", "notes.txt": "hi\n", "b/y.ts": "export {};\n" });
  const code = (fn) => { try { fn(); } catch (e) { return e instanceof ScanRefused ? e.code : "other"; } return "none"; };
  assert.equal(code(() => scan(path.join(dir, "a"), { root: dir })), "entry_not_regular");
  assert.equal(code(() => scan(path.join(dir, "nope.ts"), { root: dir })), "entry_missing");
  assert.equal(code(() => scan(path.join(dir, "notes.txt"), { root: dir })), "entry_unsupported_extension");
  assert.equal(code(() => scan(path.join(dir, "b/y.ts"), { root: path.join(dir, "a") })), "entry_outside_root");
  assert.equal(code(() => scan(path.join(dir, "a/x.ts"), { root: dir, limits: { maxFileBytes: 2 } })), "entry_too_large");
});

test("type-only exports, require, CommonJS and parse errors are distinguished", () => {
  const dir = fixture({
    "entry.ts": [
      'export type { A } from "./types.js";',
      'export { b } from "./b.js";',
      'import { type C } from "./types.js";',
      'const cp = require("child_process");',
      'import "./legacy.cjs";',
      'import "./broken.ts";',
      "const dir = __dirname;",
    ].join("\n"),
    "types.ts": 'import "pg";\nexport type A = 1; export type C = 2;\n',
    "b.ts": "export const b = process.exit;\n",
    "legacy.cjs": "module.exports = {};\n",
    "broken.ts": 'import { from "x"\n',
  });
  const r = scan(path.join(dir, "entry.ts"), { root: dir });
  assert.equal(at(r, "type_only").length, 1);
  assert.equal(at(r, "uncertain", 3, "inline_types").length, 1);
  assert.equal(at(r, "database").length, 1, "inline type specifiers may preserve module evaluation");
  assert.equal(r.imports.find((item) => item.line === 4).via, "require");
  assert.equal(at(r, "process", 4)[0].module, "child_process");
  assert.equal(r.findings.filter((f) => f.file === "b.ts" && f.code === "process_control").length, 1);
  assert.equal(r.findings.filter((f) => f.file === "legacy.cjs").length, 0);
  assert.equal(r.findings.filter((f) => f.file === "broken.ts" && f.code === "parse_error").length, 1);
  assert.equal(at(r, "local_files", 7, "module_location").length, 1);
});

test("file limit truncates and says so", () => {
  const dir = fixture(MAIN);
  const r = scan(path.join(dir, "app/entry.ts"), { root: path.join(dir, "app"), limits: { maxFiles: 2 } });
  assert.equal(r.truncated, true);
  assert.ok(at(r, "uncertain", undefined, "file_limit").length >= 1);
  assert.ok(r.files.length <= 2);
});

test("before/after example: the extracted calculation is clean, the owner keeps the IO", () => {
  const root = path.join(PKG, "example");
  const calc = scan(path.join(root, "after/allocate.ts"), { root });
  assert.deepEqual(calc.findings.map((f) => f.category), ["type_only"]);
  const owner = scan(path.join(root, "after/plan-report-job.ts"), { root });
  const io = owner.findings.filter((f) => ["database", "environment"].includes(f.category));
  assert.ok(io.length >= 2);
  assert.ok(io.every((f) => f.file === "after/plan-report-job.ts"));
  assert.ok(owner.files.some((f) => f.path === "after/allocate.ts"));
  const before = scan(path.join(root, "before/plan-report-job.ts"), { root });
  assert.equal(at(before, "database", 2, "module_import")[0].module, "pg");
  assert.deepEqual(at(before, "database", undefined, "sql_call").map((f) => f.line), [11, 27, 30]);
  assert.match(at(before, "environment")[0].message, /DATABASE_URL/);
});

test("CLI: JSON, text, exit codes and refusals without paths", () => {
  const dir = fixture(MAIN);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
  const j = run("app/entry.ts", "--root", "app", "--json");
  assert.equal(j.status, 1);
  assert.equal(JSON.parse(j.stdout).schemaVersion, 1);
  const t = run("app/entry.ts", "--root", "app");
  assert.match(t.stdout, /entry\.ts:3:1\s+database/);
  assert.ok(!t.stdout.includes(dir));
  const clean = spawnSync(process.execPath, [CLI, "example/after/allocate.ts", "--root", "example"], { cwd: PKG, encoding: "utf8" });
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /does not show/);
  const refused = run(dir, "--root", dir);
  assert.equal(refused.status, 2);
  assert.ok(!refused.stderr.includes(dir));
  assert.equal(run().status, 2);
});

test("@/ needs an explicit base under root, even with tsconfig paths", () => {
  const dir = fixture({
    "app/jobs/run.ts": 'import type { T } from "@/types";\nimport("@/dispatch");',
    "app/tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    "app/src/dispatch.ts": 'export * from "./render.js";',
    "app/src/render.tsx": 'import "node:fs"; import "server-only";',
    "app/src/types.ts": 'import "pg";',
  });
  const run = (...args) => spawnSync(process.execPath, [CLI, "app/jobs/run.ts", "--root", "app", "--json", ...args],
    { cwd: dir, encoding: "utf8" });
  const skipped = JSON.parse(run().stdout);
  assert.equal(skipped.files.length, 1);
  assert.match(at(skipped, "uncertain", 2, "unresolved_at_alias")[0].message, /--at-root/);
  const mapped = JSON.parse(run("--at-root", "./src/").stdout);
  assert.deepEqual(mapped.files.map((f) => f.path), ["jobs/run.ts", "src/dispatch.ts", "src/render.tsx"]);
  assert.equal(mapped.imports[0].target, null);
  assert.equal(mapped.imports[1].kind, "relative");
  assert.equal(mapped.imports[1].target, "src/dispatch.ts");
  assert.equal(mapped.imports[1].alias, "@/");
  assert.equal(mapped.counts.dynamic_loading, 1);
  assert.equal(mapped.counts.local_files, 1);
  assert.equal(at(mapped, "uncertain", 1, "server_only_marker")[0].module, "server-only");
  const refused = run("--at-root", dir);
  assert.equal(refused.status, 2);
  assert.equal(JSON.parse(refused.stdout).error.code, "invalid_at_root");
  assert.ok(!refused.stdout.includes(dir));
});

test("a re-export under another tsconfig can give @/ a different meaning", () => {
  const root = fixture({
    "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./worker/src/*"]}}}',
    "worker/src/job.ts": 'import "@/settings"; import "../../report/src/index.js";',
    "worker/src/settings.ts": 'export const settings = "worker";',
    "report/src/index.ts": 'export { settings } from "@/settings";',
    "report/src/settings.ts": 'export { existsSync as settings } from "node:fs";',
  });
  const run = () => scan(path.join(root, "worker/src/job.ts"), { root, atRoot: "worker/src" });
  const shared = run();
  assert.equal(shared.reviewRequired, false);
  fs.writeFileSync(path.join(root, "report/tsconfig.json"), '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}');
  const separate = run();
  assert.equal(separate.reviewRequired, true);
  assert.deepEqual(separate.imports, shared.imports);
  assert.deepEqual(separate.files, shared.files);
  assert.deepEqual(at(separate, "uncertain", 1, "alias_project_boundary").map((f) => f.file), ["report/src/index.ts"]);
  const report = scan(path.join(root, "report/src/index.ts"), { root, atRoot: "report/src" });
  assert.equal(report.counts.local_files, 1);
  assert.equal(report.counts.uncertain, 0);
});

test("a worker can keep the same formatter without loading the web entry", () => {
  const root = path.join(PKG, "example/worker");
  const read = (name) => scan(path.join(root, name + ".ts"), { root, atRoot: "src" });
  const before = read("before");
  const after = read("after");
  const markers = at(before, "uncertain", 1, "server_only_marker");
  assert.deepEqual(markers.map((f) => f.file), ["src/notifications/web.ts"]);
  for (const r of [before, after]) {
    assert.ok(r.files.some((file) => file.path === "src/notifications/subject.ts"));
  }
  assert.equal(after.reviewRequired, false);
  assert.equal(after.files.length, 2);
  const out = spawnSync(process.execPath, [CLI, "before.ts", "--at-root", "src"], { cwd: root, encoding: "utf8" });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /before\.ts:2:1 -> src\/notifications\/index\.ts:2:1\nsrc\/notifications\/web\.ts:1:1/);
  assert.ok(!out.stdout.includes(root));
});

test("--why filters locations, preserving other concerns, truncation and exit status", () => {
  const root = fixture({
    "worker.ts": 'import "pg"; import type { Item } from "server-only"; import("@/entry");',
    "src/entry.ts": 'export * from "./web"; import "@scope/mailer/send";',
    "src/web.ts": 'import "server-only";',
  });
  const run = (...args) => spawnSync(process.execPath, [CLI, "worker.ts", "--why", ...args],
    { cwd: root, encoding: "utf8" });
  const skipped = run("server-only");
  assert.equal(skipped.status, 1);
  assert.match(skipped.stdout, /0 matching findings/);
  assert.match(skipped.stdout, /--at-root/);
  const mapped = run("server-only", "--at-root", "src");
  assert.equal(mapped.status, 1);
  assert.match(mapped.stdout, /1 matching finding\s/);
  assert.match(mapped.stdout, /worker\.ts:1:\d+ -> src\/entry\.ts:1:1\nsrc\/web\.ts:1:1/);
  assert.match(mapped.stdout, /database \(1\)/);
  assert.doesNotMatch(mapped.stdout, /"pg"|@scope/);
  const subpath = run("@scope/mailer", "--at-root", "src");
  assert.match(subpath.stdout, /1 matching finding\s/);
  assert.doesNotMatch(subpath.stdout, /server-only/);
  const cut = run("server-only", "--at-root", "src", "--max-files", "2");
  assert.equal(cut.status, 1);
  assert.match(cut.stdout, /TRUNCATED/);
  assert.match(cut.stdout, /0 matching findings/);
  for (const name of ["@scope/mailer/send", "./db", "node:fs", "x\ninvalid", ""]) {
    const result = run(name);
    assert.equal(result.status, 2);
    if (name) assert.ok(!result.stderr.includes(name));
  }
  const mixed = run("pg", "--json");
  assert.equal(mixed.status, 2);
  assert.equal(JSON.parse(mixed.stdout).error.code, "usage");
});

test("trace mixed dynamic and static imports from the root, including long chains", () => {
  const root = fixture({
    "worker.ts": 'import("@/layer-0");',
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
      [`layer-${i}.ts`, `import "./layer-${i + 1}";`])),
    "layer-10.ts": 'import "server-only"; import "./worker";',
  });
  const args = [CLI, "worker.ts", "--at-root", "."];
  const cmd = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  assert.equal(cmd.status, 1);
  assert.match(cmd.stdout, /earlier imports in --json/);
  const { files, imports } = scan(path.join(root, "worker.ts"), { root, atRoot: "." });
  assert.equal(imports[0].via, "dynamic");
  assert.equal(files.length, 12);
  assert.equal(files[0].importedBy, null);
  assert.equal(files.at(-1).importedBy.from, "layer-9.ts");
});

test("@/ shares relative resolution, cycles and budgets without mapping other aliases", () => {
  const root = fixture({
    "job.ts": 'require("@/lib"); import "./lib.js"; import "@scope/lib"; import "~/lib";',
    "lib.js": 'import "@/job";',
    "lib.ts": 'import "pg";',
  });
  const run = (limits) => scan(path.join(root, "job.ts"), { root, atRoot: ".", limits });
  const r = run();
  assert.deepEqual(r.cycles, [["job.ts", "lib.js"]]);
  assert.equal(r.files.length, 2);
  assert.equal(at(r, "uncertain", undefined, "ambiguous_import").length, 2);
  assert.equal(r.counts.database, 0);
  assert.equal(at(r, "unknown_import")[0].module, "@scope/lib");
  assert.equal(at(r, "uncertain", undefined, "unrecognised_specifier").length, 1);
  assert.equal(run({ maxFiles: 1 }).files.length, 1);
  assert.equal(run({ maxImports: 1 }).truncated, true);
});

test("@/ refuses invalid bases and preserves skipped paths without printing import literals", () => {
  const root = fixture({
    "job.ts": [
      'import "@/../outside";', 'import "@//outside";', 'import "@/data?private";',
      'import "@/node_modules/db";', 'import "@/link";', 'import "@/absent";',
    ].join("\n"),
    "outside.ts": 'import "pg";',
    "src/node_modules/db.ts": 'import "pg";',
  });
  fs.symlinkSync(path.join(root, "outside.ts"), path.join(root, "src/link.ts"));
  fs.symlinkSync(path.join(root, "src"), path.join(root, "alias"), "dir");
  const run = (atRoot) => scan(path.join(root, "job.ts"), { root, atRoot });
  for (const base of [null, 1, "", "..", "src/..", "src/node_modules", "alias", "absent", "job.ts"]) {
    assert.throws(() => run(base), { code: "invalid_at_root" });
  }
  const r = run("src");
  assert.deepEqual(r.findings.map((f) => f.code), ["unsupported_path", "unsupported_path", "unsupported_path",
    "excluded_path", "symlink_not_followed", "missing_file"]);
  assert.equal(r.files.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /private|outside\.ts/);
});

test("the scanner never runs source, loads configuration, or opens imported data", () => {
  const dir = fixture({
    "entry.mjs": [
      'import "./side.cjs";',
      'import "./data.json" with { type: "json" };',
      'import "./bundle.wasm";',
      'import "./addon.node";',
      'import "./node_modules/secret/index.js";',
      'import "./.env.js";',
      'import "./.git/misc.ts";',
      'import "#db";',
      'import "./missing.node";',
    ].join("\n"),
    "side.cjs": 'require("node:fs").writeFileSync(__dirname + "/sentinel", "executed"); throw Error("STOP");',
    "data.json": 'import "pg";',
    "bundle.wasm": 'import "pg";',
    "addon.node": 'import "pg";',
    "node_modules/secret/index.js": 'import "pg";',
    ".env.js": 'import "pg";',
    ".git/misc.ts": 'import "pg";',
    "package.json": '{"imports":{"#db":"./db.js"}}',
    "tsconfig.json": '{"files":["db.js"]}',
    "db.js": 'import "pg";',
  });
  const r = scan(path.join(dir, "entry.mjs"), { root: dir });
  assert.equal(fs.existsSync(path.join(dir, "sentinel")), false);
  assert.deepEqual(r.files.map((f) => f.path), ["entry.mjs", "side.cjs"]);
  assert.equal(r.counts.native, 2);
  assert.equal(r.counts.database, 0);
  assert.equal(at(r, "uncertain", undefined, "excluded_path").length, 3);
  assert.equal(at(r, "uncertain", 8, "package_imports_map").length, 1);
  assert.equal(at(r, "local_files", 2, "json_module").length, 1);
  assert.equal(at(r, "dynamic_loading", 3, "wasm_module").length, 1);
  for (const rel of ["node_modules/secret/index.js", ".env.js", ".git/misc.ts"]) {
    assert.throws(() => scan(path.join(dir, rel), { root: dir }), { code: "entry_excluded" });
  }
});

test("refuses root symlinks including ancestors, dangling links, and non-regular targets", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks and FIFO");
  const dir = fixture({
    "real/app/job.ts": 'import "./dangling.js"; import "./pipe.js"; import "../../escape.js";',
    "escape.js": 'import "pg";',
  });
  const real = path.join(dir, "real");
  const app = path.join(real, "app");
  const alias = path.join(dir, "alias");
  fs.symlinkSync(real, alias, "dir");
  fs.symlinkSync("absent", path.join(app, "dangling.js"));
  assert.equal(spawnSync("mkfifo", [path.join(app, "pipe.js")]).status, 0);
  for (const root of [alias, path.join(alias, "app")]) {
    assert.throws(() => scan(path.join(alias, "app/job.ts"), { root }), { code: "root_symlink" });
  }
  const r = scan(path.join(app, "job.ts"), { root: app });
  assert.deepEqual(r.findings.map((f) => f.code), ["symlink_not_followed", "non_regular_target", "outside_root"]);
  assert.equal(r.files.length, 1);
  assert.throws(() => scan(path.join(app, "pipe.js"), { root: app }), { code: "entry_not_regular" });
});

test("resolves re-exports, lazy imports, import equals and static CommonJS transitively", () => {
  const dir = fixture({
    "job.mts": 'export * from "./barrel.mjs";\nimport data = require("./store.cjs");\nimport(`./lazy.js`);',
    "barrel.mts": 'export { main } from "./lib";',
    "lib/index.ts": 'export const main = () => process.env.MODE;',
    "store.cts": 'const db = module.require("./db");',
    "db.js": 'const pool = require("pg");',
    "lazy.ts": 'require("./db");\nfetch("https://example.invalid");',
  });
  const report = scan(path.join(dir, "job.mts"), { root: dir });
  assert.equal(report.files.length, 6);
  assert.equal(report.counts.database, 1);
  assert.equal(report.counts.environment, 1);
  assert.equal(report.counts.network, 1);
  assert.deepEqual(report.files.find((f) => f.path === "db.js").importedBy, { from: "store.cts", line: 1, column: 12 });
  assert.equal(report.imports.filter((i) => i.target === "db.js").length, 2);
  assert.ok(report.advice.database.includes("version"));
  assert.equal(report.reviewRequired, true);
});

test("scope-aware global detection ignores local bindings, declarations, properties and type positions", () => {
  const dir = fixture({
    "job.ts": [
      'import type { T } from "../private.ts";',
      'type Host = typeof process.env;',
      'function f(process: any, fetch: any, require: any) { process.env.NAME; fetch(); require("pg"); }',
      'function g({Worker, __dirname}: any) { new Worker(__dirname); }',
      'const host = { fetch() {}, process: { env: {} }, __filename: "sample" };',
      'host.fetch(); Object.keys(host.process.env); host.__filename;',
      'const globalThis = host; globalThis.fetch();',
      'function fetch() {} fetch();',
      'declare namespace Example { export type X = typeof process.env.KEY; }',
      'const { join } = require("node:path");',
    ].join("\n"),
  });
  const r = scan(path.join(dir, "job.ts"), { root: dir });
  assert.deepEqual(r.findings.map((f) => f.category), ["type_only"]);
  assert.equal(r.reviewRequired, false);
});

test("reports global aliases at the source reference without disclosing string arguments", () => {
  const dir = fixture({
    "job.ts": [
      'const { env: settings } = process;',
      'const request = globalThis["fetch"];',
      'new global.WebSocket(url);',
      'globalThis.process["env"]["sensitive-example"];',
      'process.getBuiltinModule("node:sqlite");',
      'const environment = import.meta.env;',
      'const currentFile = import.meta.url;',
      'const {fetch: send} = globalThis;',
      'const host = process;',
      'require(moduleName);',
      'const dir = __dirname;',
      'const worker = new globalThis.Worker(url);',
      'eval(code);',
    ].join("\n"),
  });
  const r = scan(path.join(dir, "job.ts"), { root: dir });
  assert.equal(r.counts.environment, 3);
  assert.equal(r.counts.network, 3);
  assert.equal(r.counts.database, 1);
  assert.equal(r.counts.local_files, 2);
  assert.equal(r.counts.process, 2);
  assert.equal(r.counts.dynamic_loading, 3);
  assert.ok(!JSON.stringify(r).includes("sensitive-example"));
});

test("resolution collisions and package entry maps never silently produce a clean result", () => {
  const dir = fixture({
    "job.ts": 'import "./work";\nimport "./pkg";\nimport "./declaration.d.ts";',
    "work.js": "export {};",
    "work.ts": 'import "pg";',
    "pkg/index.js": "export {};",
    "pkg/package.json": '{"main":"other.js"}',
    "declaration.d.ts": 'declare const unused: string;',
  });
  const r = scan(path.join(dir, "job.ts"), { root: dir });
  assert.equal(r.reviewRequired, true);
  assert.equal(at(r, "uncertain", undefined, "ambiguous_import").length, 2);
  assert.deepEqual(r.files.map((f) => f.path), ["job.ts", "work.js", "pkg/index.js"]);
  assert.equal(at(r, "uncertain", 3, "declaration_file").length, 1);
  assert.throws(() => scan(path.join(dir, "declaration.d.ts"), { root: dir }), { code: "entry_unsupported_extension" });
});

test("limits are enforced before reading and partial reports always require review", () => {
  const dir = fixture({
    "job.ts": 'import "./child.js";',
    "child.ts": 'import "pg";\n'.repeat(100),
    "types.ts": 'import type { A } from "./a.js";\nimport type { B } from "./b.js";',
    "plain.ts": 'import "node:path";\nimport "node:util";',
  });
  for (const [entry, limits, code] of [
    ["job.ts", { maxTotalBytes: 25 }, "byte_limit"],
    ["job.ts", { maxFileBytes: 25 }, "file_too_large"],
    ["types.ts", { maxFindings: 1 }, "finding_limit"],
    ["plain.ts", { maxImports: 1 }, "import_limit"],
  ]) {
    const r = scan(path.join(dir, entry), { root: dir, limits });
    assert.equal(r.truncated, true);
    assert.equal(r.reviewRequired, true);
    assert.equal(r.findings.at(-1).code, code);
    assert.equal(r.counts.database, 0);
    assert.ok(r.files.reduce((sum, f) => sum + (f.bytes ?? 0), 0) <= r.limits.maxTotalBytes);
  }
  for (const value of [0, -1, 0.1, Infinity, 10001, "2", null]) {
    assert.throws(() => scan(path.join(dir, "job.ts"), { root: dir, limits: { maxFiles: value } }), { code: "invalid_limit" });
  }
  assert.throws(() => scan(path.join(dir, "job.ts"), { root: dir, limits: { misspelt: 5 } }), { code: "invalid_limit" });
});

test("separate cycles, a self-loop and a deep acyclic import chain", () => {
  const files = {
    "start.ts": 'import "./a"; import "./other"; import "./self"; import "./s0";',
    "a.ts": 'import "./z";',
    "z.ts": 'import "./b";',
    "b.ts": 'import "./a";',
    "other.ts": 'import "./thing";',
    "thing.ts": 'import "./other";',
    "self.ts": 'import "./self";',
  };
  for (let i = 0; i < 250; i++) files[`s${i}.ts`] = i < 249 ? `import "./s${i + 1}.js";` : 'import "pg";';
  const dir = fixture(files);
  const r = scan(path.join(dir, "start.ts"), { root: dir });
  assert.equal(r.files.length, 257);
  assert.deepEqual(r.cycles, [["a.ts", "b.ts", "z.ts"], ["other.ts", "thing.ts"], ["self.ts"]]);
  assert.equal(at(r, "database")[0].file, "s249.ts");
  assert.equal(r.truncated, false);
});

test("JSON handles long pipe output, refusals and invalid options without leaking inputs", () => {
  const dir = fixture({
    "job.ts": [
      'import "https://example.invalid/private-token";',
      'import "./missing.js?token=private-token";',
      'import "/path/private-token.js";',
      'import "./private-token-missing.ts";',
      'import "pg";'.repeat(1000),
    ].join("\n"),
  });
  const run = (...args) => spawnSync(process.execPath, [CLI, "--json", ...args], { cwd: dir, encoding: "utf8" });
  const result = run("job.ts");
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).counts.database, 1000);
  assert.ok(!result.stdout.includes("private-token"));
  for (const args of [["private-token.ts"], ["--max-files", "1e3", "job.ts"], ["--private-token"]]) {
    const refusal = run(...args);
    assert.equal(refusal.status, 2);
    assert.ok(JSON.parse(refusal.stdout).error.code);
    assert.ok(!refusal.stdout.includes("private-token"));
  }
});

test("module names, scoped clients and built-ins are classified without relying on package installation", () => {
  const dir = fixture({
    "job.js": [
      'import "node:fs/promises";',
      'import "node:sqlite";',
      'import "node:worker_threads";',
      'import "@aws-sdk/client-dynamodb";',
      'import "@aws-sdk/client-s3";',
      'import "@aws-sdk/types";',
      'import "@swc/helpers/_/_extends";',
      'import "@swc/core";',
      'import "better-sqlite3";',
      'import "dotenv/config";',
      'import "node:path";',
      'import "unclassified/subpath";',
    ].join("\n"),
  });
  const r = scan(path.join(dir, "job.js"), { root: dir });
  assert.equal(r.counts.local_files, 1);
  assert.equal(r.counts.database, 3);
  assert.equal(r.counts.native, 2);
  assert.equal(r.counts.environment, 1);
  assert.equal(r.counts.network, 1);
  assert.equal(r.counts.process, 1);
  assert.deepEqual(at(r, "unknown_import").map((f) => f.module), ["@aws-sdk/types", "@swc/helpers", "unclassified"]);
});

test("invalid UTF-8 and deeply nested syntax stay visible as incomplete analysis", () => {
  const dir = fixture({
    "job.js": 'import "./deep.js"; import "./bytes.js";',
    "deep.js": "(".repeat(20000) + "null" + ")".repeat(20000),
    "bytes.js": Buffer.from([0xff, 0xba, 0xfc]),
  });
  const r = scan(path.join(dir, "job.js"), { root: dir });
  assert.equal(r.reviewRequired, true);
  assert.equal(r.truncated, true);
  assert.deepEqual(r.findings.map((f) => f.code), ["file_unreadable", "syntax_limit"]);
  assert.deepEqual(r.files.map((f) => f.status), ["parsed", "partial", "unreadable"]);
});

test("SQL passed to a supplied client leaves locations without literals", () => {
  const root = fixture({ "job.ts": [
    "export async function run(db: any, tx?: any) {",
    '  await (tx ?? db).query("SELECT foo FROM private_table" + (tx ? " FOR SHARE" : ""));',
    "  await db.execute(`update private_table SET value = ${2}`);",
    "  await db['query']({ text: 'delete from private_table' });",
    "  await tx?.query('rollback');",
    "  db.prepare('insert into private_table values (?)');",
    "  await db.query('select a color');",
    "  await db.query('{ viewer { name } }');",
    "  console.log('select * from private_table');",
    "}",
  ].join("\n") });
  const r = scan(path.join(root, "job.ts"), { root });
  assert.equal(r.reviewRequired, true);
  assert.deepEqual(at(r, "database", undefined, "sql_call").map((f) => f.line), [2, 3, 4, 5, 6]);
  assert.doesNotMatch(JSON.stringify(r), /private_table|foo|FOR SHARE|viewer/);
});

test("tagged SQL on a supplied client or Prisma raw method is located without query text", () => {
  const root = fixture({
    "job.ts": [
      "export async function run(sql: any, db: any, prisma: any, Prisma: any, cols: string[]) {",
      "  await sql`select id from private_table where id = ${'hidden'}`;",
      "  await db.sql<Row[]>`  INSERT INTO private_table ${sql({ a: 1 })}`;",
      "  await (db as any)['sql']`update ${sql('private_table')} set a = 1`;",
      "  await sql`select ${sql(cols)} from private_table`;",
      "  await prisma.$queryRaw`SELECT * FROM private_table WHERE id = ${1}`;",
      "  await prisma.$executeRaw(Prisma.sql`DELETE FROM private_table`);",
      "  await db.query(SQL`select 1`);",
      "  const where = sql`and id = ${'hidden'}`;",
      "  await sql`${where}`; await sql`hello ${'hidden'}`;",
      "  dedent`select * from private_table`; console.log(`delete from private_table`);",
      "  await prisma.$queryRaw`select ${process.env.REPORT_SCOPE}, ${'hidden'}`;",
      "  return [db.sql, sql.unsafe];",
      "}",
    ].join("\n"),
    "plain.js": "const label = `select ${'hidden'} from the list`; html`<p>delete from cart</p>`; css`select { color: red }`;",
  });
  const r = scan(path.join(root, "job.ts"), { root });
  assert.equal(r.reviewRequired, true);
  assert.deepEqual(at(r, "database", undefined, "sql_tag").map((f) => f.line), [2, 3, 4, 5, 6, 7, 8, 12]);
  assert.equal(at(r, "database", 7, "sql_tag")[0].column, 28);
  assert.equal(r.counts.database, 8, "no duplicate sql_call or orm_call findings");
  assert.equal(at(r, "environment", 12, "env_access").length, 1);
  assert.doesNotMatch(JSON.stringify(r), /private_table|hidden|cols/);
  assert.equal(scan(path.join(root, "plain.js"), { root }).reviewRequired, false);
});

test("locates Prisma-style calls without exposing model names or arguments", () => {
  const root = fixture({ "job.ts": [
    'import type { PrismaClient } from "@prisma/client";',
    "async function run(prisma: PrismaClient, context: any) {",
    "  await prisma.privateRecord.deleteMany({ where: { id: 'hidden' } });",
    '  await (context.entities["PrivateRecord"]!).upsert({});',
    '  await context.prisma?.privateRecord["findUniqueOrThrow"]({});',
    "  await context.entities.PrivateRecord.count({});",
    "}",
  ].join("\n") });
  const r = scan(path.join(root, "job.ts"), { root });
  assert.equal(r.reviewRequired, true);
  assert.deepEqual(at(r, "database", undefined, "orm_call").map((f) => f.line), [3, 4, 5, 6]);
  assert.doesNotMatch(JSON.stringify(r), /privateRecord|hidden/i);
});

test("ordinary collection methods and uncalled references do not trigger ORM findings", () => {
  const root = fixture({ "job.js": [
    "cache.rows.delete(id); cache.entities.Row.update({});",
    "context.entities.items.count(); context.entities.Row.map(fn);",
    "prisma.account.findMany;",
  ].join("\n") });
  assert.equal(scan(path.join(root, "job.js"), { root }).reviewRequired, false);
});

test("workflow service clients are network dependencies outside the calculation", () => {
  const root = fixture({ "job.js": 'import "@primitivesystemsdev/sdk"; import "@trigger.dev/sdk/v3"; import "inngest";' });
  assert.equal(scan(path.join(root, "job.js"), { root }).counts.network, 3);
});

test("bytes read before a UTF-8 failure count against the total", () => {
  const entry = 'import "./bad.js"; import "./next.js";';
  const bad = Buffer.alloc(128, 0xff);
  const root = fixture({ "job.ts": entry, "bad.js": bad, "next.js": 'import "pg";' });
  const maxTotalBytes = Buffer.byteLength(entry) + bad.length;
  const r = scan(path.join(root, "job.ts"), { root, limits: { maxTotalBytes } });
  assert.equal(r.truncated, true);
  assert.deepEqual(r.files.map((f) => f.status), ["parsed", "unreadable", "byte_limit"]);
  assert.equal(r.files[1].bytes, bad.length);
  assert.equal(r.counts.database, 0);
});

test("environment configuration prefixes are excluded even when supplied as the root", () => {
  const root = fixture({
    "job.ts": 'import "./.envrc/settings.js"; import "./.envvars.js"; import "./env.ts";',
    ".envrc/settings.js": 'import "pg";',
    ".envvars.js": 'import "pg";',
    "env.ts": "export {};",
  });
  const r = scan(path.join(root, "job.ts"), { root });
  assert.deepEqual(r.files.map((f) => f.path), ["job.ts", "env.ts"]);
  assert.equal(at(r, "uncertain", undefined, "excluded_path").length, 2);
  const nested = path.join(root, ".envrc");
  assert.throws(() => scan(path.join(nested, "settings.js"), { root: nested }), { code: "root_excluded" });
});

test("interfaces and implements clauses are erased while class bases are evaluated", () => {
  const root = fixture({ "job.ts": [
    'export {}; interface Worker {}',
    'interface Job extends Worker {}',
    'class Plan implements Worker {}',
    'class Active extends Worker {}',
    'const Other = class extends globalThis.Worker {};',
  ].join("\n") });
  const r = scan(path.join(root, "job.ts"), { root });
  assert.deepEqual(r.findings.map((f) => [f.line, f.code]), [[4, "worker_constructor"], [5, "worker_constructor"]]);
});
