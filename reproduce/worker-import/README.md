# Why does a Node worker report a Client Component error?

The process may have no browser at all. A reminder worker imports a formatter from an index file. That index also re-exports a web helper. The helper imports `server-only`. Loading the worker can therefore load the web guard before a single job starts.

**Import the shared formatter directly. Keep the guard on the web helper.** Moving the same import into a function changed when the failure occurred in one of the two builds below. It fixed neither.

## Reproduce the failure

Use a fresh checkout of the main branch with Node 24 and npm. Run from the repository root.

```sh
npm ci --ignore-scripts --prefix tools/job-boundary
npm ci --ignore-scripts --prefix reproduce/worker-import
npm test --prefix reproduce/worker-import
```

Installation downloads TypeScript, esbuild, its platform binary and the marker package. The test itself needs no network, account, Redis or running app. It executes only this repository's synthetic reminder code. Run it in a writable checkout with a clean temporary directory. The check stops if an unexpected copy of `server-only` resolves there.

The [test](check.mjs) checks a static scan, inspects the built imports and starts 20 fresh Node processes. The first 12 cover three ways to reach the formatter. Each row below covers four runs. Here are the outcomes with Node 24.20.0, esbuild 0.28.2 and ESM.

| Worker import | One file, absent | One file, installed | Split, absent | Split, installed |
| --- | --- | --- | --- | --- |
| [Static from index](../../tools/job-boundary/example/worker/before.ts) | Missing at load | Throws at load | Missing at load | Throws at load |
| [Dynamic from index](../../tools/job-boundary/example/worker/lazy.ts) | Missing at load | Throws at load | Missing on call | Throws on call |
| [Static from formatter](../../tools/job-boundary/example/worker/after.ts) | Pass | Pass | Pass | Pass |

“Load” means importing the compiled entry. “Call” means invoking its exported function after a successful import. Every passing run produced `0 reminders due`, `One reminder due` and `3 reminders due`.

## When a type import changes startup

Both remaining examples call the formatter directly. They also refer to the type of a web helper through the index. Only the placement of `type` changes.

```ts
// inline.ts
import { type previewUrl } from "@/notifications/index";

// erased.ts
import type { previewUrl } from "@/notifications/index";
```

The final eight runs use the single-file build. With [verbatimModuleSyntax](https://www.typescriptlang.org/tsconfig/verbatimModuleSyntax.html) enabled, the inline form can leave an empty import that evaluates the module for side effects.

| Type import | Flag off, absent | Flag off, installed | Flag on, absent | Flag on, installed |
| --- | --- | --- | --- | --- |
| [Inline](../../tools/job-boundary/example/worker/inline.ts) | Pass | Pass | Missing at load | Throws at load |
| [Declaration](../../tools/job-boundary/example/worker/erased.ts) | Pass | Pass | Pass | Pass |

Only the inline build with the flag on retained a `server-only` import. The scanner reports the possible path for the inline form even when a particular build drops it. Use `import type` for type-only dependencies. If a module must run for its side effects, make that dependency explicit and check it separately.

## Trace the unexpected dependency

```sh
cd tools/job-boundary
node cli.mjs example/worker/lazy.ts --root example/worker --at-root src --why server-only
```

Exit 1 means review the report. The path starts at [lazy.ts line 3](../../tools/job-boundary/example/worker/lazy.ts#L3). The worker asks for `subject`, then [index.ts line 2](../../tools/job-boundary/example/worker/src/notifications/index.ts#L2) also re-exports `previewUrl`. That loads [web.ts line 1](../../tools/job-boundary/example/worker/src/notifications/web.ts#L1).

This build maps `@/` to `src/`. Pass `--at-root .` instead if the prefix points to your scan root. Without an explicit mapping the [scanner](../../tools/job-boundary/README.md) reports the unresolved edge. A search with no matches can mean it could not reach the dependency. A TypeScript [paths entry](https://www.typescriptlang.org/tsconfig/paths.html) alone cannot make Node resolve an alias.

## Why installing the package changed the error

The test leaves `server-only` [external](https://esbuild.github.io/api/#external). Without the package, Node reports `ERR_MODULE_NOT_FOUND`. With version 0.0.1 installed, the default [conditional export](https://nodejs.org/api/packages.html#conditional-exports) throws an error mentioning a Client Component. [Next.js handles the marker during its own build](https://nextjs.org/docs/app/getting-started/server-and-client-components#preventing-environment-poisoning). A separate Node process has a different loader.

The single-file build of the dynamic example still had a top-level import of the marker. With [code splitting](https://esbuild.github.io/api/#splitting), the marker appeared in a separate chunk fetched at the first call. Other bundlers, conditions and dependency versions may behave differently. Verify the emitted worker in its actual runtime, including the first job.

For an existing worker, move only the shared function and its runtime dependencies into a neutral module. Keep authorization, credentials and route code in the web layer. Test the old and new imports against the same inputs. Roll back to a known working worker build if the output changes. Keep the web protections intact throughout.
