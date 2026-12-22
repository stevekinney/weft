/**
 * Shared types and threshold constants for Weft diagnostic commands.
 *
 * Used by `weft doctor` (database health, workflow stats, queue depths,
 * recommendations) and `weft version:check` (version compatibility analysis).
 *
 * @module diagnostics/types
 */

import type { VersionCompatibility } from '../core/versioning.ts';

// ---------------------------------------------------------------------------
// Health status
// ---------------------------------------------------------------------------

/**
 * Tri-level health indicator used throughout the diagnostic system.
 *
 * `'healthy'` means all metrics are within normal bounds; `'warning'`
 * indicates a threshold breach that warrants attention; `'critical'` signals a
 * condition that may affect availability and should be addressed immediately.
 */
export type HealthStatus = 'healthy' | 'warning' | 'critical';

// ---------------------------------------------------------------------------
// Database diagnostics
// ---------------------------------------------------------------------------

/**
 * Low-level SQLite database health metrics collected by `weft doctor`.
 *
 * Includes file size, WAL size, integrity check result, fragmentation
 * percentage, and PRAGMA-level metadata.  Consumers typically read this off a
 * {@link DiagnosticReport} rather than constructing it directly.
 */
export interface DatabaseHealth {
  sizeBytes: number;
  sizeLimitBytes: number;
  walSizeBytes: number | null;
  integrityOk: boolean;
  integrityError: string | null;
  fragmentationPercent: number;
  journalMode: string;
  pageCount: number;
  pageSize: number;
  freelistCount: number;
}

// ---------------------------------------------------------------------------
// Workflow diagnostics
// ---------------------------------------------------------------------------

/**
 * Count of workflows in each lifecycle state at the time of the diagnostic
 * snapshot.
 *
 * Populated inside {@link WorkflowStatistics} and returned as part of a
 * {@link DiagnosticReport}.
 */
export interface WorkflowStatusCounts {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  suspended: number;
}

/**
 * Identity and elapsed wall-clock time of the longest-running workflow in
 * storage.
 *
 * Useful for spotting stuck or runaway workflows.  Included in
 * {@link WorkflowStatistics} when at least one active workflow exists.
 */
export interface LongestRunningWorkflow {
  id: string;
  type: string;
  startedAt: number;
  elapsedMilliseconds: number;
  currentStep: number;
}

/**
 * Workflow ID and byte size of the largest serialised checkpoint in storage.
 *
 * Large checkpoints can indicate excessive state accumulation or unbounded
 * context windows in agent workflows.  Included in {@link WorkflowStatistics}
 * when at least one workflow has a checkpoint.
 */
export interface LargestCheckpoint {
  workflowId: string;
  sizeBytes: number;
}

/**
 * Aggregate workflow statistics collected by `weft doctor`.
 *
 * Combines total workflow count, per-status counts, the longest-running
 * workflow, and the largest checkpoint into a single snapshot.  Populated
 * inside a {@link DiagnosticReport}.
 */
export interface WorkflowStatistics {
  total: number;
  statusCounts: WorkflowStatusCounts;
  longestRunning: LongestRunningWorkflow | null;
  largestCheckpoint: LargestCheckpoint | null;
}

// ---------------------------------------------------------------------------
// Queue diagnostics
// ---------------------------------------------------------------------------

/**
 * Pending and in-flight task counts for a single named activity queue.
 *
 * High `pendingCount` values relative to worker capacity indicate backpressure;
 * high `inflightCount` may suggest workers are slow or stuck.  Included in the
 * `queues` array of a {@link DiagnosticReport}.
 */
export interface QueueStatistics {
  name: string;
  pendingCount: number;
  inflightCount: number;
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

/**
 * Importance level of a diagnostic {@link Recommendation}.
 *
 * `'info'` is advisory; `'warning'` means the condition should be addressed
 * soon; `'critical'` means it needs immediate attention.
 */
export type RecommendationSeverity = 'info' | 'warning' | 'critical';

/**
 * A single actionable recommendation produced by `weft doctor`.
 *
 * Each recommendation has a human-readable `message`, a `severity` level, and
 * a `section` tag (`'database'`, `'workflows'`, or `'activities'`) so consumers
 * can group or filter the output.
 */
export interface Recommendation {
  severity: RecommendationSeverity;
  message: string;
  section: 'database' | 'workflows' | 'activities';
}

// ---------------------------------------------------------------------------
// Top-level diagnostic report (weft doctor)
// ---------------------------------------------------------------------------

/**
 * Full report produced by `weft doctor`, covering database health, workflow
 * statistics, per-queue depths, and prioritised recommendations.
 *
 * Consumers typically render or log this report rather than constructing it
 * directly — it is returned by the `doctor` command implementation.
 */
export interface DiagnosticReport {
  timestamp: number;
  databasePath: string;
  database: DatabaseHealth;
  workflows: WorkflowStatistics;
  queues: QueueStatistics[];
  /** The store's schema stamp against the versions this Weft supports. */
  schemaVersions: SchemaVersionReport;
  /** The ownership mode the store records and whether its storage can fence. */
  ownership: OwnershipReport;
  /** Which row of the supported-configurations registry the store falls under. */
  support: SupportReport;
  recommendations: Recommendation[];
}

// ---------------------------------------------------------------------------
// Ownership and support
// ---------------------------------------------------------------------------

/** The ownership-mode marker a store records, and the storage's fencing capability. */
export interface OwnershipReport {
  /**
   * The mode in the store's `ownership-mode-marker`: `null` when none is recorded, and
   * `unreadable` when the marker exists but does not decode.
   */
  recordedMode: 'lease' | 'workflow-lease' | 'unreadable' | null;
  /** When the first fencing engine stamped the marker, in milliseconds, or `null`. */
  establishedAt: number | null;
  /** Whether the storage reports `conditionalBatch`, which both fencing modes require. */
  conditionalBatch: boolean;
}

/**
 * The supported-configurations row a store matches (see "Supported configurations" in the operating
 * contract). A store no row names matches `unlisted`, which is Not claimed.
 */
export interface SupportReport {
  /** The adapter class that holds the store, or `null` when the caller did not name one. */
  storageAdapter: string | null;
  /** The matching registry row's id. */
  configuration: string;
  /** Support verdict for the selected configuration. */
  status: 'Supported' | 'Experimental' | 'Not claimed';
  /** The test files that are the row's evidence. */
  gates: string[];
  /** The command that reruns them from the repository root, or `null` when the row has none. */
  rerun: string | null;
  /** Why the verdict is not the row's own status, when it is not. */
  note: string | null;
}

// ---------------------------------------------------------------------------
// Schema versions
// ---------------------------------------------------------------------------

/**
 * Whether the store's persisted-data and checkpoint schema versions are the ones this Weft
 * supports, reported by `weft doctor`.
 *
 * Weft opens a store only at exactly the supported versions, so any entry in `mismatches` means
 * `Engine.create` and `recoverAll()` would refuse part of this store until its in-flight runs are
 * drained (see "Upgrades, retention and maintenance" in the operating contract).
 */
export interface SchemaVersionReport {
  /** The versions this Weft supports. */
  supported: {
    /** The `weft:schema-version` stamp the engine requires. */
    persistedData: number;
    /** The `schemaVersion` every checkpoint must carry. */
    checkpoint: number;
  };
  /** The store's `weft:schema-version` stamp as written, or `null` when it has none. */
  storeStamp: string | null;
  /**
   * How many live checkpoints (`wf:{id}:ckpt`) carry each schema version. Keys are the version
   * number, `pre-versioned` for a checkpoint with none, and `unreadable` for bytes that do not
   * decode.
   */
  checkpointsBySchemaVersion: Record<string, number>;
  /**
   * The same counts for checkpoint history entries (`wf:{id}:ckpt:{step}`), which time travel,
   * replay and fork-from-step read through the same version check.
   */
  historyBySchemaVersion: Record<string, number>;
  /** One sentence per mismatch found; empty when the store matches. */
  mismatches: string[];
  /** `true` when `mismatches` is empty. */
  compatible: boolean;
}

// ---------------------------------------------------------------------------
// Version check report (weft version:check)
// ---------------------------------------------------------------------------

/**
 * Per-workflow-type version compatibility analysis for active (running or
 * pending) workflows.
 *
 * Contains the most prevalent stored version, the currently registered version,
 * a running-workflow count, and a {@link VersionCompatibility} verdict.
 * Included in a {@link VersionCheckReport}.
 */
export interface WorkflowTypeReport {
  type: string;
  storedVersion: string;
  registeredVersion: string;
  runningCount: number;
  compatibility: VersionCompatibility;
  /**
   * Count of active (running/pending) workflows for this type that carry a
   * persisted `WorkflowState.revision`, broken down by that EXACT revision
   * — the exact executable artifact each run started against, distinct
   * from `storedVersion` (the semantic `versionTuple.workflowVersion`,
   * which many revisions can share, e.g. a documentation-only redeploy).
   *
   * Deliberately holds only real, persisted revision values — a dynamic
   * source's `revision` is any non-empty, bounded string with no reserved
   * values, so folding "no persisted revision" into this same map under a
   * sentinel key could collide with a genuinely pinned run that happens to
   * use that literal string. A run with no persisted revision (a
   * pre-revision-pinning record) is counted separately, in
   * {@link WorkflowTypeReport.unpinnedRunningCount}.
   */
  revisionCounts: Record<string, number>;
  /**
   * Count of active (running/pending) workflows for this type with no
   * persisted `WorkflowState.revision` — a record written before
   * per-run revision pinning existed (WFT-17). Kept out of
   * {@link WorkflowTypeReport.revisionCounts} so it can never collide with
   * a genuinely pinned revision that happens to share the same string.
   */
  unpinnedRunningCount: number;
}

/**
 * Deployment-safety report produced by `weft version:check`.
 *
 * Summarises per-type version compatibility across all active workflows and
 * gives an `overallVerdict` of `'safe'` or `'unsafe'`.
 * Returned by {@link runVersionCheck} — consumers do not construct it directly.
 */
export interface VersionCheckReport {
  workflowTypes: WorkflowTypeReport[];
  overallVerdict: 'safe' | 'unsafe';
}

// ---------------------------------------------------------------------------
// Thresholds (tunable constants)
// ---------------------------------------------------------------------------

export const THRESHOLDS = {
  /** Fragmentation percent above which VACUUM is recommended. */
  fragmentationVacuumPercent: 20,

  /** WAL size in bytes above which a warning is emitted. */
  walSizeWarningBytes: 100 * 1024 * 1024,

  /** Database size as fraction of limit that triggers a warning. */
  databaseSizeWarningFraction: 0.8,

  /** Database size as fraction of limit that triggers critical. */
  databaseSizeCriticalFraction: 0.95,

  /** Workflow running duration (ms) above which a warning is emitted. */
  longRunningWorkflowMilliseconds: 7 * 24 * 60 * 60 * 1000,

  /** Checkpoint size in bytes above which a warning is emitted. */
  largeCheckpointBytes: 512 * 1024,

  /** Default assumed database size limit (10 GB). */
  defaultDatabaseSizeLimitBytes: 10 * 1024 * 1024 * 1024,
} as const;
