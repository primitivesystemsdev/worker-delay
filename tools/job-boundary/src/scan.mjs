import { classifySpecifier } from "./modules.mjs";
import { sourceTree, ScanRefused } from "./source.mjs";
import { analyze } from "./syntax.mjs";

export { classifySpecifier, ScanRefused };
export const SCHEMA_VERSION = 1;
export const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 300,
  maxFileBytes: 1_048_576,
  maxTotalBytes: 16_777_216,
  maxFindings: 2_000,
  maxImports: 5_000,
});
const MAXIMUM = { maxFiles: 10_000, maxFileBytes: 4_194_304, maxTotalBytes: 67_108_864, maxFindings: 10_000, maxImports: 20_000 };
export const NOTICE =
  "A static scan does not show whether a job is safe to move. Check runtime configuration, package internals and replay behaviour.";

const ADVICE = {
  network: "Confirm egress and timeouts. Use idempotency keys for external writes that may be retried.",
  database: "Keep tenant checks and writes with the owner. Pass a versioned snapshot and commit the result once per job version.",
  environment: "Check which settings the worker needs. Provision secrets separately from job data.",
  local_files: "Package required assets or pass a durable reference. Verify paths in a fresh working directory.",
  native: "Check the target OS, architecture and Node ABI. Try loading the dependency on a matching worker.",
  dynamic_loading: "Enumerate runtime targets and check that the worker bundle includes them.",
  process: "Check process permissions, signals, subprocess support and shutdown behaviour on the worker.",
  unknown_import: "Inspect unclassified modules for initialization side effects and dependencies on the host.",
  type_only: null,
  missing_file: "Check spelling, generated files and build output. Rescan the actual entry you deploy.",
  cycle: "Check initialization order in the deployed module format. A cycle alone may be harmless.",
  outside_root: "Choose a common trusted source root or review the external dependency separately.",
  uncertain: "Resolve the reported gaps or inspect the affected code manually before relying on this scan.",
};
export const CATEGORIES = Object.freeze(Object.keys(ADVICE));
const GAPS = {
  unmapped_alias: ["uncertain", "unresolved_at_alias", "@/ import skipped. Use --at-root src if @/ maps to src under the scan root."],
  outside: ["outside_root", "outside_root", "relative path leaves the root"],
  symlink: ["uncertain", "symlink_not_followed", "path contains a symlink. Inspect its real target separately."],
  non_regular: ["uncertain", "non_regular_target", "target is not a regular file"],
  unreadable: ["uncertain", "file_unreadable", "cannot inspect the import path"],
  excluded: ["uncertain", "excluded_path", "target is excluded or the path exceeds scan limits"],
  unsupported: ["uncertain", "unsupported_path", "nonstandard local path. Check URL encoding or loader options."],
  manifest: ["uncertain", "directory_manifest", "directory entry may depend on package.json. Check its runtime entry."],
  missing: ["missing_file", "missing_file", "no matching local source file found"],
  declaration: ["uncertain", "declaration_file", "declaration file has no runtime implementation"],
};

function validatedLimits(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ScanRefused("invalid_limit", "expected a limits object");
  const limits = { ...DEFAULT_LIMITS };
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(limits, name) || !Number.isSafeInteger(value) || value < 1 || value > MAXIMUM[name]) {
      throw new ScanRefused("invalid_limit", "unknown or out-of-range scan limit");
    }
    limits[name] = value;
  }
  return limits;
}

const start = { line: 1, column: 1 };
const stop = Symbol("budget exhausted");
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function scan(entry, { root = process.cwd(), atRoot, limits: input } = {}) {
  const limits = validatedLimits(input);
  const tree = sourceTree(entry, root, limits, atRoot);
  const findings = [];
  const imports = [];
  const files = [];
  const queue = new Map([[tree.entry, null]]);
  let totalBytes = 0;
  let truncated = false;

  function add(file, pos, category, code, message, extra) {
    if (findings.length >= limits.maxFindings) {
      truncated = true;
      findings[limits.maxFindings - 1] = {
        file, ...pos, category: "uncertain", code: "finding_limit", message: "finding limit reached. Scan stopped.",
      };
      throw stop;
    }
    findings.push({ file, ...pos, category, code, message, ...extra });
  }

  function dependency(file, pos, spec, via, typeOnly, inlineOnly) {
    if (imports.length >= limits.maxImports) {
      truncated = true;
      add(file, pos, "uncertain", "import_limit", "import limit reached. Scan stopped.");
      throw stop;
    }
    const info = classifySpecifier(spec);
    const rec = { from: file, ...pos, via, typeOnly, kind: info.kind, target: info.name ?? null };
    if (spec.startsWith("@/")) rec.alias = "@/";
    imports.push(rec);
    const report = (...args) => add(file, pos, ...args);
    if (typeOnly) return report("type_only", "type_only", "type-only declaration. Target skipped.");
    if (inlineOnly) {
      report("uncertain", "inline_types", "inline type specifiers can retain side effects. Use import type or export type for erasure.");
    }

    if (info.kind === "relative" || rec.alias) {
      const resolved = tree.resolve(file, spec);
      if (resolved.status === "asset" || resolved.status === "missing") {
        if (spec.endsWith(".node") || resolved.suffix === ".node") report("native", "native_addon", "references a native addon");
        else if (spec.endsWith(".json") || resolved.suffix === ".json") report("local_files", "json_module", "references local JSON data");
        else if (spec.endsWith(".wasm")) report("dynamic_loading", "wasm_module", "references WebAssembly code");
        else if (resolved.status === "asset") report("local_files", "non_source_import", "references a non-source file");
        if (resolved.status === "asset") return;
      }
      if (resolved.status !== "source") return report(...GAPS[resolved.status]);
      rec.kind = "relative";
      rec.target = resolved.path;
      if (resolved.crossProject) report("uncertain", "alias_project_boundary",
        "another tsconfig may map @/ differently. Scan this package with its own --at-root and compare with the worker build.");
      if (resolved.ambiguous) report("uncertain", "ambiguous_import", "multiple resolution options. Check the deployed path against the selected source.");
      if (!queue.has(rec.target)) {
        if (queue.size >= limits.maxFiles) {
          truncated = true;
          report("uncertain", "file_limit", "file limit reached. Target skipped.");
          return;
        }
        queue.set(rec.target, { from: file, ...pos });
      }
      return;
    }
    if (spec === "server-only") {
      report("uncertain", "server_only_marker",
        'imports "server-only". A plain Node worker can fail during module loading. Keep the web guard and import the shared logic separately.',
        { module: "server-only" });
      return;
    }
    if (info.kind === "builtin" || info.kind === "package") {
      const what = info.kind === "builtin" ? "Node built-in" : "package";
      for (const category of info.categories) {
        const unknown = category === "unknown_import";
        report(category, unknown ? "unclassified_module" : "module_import",
          `${unknown ? "unclassified" : "imports"} ${what} "${info.name}"`, { module: info.name });
      }
      return;
    }
    if (info.kind === "absolute") return report("outside_root", "absolute_specifier", "absolute path or file URL skipped");
    if (info.kind === "url") return report("dynamic_loading", "url_specifier", "URL import skipped");
    if (info.kind === "subpath_import") return report("uncertain", "package_imports_map", "package import alias. Check the imports map.");
    report("uncertain", "unrecognised_specifier", "unrecognised module specifier");
  }

  function scanFile(name, importedBy) {
    const file = { path: name, importedBy };
    files.push(file);
    const data = tree.read(name, limits.maxTotalBytes - totalBytes);
    // Malformed input still consumed the read budget.
    if (data.size !== undefined) {
      totalBytes += data.size;
      file.bytes = data.size;
    }
    if (data.error) {
      file.status = data.error;
      if (data.error === "unreadable") {
        add(name, start, "uncertain", "file_unreadable", "cannot read as a regular UTF-8 file");
      } else {
        truncated = true;
        const total = data.error === "byte_limit";
        add(name, start, "uncertain", total ? "byte_limit" : "file_too_large",
          total ? "total byte limit would be exceeded. File skipped." : "file exceeds the per-file byte limit");
      }
      return;
    }
    file.status = "partial";
    try {
      file.status = analyze(name, data.text, (...args) => add(name, ...args), (...args) => dependency(name, ...args));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      truncated = true;
      add(name, start, "uncertain", "syntax_limit", "syntax nesting exceeds parser limits");
    }
  }

  let cycles = [];
  try {
    // Map iteration visits newly enqueued files in breadth-first order.
    for (const [name, importedBy] of queue) scanFile(name, importedBy);
    cycles = findCycles(imports);
    for (const members of cycles) {
      const group = new Set(members);
      const from = members[0];
      const edge = imports.find((item) => item.kind === "relative" && item.from === from && group.has(item.target));
      add(from, { line: edge.line, column: edge.column }, "cycle", "import_cycle",
        `import cycle involving ${members.length} file(s), including ${edge.target}`, { members });
    }
  } catch (error) {
    if (error !== stop) throw error;
  }

  findings.sort((a, b) => compare(a.file, b.file) || a.line - b.line || a.column - b.column || compare(a.category, b.category));
  const counts = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  for (const finding of findings) counts[finding.category]++;
  const advice = Object.fromEntries(Object.entries(ADVICE).filter(([key, value]) => counts[key] && value));
  return {
    schemaVersion: SCHEMA_VERSION,
    tool: "job-boundary",
    entry: tree.entry,
    reviewRequired: truncated || findings.length > counts.type_only,
    files, imports, findings, cycles, counts, advice, truncated, limits, notice: NOTICE,
  };
}

// Iterative Kosaraju traversal keeps long chains off the JavaScript call stack.
// Each group is a sorted set of members, not a purported sequence of edges.
function findCycles(imports) {
  const forward = new Map();
  const reverse = new Map();
  for (const { kind, from, target } of imports) {
    if (kind !== "relative" || !target) continue;
    if (!forward.has(from)) forward.set(from, []);
    if (!reverse.has(target)) reverse.set(target, []);
    forward.get(from).push(target);
    reverse.get(target).push(from);
  }

  const seen = new Set();
  const order = [];
  for (const root of forward.keys()) {
    const stack = [[root, false]];
    while (stack.length) {
      const [file, done] = stack.pop();
      if (done) { order.push(file); continue; }
      if (seen.has(file)) continue;
      seen.add(file);
      stack.push([file, true]);
      for (const target of forward.get(file) ?? []) stack.push([target, false]);
    }
  }

  const cycles = [];
  for (const root of order.reverse()) {
    if (!seen.has(root)) continue;
    const members = [];
    const stack = [root];
    while (stack.length) {
      const file = stack.pop();
      if (!seen.delete(file)) continue;
      members.push(file);
      for (const source of reverse.get(file) ?? []) stack.push(source);
    }
    if (members.length > 1 || forward.get(root)?.includes(root)) cycles.push(members.sort());
  }
  return cycles.sort((a, b) => compare(a[0], b[0]));
}
