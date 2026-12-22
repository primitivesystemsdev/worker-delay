export declare const SCHEMA: "worker-delay/1";

/** All durations are milliseconds. Unknown keys are rejected. */
export interface MonitorOptions {
  /** Your Worker's lockDuration. Default 30000. */
  lockDurationMs?: number;
  /** Your Worker's lockRenewTime. Default lockDurationMs / 2. Must be below lockDurationMs. */
  lockRenewTimeMs?: number;
  /** Your Worker's stalledInterval. Default 30000. */
  stalledIntervalMs?: number;
  /** Time your platform waits after SIGTERM before killing the process. Default 30000. */
  shutdownGraceMs?: number;
  /** Smallest delay recorded as a block (capped at the lock-risk threshold). Default 100. */
  blockThresholdMs?: number;
  /** Probe timer interval. Default 20. */
  probeIntervalMs?: number;
  /** Aggregation window. Default 10000. */
  windowMs?: number;
  /** Retained windows; older ones are discarded. Default 360. */
  maxWindows?: number;
  /** Retained block records. Default 500. */
  maxBlocks?: number;
  /** Retained signal records. Default 500. */
  maxSignals?: number;
  /** Observation shorter than this yields a short-sample caveat. Default 60000. */
  minObservationMs?: number;
  /** Fewer finished jobs than this yields a few-jobs caveat. Default 10. */
  minJobs?: number;
}

/** Anything with BullMQ Worker-style on/off. Only these events are used:
 * active, completed, failed, stalled, lockRenewalFailed, locksRenewed. */
export interface WorkerLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export type FindingLevel = "caveat" | "info" | "warn";

export type FindingCode =
  | "short-sample"
  | "not-attached"
  | "no-jobs-observed"
  | "few-jobs"
  | "unmatched-job-ends"
  | "storage-truncated"
  | "delay-exceeded-lock-duration"
  | "delay-may-expire-locks"
  | "delays-below-lock-risk"
  | "no-long-delays"
  | "delay-exceeded-shutdown-grace"
  | "signals-incomplete-history"
  | "pending-probe"
  | "coarse-probe"
  | "unpaired-starts"
  | "jobs-exceeded-shutdown-grace"
  | "signals-without-local-delay"
  | "signals-with-local-delay";

export interface Finding {
  level: FindingLevel;
  code: FindingCode;
  message: string;
  action: string;
  evidence: Record<string, number>;
}

export interface Snapshot {
  schema: typeof SCHEMA;
  running: boolean;
  observedMs: number;
  units: { time: "ms"; utilization: string };
  config: Required<MonitorOptions> & { defaulted: (keyof MonitorOptions)[] };
  thresholdsMs: { block: number; lockAtRisk: number; lockExpired: number; shutdownGrace: number };
  delay: {
    probes: number;
    pendingLateMs: number;
    maxLateMs: number;
    meanLateMs: number;
    atOrAbove: { block: number; lockAtRisk: number; lockExpired: number; shutdownGrace: number };
    /** counts[i] holds delays <= boundsMs[i] (and above boundsMs[i - 1]); the last count is above every bound. */
    histogram: { boundsMs: number[]; counts: number[] };
  };
  utilization: {
    overall: number;
    windowsWithJobEvents: number | null;
    windowsWithoutJobEvents: number | null;
  };
  windows: {
    startMs: number;
    durationMs: number;
    probes: number;
    maxLateMs: number;
    meanLateMs: number;
    utilization: number;
    /** Observed active, completed or failed during this window. Null if detached at sample time. */
    jobEvent: boolean | null;
  }[];
  blocks: {
    endMs: number;
    lateMs: number;
    /** Same events since the last probe. False can occur while a processor is running. */
    jobEvent: boolean | null;
  }[];
  dropped: { windows: number; blocks: number; signals: number };
  jobs: {
    attached: boolean;
    started: number;
    finished: number;
    unmatchedEnds: number;
    unpairedStarts: number;
    matched: number;
    maxDurationMs: number;
    meanDurationMs: number | null;
    overShutdownGrace: number;
  };
  signals: {
    stalled: number;
    lockRenewalFailed: number;
    renewalBatches: number;
    lookbackMs: number;
    overlap: Record<"observed" | "absent" | "incomplete", number>;
    events: {
      evidence: "observed" | "absent" | "incomplete";
      atMs: number;
      /** Age at the signal of the latest probe reaching the renewal margin.
       * Zero for an already overdue probe at that margin, null if none was seen. */
      lastRiskAgeMs: number | null;
      kind: "stalled" | "lockRenewalFailed";
      count: number;
    }[];
  };
  findings: Finding[];
  caveats: string[];
}

export interface Monitor {
  /** Adds listeners to one worker. Use a fresh monitor for each attachment. Returns a function that removes them. */
  attach(worker: WorkerLike): () => void;
  /** JSON-serialisable copy of the current state and findings. */
  snapshot(): Snapshot;
  /** Stops the probe, removes listeners and returns the final snapshot. Idempotent. */
  stop(): Snapshot;
}

export declare function createMonitor(options?: MonitorOptions): Monitor;
