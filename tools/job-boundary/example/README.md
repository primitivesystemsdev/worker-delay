# Does the allocation report fit?

The [queue processor](after/plan-report-job.ts) calls [allocate](after/allocate.ts) locally. This optional exercise compares every ordered SKU, allocation and unmet amount with the output of the same function bundled as a job. One more SKU makes the second large report too big to return, even though the answers agree.

The scanner only reads code. Running [compare-allocation.mjs](compare-allocation.mjs) explicitly **executes this reviewed example** with synthetic inputs. It accepts no job paths or user data. Leave it out to keep using the scanner alone.

## Run from a separate tools project

Use Node 24.20.0 or later in the 24.x series on macOS or Linux. In a separate writable npm project, follow the [signed installation guide](https://primitivesystems.dev/docs/install) for **0.2.0**. Install the signed CLI and matching SDK together, plus esbuild 0.28.2 and its platform package. Verify the release and installed files before running code. Initial provisioning and the online lock check need network access.

With this repository checked out as a sibling directory named `worker-delay`, run the following command from the verified tools project.

```sh
node ../worker-delay/tools/job-boundary/example/compare-allocation.mjs
```

The worker-delay library archive omits the tools. You can also use the example from a [locally packed job-boundary](../README.md#try-it-from-a-checkout) installation. For an installation in a sibling project named `app`, run this instead from the same tools directory.

```sh
node ../app/node_modules/@primitivesystemsdev/job-boundary/example/compare-allocation.mjs
```

The comparison itself runs offline without sign-in, Docker or a global CLI. The signed CLI 0.2.0 has no `test` command. The script runs `validate` with the development target, checks the preview’s module and request hashes and executes the matching JavaScript in a Node worker thread. The original TypeScript runs on the main thread. The database processor stays out of both paths. A thread shares the host. Use only trusted code.

| SKUs | Input bytes | Result bytes | Expected result |
| ---: | ---: | ---: | --- |
| 2 | 123 | 41 | A gets 4, B gets 1, leaving 3 unmet |
| 3,853 | 169,581 | 65,525 | Matches and fits |
| 3,854 | 169,625 | 65,542 | Matches, exceeds the limit by 6 bytes |

Exit zero means the positive and negative controls both behaved as expected. Keep the last case local. Inputs must fit 262,144 bytes and inline results 65,536 bytes. Different IDs or quantities can shift the cutoff. The script checks these sizes locally and submits nothing. It does not measure hosted execution or test queue recovery.

## Try the pattern in a review

If a pure function and parser already exist, put the comparison in one development file. Review the source, entry, manifest and bundled code before pinning the source and bundle hashes. Include an independent expected answer. This example needs only one module with a type-only import. Keep application access, queue delivery and writes unchanged. Never accept arbitrary modules or real customer inputs in this check.

The temporary source, manifest and preview plan are removed on normal exit. Drop the development file to undo the experiment. There is no deployment, run or active version to roll back.
