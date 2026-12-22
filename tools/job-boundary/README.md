# job-boundary

**What would have to travel with this Node job if it ran on a different worker?**

Start with a JavaScript or TypeScript entry file. Follow local imports and see which files need a database, network access, environment settings, local assets or a particular host. Each finding includes a source location. The report suggests checks for deployment and retries.

The scan runs offline. It needs no account, service, application dependencies or credentials. It parses source without executing it and sends no telemetry.

## Try it from a checkout

Use Node 22 or later. In this package directory, install the pinned TypeScript parser and scan the included example.

```sh
npm ci --ignore-scripts
node cli.mjs example/before/plan-report-job.ts --root example
# Exit 1 is expected here. The file imports pg and uses DATABASE_URL.
node cli.mjs example/after/allocate.ts --root example
# Exit 0. Only an explicit type import is visible.
npm test
npm run check:package
```

The final command packs and installs the tarball in a temporary consumer project. It verifies the CLI, ESM API and TypeScript declarations offline using npm's cache.

To install in another project, run `npm pack` here, then use the resulting archive in the target project. The checkout is marked private to prevent accidental publication.

```sh
npm install --save-dev --ignore-scripts /path/to/primitivesystemsdev-job-boundary-0.1.0.tgz
./node_modules/.bin/job-boundary src/jobs/report.ts --root .
./node_modules/.bin/job-boundary src/jobs/report.ts --root . --json > boundary.json
```

Both paths are relative to your current working directory. Set `--root` to the smallest trusted directory containing the entry and its local dependencies. Use `--max-files 100` to lower the file budget.

If `@/render` means `src/render` in this project, pass `--at-root src` or use `scan(entry, { root, atRoot: "src" })`. The directory is relative to the scan root. Use `.` for the root itself. Confirm the mapping against the worker build. Without it, runtime `@/` imports prompt review and are skipped.

Only the literal `@/` prefix is mapped. The scanner reads no path configuration. Use forward slashes and a path without empty, `.` or `..` segments after the prefix. Mapped sources follow the usual limits, exclusions and ambiguity checks. JSON import records mark the prefix with `alias` and list resolved sources as `relative`.

**Two packages can give `@/settings` different meanings.** One scan applies a single mapping. A re-export from another workspace can point at the worker’s settings in the scan while the build loads a different file.

The scanner flags a mapped source import with `alias_project_boundary` when the importing file and the entry have different nearest `tsconfig.json` locations inside the scan root. It only checks for a config file and keeps your mapping. Identical settings in separate configs can still trigger review. Run the scan again from the importing package with its own `--at-root` and compare the result with the worker build.

| Exit | Meaning |
| --- | --- |
| 0 | No visible runtime findings. Explicit type-only declarations are informational. |
| 1 | Review findings or incomplete coverage, including any truncation. A dependency may be intentional. |
| 2 | Invalid arguments, refused entry or scanner error. With `--json`, read `error.code` and `error.message` on stdout. |

## Why does a worker import web code?

The [reminder worker](example/worker/before.ts) needs a subject line. Its [import](example/worker/src/notifications/index.ts) also re-exports a web helper. The helper imports `server-only`. In this example the application maps `@/` to `src/`.

```sh
node cli.mjs example/worker/before.ts --root example/worker --at-root src
# Exit 1. The first two locations lead to the web helper.
node cli.mjs example/worker/after.ts --root example/worker --at-root src
# Exit 0. The worker now imports the formatter directly.
```

```text
Imported from before.ts:2:1 -> src/notifications/index.ts:2:1
src/notifications/web.ts:1:1  uncertain       imports "server-only". A plain Node worker can fail during module loading. Keep the web guard and import the shared logic separately.
```

The [revised worker](example/worker/after.ts) shares the same [formatter](example/worker/src/notifications/subject.ts). The [web helper](example/worker/src/notifications/web.ts) keeps its guard. A worker can run on a server without using the [React Server Components environment](https://nextjs.org/docs/app/getting-started/server-and-client-components#preventing-environment-poisoning). Its loader may select a different [package export](https://nodejs.org/api/packages.html#conditional-exports). Check the built entry in the actual worker image. A [TypeScript path mapping](https://www.typescriptlang.org/tsconfig/paths.html) alone does not change how Node loads a module.

The text report shows up to eight import sites on the first path found. In JSON, follow `files[].importedBy` to see longer paths and inspect `imports` for other routes. A conditional import or unused export can appear here even if your bundle drops it.

### Find one package in a large worker

```sh
node cli.mjs example/worker/before.ts --root example/worker --at-root src --why server-only
```

Use an exact package name, such as `pg` or `@scope/mailer`. The latter also matches imports from `@scope/mailer/send`. The text view shows matching locations, the first path to each file and category totals for the entire scan. Explicit type-only references are excluded. Omit `--why` to see other locations or request `--json` for the complete graph.

The exit code still covers the whole job. If you see zero matches and exit 1, check unresolved aliases, generated files and scan limits before trusting the absence of a package. The scanner never searches inside installed packages.

## Which calculation can move?

The [original processor](example/before/plan-report-job.ts) allocates warehouse capacity in priority order. Here is an excerpt from its scan.

```text
before/plan-report-job.ts:2:1  database        imports package "pg"
before/plan-report-job.ts:5:43  environment     uses environment variable DATABASE_URL
before/plan-report-job.ts:11:26  database        passes SQL-like text to a database method. Confirm the client and retry behavior.
```

Reading the loop reveals another issue. A retry after a crash increments progress for the same SKU again. The scanner identifies the client, environment access and query locations. It cannot infer the semantics of the SQL.

The [revised processor](example/after/plan-report-job.ts) reads a tenant-scoped snapshot, calls [allocate](example/after/allocate.ts) locally and writes a versioned result. It drops the per-SKU progress counter. A unique key on tenant, plan and source version prevents duplicate inserts. The source version is checked at the write statement's snapshot.

For example, with capacity 5 and two SKUs requesting 4 units each, the higher priority SKU gets 4 and the other gets 1. The result records 3 unmet units. Check the same snapshot against both implementations and retry the same version before moving the calculation. For a small job, the local call may already be the best option.

[Check the allocation result locally](example/README.md) before deciding. The optional example compares the same function in the application and a job bundle using synthetic inputs. One extra SKU pushes the result six bytes over the inline limit. The example runs code separately from the scanner.

## Programmatic use

```ts
import { scan, ScanRefused } from "@primitivesystemsdev/job-boundary";

try {
  const report = scan("src/jobs/report.ts", { root: ".", limits: { maxFiles: 100 } });
  for (const item of report.findings) {
    console.log(item.file, item.line, item.column, item.category, item.code);
  }
  if (report.reviewRequired) console.log(report.advice);
} catch (error) {
  if (!(error instanceof ScanRefused)) throw error;
  console.error(error.code, error.message);
}
```

The synchronous API returns the same [version 1 report](src/scan.d.mts) as `--json`. Paths are root-relative with forward slashes. Lines and UTF-16 columns start at one.

- `files` lists visited sources, status and first importer. Follow `importedBy` back to the entry.
- `imports` lists literal dependencies with their source locations and loading syntax. A target is a selected local path, module name or `null` when omitted. Computed loaders appear in `findings`.
- `findings`, `counts` and `advice` group observations by category. `cycles` contains sorted sets of mutually reachable files.
- `truncated` marks budget or parser-depth limits. Check `reviewRequired` for any actionable finding, including parse errors, unresolved targets and skipped files.

## What to inspect

| Category | Examples |
| --- | --- |
| `database` | PostgreSQL, Prisma, Redis, BullMQ, MongoDB, Node SQLite |
| `network` | HTTP clients, cloud SDK clients, global fetch, WebSocket |
| `environment` | process.env, import.meta.env, dotenv |
| `local_files` | fs, local assets, JSON imports, module location, process.cwd |
| `native` | sharp, bcrypt, native addons, process.dlopen |
| `dynamic_loading` | lazy imports, computed require, eval, URLs, WebAssembly |
| `process` | subprocesses, workers, host and process state |
| `unknown_import` | Unclassified package or built-in |
| `type_only` | Explicit import type and export type, skipped |
| `missing_file`, `outside_root`, `uncertain`, `cycle` | Resolution gaps, skipped paths, parser errors, limits and cycles |

## Scope and privacy

- The scanner visits whole files, including unused functions and conditional branches. A client import is evidence to review. It cannot establish that the job calls the client.
- It follows relative JS/TS imports, re-exports, literal `import()`, `require()`, `module.require()` and TS import assignments. It tries exact paths, common TS source equivalents for JS suffixes, extensionless files and directory indexes. It prefers JavaScript when both JS and TS match and reports ambiguity. Verify the deployed output when using transpilers, aliases or bundlers.
- Explicit `import type` and `export type` declarations are skipped. Inline forms such as `import { type T }` can preserve runtime side effects with verbatim module syntax. The scanner follows these and flags the uncertainty.
- A `sql_call` finding flags a SQL-like literal at a method such as `client.query()`, even when the application supplies the client. It inspects the first 384 characters for common statements and omits the text from the report. A matching call is a clue. Verify the receiver. Generated SQL, comments and uncommon statements can evade this check.
- A `sql_tag` finding flags a statement in a template tagged `sql`, `SQL`, `$queryRaw` or `$executeRaw`, including properties like `db.sql`. A tag can just build a query. Check where the caller executes it. Aliases, helpers and fragments can escape detection. The SQL check replaces interpolations with placeholders. The scanner still visits expressions separately and may report other dependencies such as environment variable names.
- An `orm_call` finding marks a known model method on a client named `prisma` or a capitalized model under `context.entities` or `ctx.entities`. Check whether the call reads a changing snapshot or repeats a write on retry. A mock can match too. Aliases and dynamically selected models can be missed. Model names and arguments are omitted.
- The scanner binds names within one file to reduce false positives from local variables. It cannot follow arbitrary aliases, computed properties, dependency injection or generated code. It does not test determinism, replay safety, runtime compatibility or cost.
- [Package classification](src/modules.mjs) uses names and selected prefixes. Package internals, project configuration and manifests are never parsed. Common unflagged built-ins such as `node:path` and `node:crypto` can still affect behaviour.
- Use a stable local checkout. Symlinks in the source tree are skipped, including linked directories. A symlinked root or ancestor is refused, except for standard macOS system aliases above the root. The checks do not provide a sandbox against concurrent filesystem changes, hard links or mounts.
- Only regular UTF-8 JS/TS source files are read. Exclusions include `node_modules`, `.git`, `.ssh`, `.env*` configuration and `.npmrc`. Keep credentials and private data outside the scan tree. Reports omit source excerpts, environment values, absolute paths and URL literals. They can contain relative filenames, module names and environment variable identifiers. Review before sharing.
- Defaults are 300 files, 1 MiB per file, 16 MiB total, 5,000 imports and 2,000 findings. The API ceilings are 10,000 files, 4 MiB per file, 64 MiB total, 20,000 imports and 10,000 findings. Local paths are limited to 1,024 characters and 64 components.

A clean report only describes the statically visible code. Confirm behaviour with representative inputs and the actual worker environment.
