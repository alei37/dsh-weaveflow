/**
 * conflict-context.ts — pure assembly of the stale-`base_rev` CONFLICT payload
 * returned by `canvas_patch`.
 *
 * A conflict used to be a dead end for the model: the error said "the board
 * moved on" but not *what* changed, so the only safe reaction was a full
 * briefing re-read. The host now appends the same incremental projection as
 * `canvas_read(view="briefing", since_rev=base_rev)` plus a one-line hint that
 * names the new rev and the fallback.
 *
 * Everything here is synchronous and side-effect free so the wording and the
 * merge semantics are unit-testable; `tools.ts` only fetches the inputs and
 * spreads the result over the failed `PatchResult`. The original `error`
 * object (code / message / details) is passed through untouched.
 */

import type { CanvasError } from '@dsh-weaveflow/core';

import type { BriefingChangesSince } from './briefing-window.js';

/** Inputs for {@link buildConflictContext} (all already resolved by the host). */
export interface ConflictContextInput {
  /** Original `PatchResult.error` (`code: 'CONFLICT'`); returned unchanged. */
  error: CanvasError;
  /** Board rev at conflict time (fresh snapshot rev). */
  currentRev: number;
  /** The stale `base_rev` the caller sent. */
  baseRev: number;
  /** Number of change entries newer than `baseRev` in the activity window. */
  count: number;
  /** `briefingChangesSince(..., baseRev, currentRev)` projection. */
  changes: BriefingChangesSince;
}

/** Fields merged into the failed `PatchResult` response. */
export interface ConflictContext {
  error: CanvasError;
  changes_since_rev: BriefingChangesSince;
  hint: string;
}

/**
 * One-line guidance for the model. Names the current rev, the caller's
 * `base_rev` and how many operations happened since, then points at both the
 * cheap path (retry with the new rev using `ops_summary`) and the safe path
 * (re-read the briefing).
 */
export function conflictHint(currentRev: number, baseRev: number, count: number): string {
  if (baseRev > currentRev) {
    // A caller-ahead `base_rev` (e.g. after a revert) has no "changes since";
    // the activity diff is empty, so ask for a re-read instead of a bare retry.
    return `冲突：画板 rev 为 ${currentRev}，调用方 base_rev=${baseRev} 超出当前版本；请先用 canvas_read(view="briefing") 复核后再以新 base_rev 重试。`;
  }
  return `冲突：画板 rev 已到 ${currentRev}，自 base_rev=${baseRev} 以来有 ${count} 处变更；可用 changes_since_rev.ops_summary 判断是否直接以新 base_rev 重试，或先用 canvas_read(view="briefing") 复核。`;
}

/**
 * Build the conflict enrichment. The returned `error` is the exact object
 * passed in, so callers can merge with `{ ...result, ...context }` and keep
 * error codes / details / `INVALID_OP` shapes untouched.
 */
export function buildConflictContext(input: ConflictContextInput): ConflictContext {
  return {
    error: input.error,
    changes_since_rev: input.changes,
    hint: conflictHint(input.currentRev, input.baseRev, input.count),
  };
}