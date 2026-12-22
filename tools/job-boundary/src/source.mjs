import fs from "node:fs";
import path from "node:path";

export class ScanRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ScanRefused";
    this.code = code;
  }
}

const SOURCE = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"];
const SUFFIXES = [...SOURCE, ".json", ".node"];
const SOURCE_ALTERNATIVES = {
  ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"],
};
const DECLARATION = /\.d\.[cm]?ts$/i;
const EXCLUDED = /^(?:\.env|(?:node_modules|\.git|\.npmrc|\.ssh)$)/i;
const INVALID = /[\x00-\x1f\x7f-\x9f\\:\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const posix = (name) => name.split(path.sep).join("/");
const outside = (rel) => rel === ".." || rel.startsWith("../") || path.isAbsolute(rel);
const restricted = (rel) =>
  rel.length > 1024 || INVALID.test(rel) || rel.split("/").length > 64 ||
  rel.split("/").some((part) => EXCLUDED.test(part) || /[ .]$/.test(part));

// Check components before descending. macOS uses system aliases such as /var
// for its temp directory. Accept only those known aliases above the chosen root.
function checkRoot(root) {
  let current = path.parse(root).root;
  try {
    const components = root.slice(current.length).split(path.sep).filter(Boolean);
    for (const part of components) {
      current = path.join(current, part);
      if (EXCLUDED.test(part)) throw new ScanRefused("root_excluded", "choose a source directory outside excluded folders");
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() && process.platform === "darwin" && current !== root &&
          ["/tmp", "/var", "/etc"].includes(current) && fs.readlinkSync(current) === "private" + current) continue;
      if (stat.isSymbolicLink()) throw new ScanRefused("root_symlink", "use a real directory path without symlinks for root");
      if (!stat.isDirectory()) break;
      if (current === root) return;
    }
    if (!components.length && fs.lstatSync(root).isDirectory()) return;
  } catch (error) {
    if (error instanceof ScanRefused) throw error;
  }
  throw new ScanRefused("root_not_directory", "root must be an existing accessible directory");
}

export function sourceTree(entry, root, limits, atRoot) {
  if (typeof entry !== "string" || !entry || typeof root !== "string" || !root) {
    throw new ScanRefused("invalid_path", "entry and root must be nonempty paths");
  }
  const base = path.resolve(root);
  checkRoot(base);
  const entryRel = posix(path.relative(base, path.resolve(entry)));
  if (!entryRel || outside(entryRel)) throw new ScanRefused("entry_outside_root", "entry must be a file inside root");

  function inspect(rel) {
    if (outside(rel)) return { status: "outside" };
    if (restricted(rel)) return { status: "excluded" };
    let current = base;
    const parts = rel.split("/");
    for (const [i, part] of parts.entries()) {
      if (!part || part === "." || part === "..") return { status: "excluded" };
      current = path.join(current, part);
      let stat;
      try {
        stat = fs.lstatSync(current, { throwIfNoEntry: false });
      } catch {
        return { status: "unreadable" };
      }
      if (!stat) return { status: "missing" };
      if (stat.isSymbolicLink()) return { status: "symlink" };
      if (i === parts.length - 1) {
        if (stat.isFile()) return { status: "regular", path: rel, stat };
        return { status: stat.isDirectory() ? "directory" : "non_regular" };
      }
      if (!stat.isDirectory()) return { status: "missing" };
    }
  }

  if (atRoot !== undefined) {
    const invalid = new ScanRefused("invalid_at_root", "choose an existing @/ directory relative to root, without symlinks");
    if (typeof atRoot !== "string" || atRoot.length > 1024 || /[?#%]/.test(atRoot)) throw invalid;
    atRoot = atRoot.replace(/\/$/, "").replace(/^\.\//, "");
    if (atRoot !== "." && inspect(atRoot).status !== "directory") throw invalid;
  }

  const first = inspect(entryRel);
  if (first.status === "symlink") throw new ScanRefused("entry_symlink", "entry or an enclosing folder is a symlink");
  if (first.status === "missing") throw new ScanRefused("entry_missing", "entry file does not exist");
  if (first.status === "excluded") throw new ScanRefused("entry_excluded", "choose a source path outside excluded folders");
  if (first.status !== "regular") throw new ScanRefused("entry_not_regular", "entry must be an accessible regular file");
  if (!SOURCE.includes(path.posix.extname(entryRel)) || DECLARATION.test(entryRel)) {
    throw new ScanRefused("entry_unsupported_extension", "entry must be a JS or TS source file, excluding declarations");
  }
  if (first.stat.size > limits.maxFileBytes) throw new ScanRefused("entry_too_large", "entry exceeds maxFileBytes");

  function read(rel, remaining) {
    const checked = inspect(rel);
    if (checked.status !== "regular") return { error: "unreadable" };
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd;
    let size = 0;
    try {
      fd = fs.openSync(path.join(base, rel), flags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.dev !== checked.stat.dev || stat.ino !== checked.stat.ino) return { error: "unreadable" };
      if (stat.size > limits.maxFileBytes) return { error: "too_large" };
      if (stat.size > remaining) return { error: "byte_limit" };
      const buf = Buffer.alloc(stat.size);
      while (size < stat.size) {
        const n = fs.readSync(fd, buf, size, stat.size - size, size);
        if (!n) return { error: "unreadable", size };
        size += n;
      }
      return { size, text: new TextDecoder("utf-8", { fatal: true }).decode(buf) };
    } catch {
      return { error: "unreadable", size };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // Compare enclosing projects for explicit @/ mappings. Only check for a
  // config entry. Never read it, follow links or search above the scan root.
  const configDirs = new Map([[".", "."]]);
  function configDir(dir) {
    if (!configDirs.has(dir)) {
      const config = inspect(path.posix.join(dir, "tsconfig.json"));
      configDirs.set(dir, config.status === "missing" ? configDir(path.posix.dirname(dir)) : dir);
    }
    return configDirs.get(dir);
  }

  function resolve(from, spec) {
    if (spec.length > 1024 || INVALID.test(spec) || /[?#%]/.test(spec)) return { status: "unsupported" };
    let dir = path.posix.dirname(from);
    let crossProject = false;
    if (spec.startsWith("@/")) {
      if (atRoot === undefined) return { status: "unmapped_alias" };
      spec = spec.slice(2);
      // Reject navigation before join can collapse a skipped component.
      if (spec.split("/").some((part) => !part || part === "." || part === "..")) return { status: "unsupported" };
      crossProject = configDir(dir) !== configDir(path.posix.dirname(entryRel));
      dir = atRoot;
    }
    const rel = path.posix.join(dir, spec).replace(/\/$/, "");
    if (outside(rel)) return { status: "outside" };
    const exact = rel === "." ? { status: "directory" } : inspect(rel);
    if (!["regular", "directory", "missing"].includes(exact.status)) return exact;

    const ext = path.posix.extname(rel);
    const alternatives = SOURCE_ALTERNATIVES[ext];
    const candidates = [];
    if (exact.status === "regular" && !spec.endsWith("/")) candidates.push(exact);
    let probes = [];
    let manifest = false;
    if (alternatives) {
      probes = alternatives.map((suffix) => rel.slice(0, -ext.length) + suffix);
    } else if (!SOURCE.includes(ext) && ![".json", ".wasm", ".node"].includes(ext)) {
      if (!spec.endsWith("/") && rel !== ".") probes = SUFFIXES.map((suffix) => rel + suffix);
      if (exact.status === "directory") {
        manifest = inspect(path.posix.join(rel, "package.json")).status !== "missing";
        probes.push(...SUFFIXES.map((suffix) => path.posix.join(rel, "index" + suffix)));
      }
    }
    for (const name of probes) {
      const result = inspect(name);
      if (result.status === "regular") candidates.push(result);
      else if (!["missing", "directory"].includes(result.status) && !candidates.length) return result;
    }
    if (!candidates.length) return { status: manifest ? "manifest" : "missing" };
    const target = candidates[0].path;
    const suffix = path.posix.extname(target);
    if (DECLARATION.test(target)) return { status: "declaration" };
    if (!SOURCE.includes(suffix)) return { status: "asset", suffix };
    return { status: "source", path: target, crossProject, ambiguous: candidates.length > 1 || manifest };
  }

  return { entry: entryRel, read, resolve };
}
