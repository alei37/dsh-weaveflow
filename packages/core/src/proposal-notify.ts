/**
 * Pure builders for the proposal decision echo loop (Stage A.3).
 *
 * Humans approve / reject proposals inside the canvas; the proposing AI session
 * only learns about it if the store sends a message. Keeping the wording here
 * (instead of inside `store.ts`) keeps the giant store thin and makes the text
 * unit-testable.
 */
import type { Proposal, ProposalSummary } from './protocol';

export interface ProposalDecisionNotificationInput {
  /** Board title shown in the message (falls back to the board id). */
  boardTitle: string;
  /** Board id used when the title is missing. */
  boardId?: string;
  proposalId: string;
  decision: 'once' | 'grant' | 'reject';
  status: 'approved' | 'rejected';
  /** Human's rejection reason (`decision_reason`). */
  reason?: string | null;
  /** Board rev after applying an approved proposal. */
  appliedRev?: number | null;
  /** `decision === 'grant'` succeeded (scope grant persisted). */
  granted?: boolean;
  /** Why an approved proposal failed to apply. */
  errorMessage?: string | null;
}

function clean(value: unknown, max = 200): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Message sent to the proposing session after a human decision.
 * Returns `null` when there is nothing useful to say (no proposal id).
 */
export function buildProposalDecisionNotification(input: ProposalDecisionNotificationInput): string | null {
  const proposalId = clean(input.proposalId, 80);
  if (proposalId === '') return null;
  const board = clean(input.boardTitle) || clean(input.boardId, 80) || '该画板';
  if (input.status === 'rejected') {
    const reason = clean(input.reason);
    const why = reason ? `，原因：${reason}` : '（未填写原因）';
    return `[协作画布] 画板「${board}」的提议 ${proposalId} 已被人类拒绝${why}。请按原因调整后重新提交，避免重复相同的修改。`;
  }
  const rev = typeof input.appliedRev === 'number' && Number.isFinite(input.appliedRev) ? input.appliedRev : null;
  const applied = rev === null ? '已应用' : `已应用（画板 rev ${rev}）`;
  const grant = input.granted ? '，并已授权该会话在该范围内继续修改' : '';
  return `[协作画布] 画板「${board}」的提议 ${proposalId} 已被人类批准，${applied}${grant}。`;
}

/** Compact echo of one decided proposal for `canvas_read(view="proposals")`. */
export interface RecentProposalDecision {
  id: string;
  status: Proposal['status'];
  decision?: Proposal['decision'];
  decided_at?: string;
  decided_by?: string;
  decision_reason?: string;
  applied_rev?: number;
  session_id: string;
  session_title?: string;
  reason: string;
  summary?: string;
}

/**
 * Newest-first window of already-decided proposals (approved / rejected /
 * conflict), so an AI can read why its last attempt was rejected instead of
 * retrying the same change. `pending` / `superseded` entries are skipped.
 */
export function recentProposalDecisions(
  proposals: ProposalSummary[] | null | undefined,
  limit = 10,
): RecentProposalDecision[] {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.min(50, Math.floor(limit))) : 10;
  if (cap === 0 || !Array.isArray(proposals)) return [];
  const decided = proposals
    .filter(
      (proposal) =>
        proposal &&
        (proposal.status === 'approved' || proposal.status === 'rejected' || proposal.status === 'conflict'),
    )
    .slice()
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  const out: RecentProposalDecision[] = [];
  for (const proposal of decided) {
    out.push({
      id: proposal.id,
      status: proposal.status,
      ...(proposal.decision ? { decision: proposal.decision } : {}),
      ...(proposal.decided_at ? { decided_at: proposal.decided_at } : {}),
      ...(proposal.decided_by ? { decided_by: proposal.decided_by } : {}),
      ...(proposal.decision_reason ? { decision_reason: proposal.decision_reason } : {}),
      ...(typeof proposal.applied_rev === 'number' ? { applied_rev: proposal.applied_rev } : {}),
      session_id: proposal.session_id,
      ...(proposal.session_title ? { session_title: proposal.session_title } : {}),
      reason: clean(proposal.reason, 240),
      ...(proposal.summary ? { summary: clean(proposal.summary, 240) } : {}),
    });
    if (out.length >= cap) break;
  }
  return out;
}