import { isBuiltin } from "node:module";

// Module names are matched exactly (or by scope prefix). Anything not listed is
// reported as unknown_import rather than assumed harmless.
const set = (s) => new Set(s.split(/\s+/).filter(Boolean));
const TABLE = {
  database: set(`sqlite pg postgres pg-promise pg-boss mysql mysql2 mssql oracledb sqlite3 better-sqlite3 mongodb mongoose
    redis ioredis @redis/client bullmq bull bee-queue graphile-worker @prisma/client knex sequelize typeorm drizzle-orm kysely
    objection @mikro-orm/core @supabase/supabase-js @planetscale/database @neondatabase/serverless @vercel/postgres
    @libsql/client cassandra-driver firebase-admin @upstash/redis @elastic/elasticsearch memcached nano duckdb
    @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb @google-cloud/firestore @google-cloud/spanner @google-cloud/bigquery`),
  network: set(`aws-sdk http https http2 net tls dgram dns dns/promises undici axios node-fetch cross-fetch got ky superagent request
    ws socket.io-client nodemailer @sendgrid/mail stripe twilio openai @anthropic-ai/sdk @slack/web-api googleapis
    @octokit/rest @grpc/grpc-js graphql-request @apollo/client resend postmark
    @primitivesystemsdev/sdk @primitivesystems/sdk @trigger.dev/sdk inngest`),
  local_files: set(`fs fs/promises fs-extra graceful-fs glob fast-glob globby chokidar tmp rimraf mkdirp multer formidable
    busboy archiver adm-zip tar`),
  environment: set(`dotenv dotenv/config @dotenvx/dotenvx env-var envalid config nconf @t3-oss/env-core`),
  process: set(`process child_process cluster worker_threads os execa cross-spawn shelljs zx inspector inspector/promises
    trace_events repl tty readline readline/promises`),
  dynamic_loading: set(`vm module v8 wasi`),
  native: set(`bcrypt argon2 sharp canvas better-sqlite3 sqlite3 bindings node-gyp-build node-addon-api ffi-napi koffi re2
    node-pty cpu-features serialport usb zeromq leveldown classic-level esbuild lightningcss fsevents utf-8-validate
    bufferutil farmhash isolated-vm libxmljs libxmljs2 node-sass grpc kerberos snappy lz4 onnxruntime-node
    @tensorflow/tfjs-node @swc/core @parcel/watcher duckdb oracledb`),
};
const PREFIX = {
  network: ["@aws-sdk/client-", "@aws-sdk/lib-storage", "@google-cloud/", "@azure/storage-", "@azure/service-bus", "@azure/keyvault-"],
  native: ["@napi-rs/", "@node-rs/", "@swc/core-", "@esbuild/", "@parcel/watcher-"],
};
const UNFLAGGED_BUILTINS = set(`assert assert/strict buffer crypto diagnostics_channel events path path/posix path/win32
  perf_hooks punycode querystring stream stream/consumers stream/promises stream/web string_decoder timers
  timers/promises url util util/types zlib test`);
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

const ORDER = ["database", "network", "local_files", "environment", "process", "dynamic_loading", "native"];

function categoriesFor(name, isBuiltin) {
  const found = [];
  for (const cat of ORDER) {
    if (TABLE[cat].has(name) || (PREFIX[cat] || []).some((p) => name.startsWith(p))) found.push(cat);
  }
  // A database client under a cloud scope is reported once, as database.
  if (found.includes("database")) return found.filter((c) => c !== "network");
  if (found.length === 0 && !(isBuiltin && UNFLAGGED_BUILTINS.has(name))) return ["unknown_import"];
  return found;
}

export function classifySpecifier(spec) {
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) return { kind: "relative" };
  if (isBuiltin(spec) || spec === "node:sqlite") {
    const name = spec.replace(/^node:/, "");
    return { kind: "builtin", name, categories: categoriesFor(name, true) };
  }
  if (spec.startsWith("node:")) return { kind: "other" };
  if (spec.startsWith("/") || spec.startsWith("\\") || /^[a-z]:[\\/]/i.test(spec) || /^file:/i.test(spec)) return { kind: "absolute" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return { kind: "url" };
  if (spec.startsWith("#")) return { kind: "subpath_import" };
  const parts = spec.split("/", 2);
  const pkg = spec.startsWith("@") ? parts.join("/") : parts[0];
  if (pkg.length > 214 || !PACKAGE_NAME.test(pkg)) return { kind: "other" };
  return { kind: "package", name: pkg, categories: categoriesFor(pkg, false) };
}
