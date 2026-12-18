/**
 * briefing-window.ts — pure activity projections for `canvas_read(view="briefing")`.
 *
 * The briefing view reports the most recent operations (`recent_activity`), the
 * newest human notes (`recent_notes`) and, when the caller passes `since_rev`,
 * a compact incremental window (`changes_since_rev`). The window is the piece
 * with non-trivial semantics (rev watermark, capped activity log, note
 * clamping), so it lives here instead of inside the 1.4k-line `tools.ts`; the
 * output shape is part of the tool contract and must stay stable.
 *
 * Everything in this module is synchronous and side-effect free: the store
 * hands over raw `ActivityEntry[]`, the caller supplies `titleById`, and the
 * returned objects are plain JSON-safe values.
 */

import type { ActivityEntry, ActivitySource } from '@dsh-weaveflow/core';

/** `recent_activity` window size (unchanged since Stage A). */
export const BRIEFING_ACTIVITY_LIMIT = 10;
/** `changes_since_rev` reads a wider activity window so old anchors still resolve. */
export const BRIEFING_SINCE_ACTIVITY_LIMIT = 200;
/** `recent_notes` window size. */
export const BRIEFING_RECENT_NOTES = 5;
/** `changes_since_rev.ops_summary` cap. */
export const BRIEFING_MAX_CHANGES = 50;
/** `changes_since_rev.notes` cap. */
export const BRIEFING_MAX_NOTES = 20;
/** Note text cap inside briefing activity payloads. */
export const BRIEFING_NOTE_TEXT = 300;

/**
 * Same truncation contract as `tools.ts`'s `truncate` (kept byte-identical so
 * the incremental payload matches the rest of the briefing output): short text
 * is returned as-is, longer text keeps `max` characters plus a size marker.
 */
function truncate(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断，共 ${text.length} 字符]`;
}

/** Public shape of an activity actor inside the briefing payload. */
export interface BriefingActivityActor {
  kind: ActivityEntry['actor']['kind'];
  session_id?: string;
  name?: string;
}

/** One `recent_activity` entry (note entries included since Stage 2.2). */
export interface BriefingActivityEntry {
  ts: string;
  actor: BriefingActivityActor;
  source?: ActivitySource;
  summary: string;
  node_ids: string[];
  node_titles: string[];
}

/** One `recent_notes` / `changes_since_rev.notes` entry. */
export interface BriefingWindowNote {
  ts: string;
  node_id: string;
  node_ids: string[];
  author: BriefingActivityActor;
  note_kind?: ActivityEntry['note_kind'];
  verdict?: ActivityEntry['verdict'];
  text: string;
}

/** One `changes_since_rev.ops_summary` entry. */
export interface BriefingChangeEntry {
  rev?: number;
  ts: string;
  actor: BriefingActivityActor;
  source?: ActivitySource;
  ops?: string[];
  node_ids: string[];
  node_titles: string[];
  summary: string;
}

/** `changes_since_rev` payload returned by `canvas_read(view="briefing", since_rev)`. */
export interface BriefingChangesSince {
  since_rev: number;
  current_rev: number;
  /** Set when the anchor rev already rolled out of the capped activity window. */
  truncated?: true;
  /** Activity-entry count of the capped window (only with `truncated`). */
  window?: number;
  /** Human-readable explanation of the truncation (only with `truncated`). */
  hint?: string;
  ops_summary: BriefingChangeEntry[];
  node_ids: string[];
  notes: BriefingWindowNote[];
}

function activityActor(actor: ActivityEntry['actor']): BriefingActivityActor {
  return {
    kind: actor.kind,
    ...(actor.session_id ? { session_id: actor.session_id } : {}),
    ...(actor.name ? { name: actor.name } : {}),
  };
}

function activityNodeTitles(entry: ActivityEntry, titleById: Map<string, string>): string[] {
  return entry.node_ids.map((id) => titleById.get(id) ?? id);
}

/** `recent_activity` entry: same six fields as before, note entries included. */
export function briefingActivityEntry(
  entry: ActivityEntry,
  titleById: Map<string, string>,
): BriefingActivityEntry {
  return {
    ts: entry.ts,
    actor: activityActor(entry.actor),
    source: entry.source,
    summary: truncate(entry.summary, 300),
    node_ids: entry.node_ids,
    node_titles: activityNodeTitles(entry, titleById),
  };
}

/** `recent_notes` / `changes_since_rev.notes` entry for one human note. */
export function briefingNoteEntry(entry: ActivityEntry): BriefingWindowNote {
  return {
    ts: entry.ts,
    node_id: entry.node_id ?? entry.node_ids[0] ?? '',
    node_ids: entry.node_ids,
    author: activityActor(entry.actor),
    note_kind: entry.note_kind,
    ...(entry.verdict ? { verdict: entry.verdict } : {}),
    text: truncate(entry.text ?? entry.summary, BRIEFING_NOTE_TEXT),
  };
}

function briefingChangesEntry(entry: ActivityEntry, titleById: Map<string, string>): BriefingChangeEntry {
  return {
    ...(typeof entry.rev === 'number' ? { rev: entry.rev } : {}),
    ts: entry.ts,
    actor: activityActor(entry.actor),
    source: entry.source,
    ...(entry.ops && entry.ops.length > 0 ? { ops: entry.ops } : {}),
    node_ids: entry.node_ids,
    node_titles: activityNodeTitles(entry, titleById),
    summary: truncate(entry.summary, 300),
  };
}

/**
 * `changes_since_rev` projection: change entries whose `rev` is newer than
 * `since_rev`, plus notes posted after that rev. Notes carry no rev, so the
 * newest change timestamp at/below `since_rev` is used as the watermark.
 * Out-of-range revs (or nothing newer) yield an empty payload instead of an
 * error.
 */
export function briefingChangesSince(
  entries: ActivityEntry[],
  titleById: Map<string, string>,
  sinceRev: number,
  currentRev: number,
): BriefingChangesSince {
  const inRange = sinceRev <= currentRev;
  const changeEntries = entries.filter(
    (entry): entry is ActivityEntry & { rev: number } => entry.kind === 'change' && typeof entry.rev === 'number',
  );
  const changes = inRange ? changeEntries.filter((entry) => entry.rev > sinceRev) : [];
  let cutoffTs = '';
  if (inRange) {
    for (const entry of changeEntries) {
      if (entry.rev <= sinceRev && entry.ts > cutoffTs) cutoffTs = entry.ts;
    }
  }
  // The activity window is capped (BRIEFING_SINCE_ACTIVITY_LIMIT): when the
  // anchor rev has already rolled out of it we cannot date notes precisely, so
  // mark the payload truncated and clamp to the oldest change still visible.
  const truncated =
    inRange && sinceRev > 0 && cutoffTs === '' && changeEntries.some((entry) => entry.rev > sinceRev);
  const earliestChangeTs = changeEntries.reduce<string>((min, entry) => (min === '' || entry.ts < min ? entry.ts : min), '');
  const lowerBound = cutoffTs !== '' ? cutoffTs : truncated ? earliestChangeTs : '';
  const opsSummary = changes
    .slice(0, BRIEFING_MAX_CHANGES)
    .map((entry) => briefingChangesEntry(entry, titleById));
  const nodeIds: string[] = [];
  for (const entry of opsSummary) {
    for (const id of entry.node_ids) if (!nodeIds.includes(id)) nodeIds.push(id);
  }
  const notes = inRange
    ? entries
        .filter((entry) => entry.kind === 'note' && (lowerBound === '' || entry.ts > lowerBound))
        .slice(0, BRIEFING_MAX_NOTES)
        .map(briefingNoteEntry)
    : [];
  return {
    since_rev: sinceRev,
    current_rev: currentRev,
    ...(truncated
      ? {
          truncated: true as const,
          window: entries.length,
          hint: `活动窗口已截断（仅保留最近 ${entries.length} 条变更/批注）：窗口内找不到 rev ≤ ${sinceRev} 的锚点，ops_summary 只覆盖窗口内变更，批注仅保留窗口最早变更之后的条目；需要完整历史请读取不带 since_rev 的 briefing。`,
        }
      : {}),
    ops_summary: opsSummary,
    node_ids: nodeIds,
    notes,
  };
}