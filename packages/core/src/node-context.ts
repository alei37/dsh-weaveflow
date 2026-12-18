/**
 * Pure neighbor resolution for `canvas_read(view="node_detail")`.
 *
 * The host calls `buildNodeNeighbors(snapshot, nodeId)` on the public
 * `BoardSnapshot` (as returned by `WorkspaceStore.getSnapshot`) to attach the
 * direct upstream/downstream context of one node. One entry is emitted per
 * direct edge, so parallel edges yield multiple entries.
 */
import {
  isEdgeType,
  type BoardSnapshot,
  type EdgeType,
  type NodeKind,
  type NodeStatus,
} from './protocol';

export interface NodeNeighborEdgeInfo {
  condition: string | null;
  label: string | null;
  edge_type: EdgeType;
}

export interface NodeUpstreamNeighbor extends NodeNeighborEdgeInfo {
  id: string;
  title: string;
  status: NodeStatus;
  summary: string;
  outputs: { path: string; caption: string }[];
  latest_review_verdict: 'pass' | 'fail' | 'info' | null;
  /** Handoff fields, so a downstream agent sees why its predecessor stalled. */
  owner_session: string | null;
  blocker_reason: string | null;
  next_action: string | null;
}

export interface NodeDownstreamNeighbor extends NodeNeighborEdgeInfo {
  id: string;
  title: string;
  kind: NodeKind;
  status: NodeStatus;
  /** Who owns the follower, whether it is a gate, and what it waits for. */
  owner_session: string | null;
  gate_mode: string | null;
  next_action: string | null;
}

export interface NodeNeighbors {
  upstream: NodeUpstreamNeighbor[];
  downstream: NodeDownstreamNeighbor[];
}

function edgeCondition(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim() === '' ? null : value;
}

function edgeLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim() === '' ? null : value;
}

function edgeType(value: unknown): EdgeType {
  return isEdgeType(value) ? value : 'normal';
}

function reviewVerdict(node: BoardSnapshot['nodes'][number]): 'pass' | 'fail' | 'info' | null {
  const review = node.review;
  if (!review || review.kind !== 'review') return null;
  const verdict = review.verdict;
  return verdict === 'pass' || verdict === 'fail' || verdict === 'info' ? verdict : null;
}

/** Build direct upstream/downstream neighbor context for `nodeId`. */
export function buildNodeNeighbors(snapshot: BoardSnapshot, nodeId: string): NodeNeighbors {
  const result: NodeNeighbors = { upstream: [], downstream: [] };
  if (!snapshot || typeof nodeId !== 'string' || nodeId === '') return result;
  const summaries = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const byId = new Map(summaries.map((node) => [node.id, node]));
  const graphHasNode = Array.isArray(snapshot.graph?.nodes) && snapshot.graph.nodes.some((node) => node.id === nodeId);
  if (!byId.has(nodeId) && !graphHasNode) return result;
  const edges = Array.isArray(snapshot.edges)
    ? snapshot.edges
    : Array.isArray(snapshot.graph?.edges)
      ? snapshot.graph.edges
      : [];
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') continue;
    const info: NodeNeighborEdgeInfo = {
      condition: edgeCondition(edge.condition),
      label: edgeLabel(edge.label),
      edge_type: edgeType(edge.edge_type),
    };
    if (edge.to === nodeId) {
      const source = byId.get(edge.from);
      if (!source) continue;
      result.upstream.push({
        id: source.id,
        title: source.title,
        status: source.status,
        summary: source.summary,
        outputs: (source.outputs ?? []).map((output) => ({
          path: output.path,
          caption: typeof output.caption === 'string' ? output.caption : '',
        })),
        latest_review_verdict: reviewVerdict(source),
        owner_session: typeof source.owner_session === 'string' ? source.owner_session : null,
        blocker_reason: typeof source.blocker_reason === 'string' ? source.blocker_reason : null,
        next_action: typeof source.next_action === 'string' ? source.next_action : null,
        ...info,
      });
    }
    if (edge.from === nodeId) {
      const target = byId.get(edge.to);
      if (!target) continue;
      result.downstream.push({
        id: target.id,
        title: target.title,
        kind: target.kind,
        status: target.status,
        owner_session: typeof target.owner_session === 'string' ? target.owner_session : null,
        gate_mode: typeof target.gate_mode === 'string' ? target.gate_mode : null,
        next_action: typeof target.next_action === 'string' ? target.next_action : null,
        ...info,
      });
    }
  }
  return result;
}
