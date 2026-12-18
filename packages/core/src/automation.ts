/**
 * Pure automation engine (extracted from `store.ts`).
 *
 * Everything here is deterministic and side-effect free: the store gathers the
 * board state, calls `planAutomation`, then performs the file writes, persists
 * the "already notified" bookkeeping and delivers the notifications. Keeping
 * the rules, readiness and routing logic pure makes the behaviour unit-testable
 * without touching disk.
 */
import type {
  AclConfig,
  BoardGraph,
  GraphNode,
  LayoutData,
  NodeStatus,
  PatchEffects,
  ParsedNode,
} from './protocol';
import { patchFrontMatter } from './md-codec';

/** Minimal view of a node runtime the planner needs (no fs, no note bodies). */
export interface AutomationNodeView {
  id: string;
  /** Workspace-relative path of the node file (write target). */
  sourceRel: string;
  /** False for externally linked Markdown, which automation never rewrites. */
  internal: boolean;
  exists: boolean;
  raw: string | null;
  parsed: ParsedNode | null;
}

export interface AutomationPlanContext {
  graph: BoardGraph;
  layout: LayoutData;
  acl: AclConfig;
  boardTitle: string;
  /** Workspace has the board directory on disk. */
  dirExists: boolean;
  /** `BOARD.md` graph block failed to parse: automation stays inert. */
  graphBroken: boolean;
  /** Previously notified keys (`on|nodeId|status`). */
  notified: Record<string, string>;
  /** ISO timestamp used for newly notified keys. */
  now: string;
  nodes: Map<string, AutomationNodeView>;
  /** Effective node/group freeze (mirrors the store's `effectiveFrozen`). */
  isFrozen: (nodeId: string) => boolean;
}

export interface AutomationPlan {
  /** `sourceRel -> next raw`; only nodes advanced to ready / waiting_review. */
  writes: Map<string, string>;
  /** Node ids advanced by readiness. */
  advanced: string[];
  /** Rule hits reported in `PatchEffects.rules`. */
  rules: Exclude<PatchEffects['rules'], undefined>;
  /** Notifications to send after the writes are committed. */
  notifications: { sessionId: string; text: string }[];
  /** Next `notified` map (only meaningful when `notifiedChanged`). */
  notified: Record<string, string>;
  notifiedChanged: boolean;
}

/**
 * `status == 'failed' && status != 'done'` style expressions. Terms are joined
 * by `&&`; anything else (including `||`) makes the whole expression false.
 */
export function evaluateStatusExpr(expr: string, status: NodeStatus): boolean {
  const terms = String(expr ?? '').split('&&');
  if (terms.length === 0) return false;
  for (const rawTerm of terms) {
    const term = rawTerm.trim();
    const match = /^status\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\2$/.exec(term);
    if (!match) return false;
    if (match[1] === '==') {
      if (status !== match[3]) return false;
    } else if (status === match[3]) {
      return false;
    }
  }
  return true;
}

/**
 * Edge conditions: `from.status == 'done'`, `source.status == ...`,
 * `status == ...`, `node.<id>.status == ...` and `to.status`, `&&`-joined.
 */
export function evaluateEdgeCondition(
  condition: string,
  fromId: string,
  toId: string,
  statusOf: (nodeId: string) => NodeStatus | null,
): boolean {
  const text = condition.trim();
  if (text === '') return true;
  const terms = text.split('&&');
  for (const rawTerm of terms) {
    const term = rawTerm.trim();
    const match = /^(?:(?:from|source|to)\.status|node\.([A-Za-z0-9_\u4e00-\u9fff.-]+)\.status|status)\s*(==|!=)\s*(['"]?)([A-Za-z_]+)\3$/.exec(
      term,
    );
    if (!match) return false;
    const targetId = match[1] ?? (term.startsWith('to.') ? toId : fromId);
    const value = statusOf(targetId);
    if (value === null) return false;
    if (match[2] === '==') {
      if (value !== match[4]) return false;
    } else if (value === match[4]) {
      return false;
    }
  }
  return true;
}

/**
 * Sessions that should hear about a gate waiting for review: the gate owner,
 * the sessions bound to a `role:<name>` gate mode, and — as a fallback —
 * sessions bound to `pipeline_controller`.
 */
export function resolveGateNotifyTargets(input: {
  graphNode: GraphNode;
  ownerSession?: string | null;
  acl: AclConfig;
}): string[] {
  const targets = new Set<string>();
  const owner = typeof input.ownerSession === 'string' ? input.ownerSession.trim() : '';
  if (owner) targets.add(owner);
  const gateMode =
    typeof input.graphNode.gate_mode === 'string' && input.graphNode.gate_mode ? input.graphNode.gate_mode : 'human';
  const sessions = Object.entries(input.acl?.sessions ?? {});
  if (gateMode.startsWith('role:')) {
    const role = gateMode.slice('role:'.length);
    for (const [sessionId, binding] of sessions) {
      if ((binding?.roles ?? []).includes(role)) targets.add(sessionId);
    }
  }
  if (targets.size === 0) {
    for (const [sessionId, binding] of sessions) {
      if ((binding?.roles ?? []).includes('pipeline_controller')) targets.add(sessionId);
    }
  }
  return [...targets];
}

/** Status of a node runtime, defaulting to `pending` when unparsed. */
export function automationNodeStatus(node: AutomationNodeView | null | undefined): NodeStatus {
  return node?.parsed?.status ?? 'pending';
}

/**
 * Compute everything one automation pass would do.
 *
 * Order matters and mirrors the original store implementation:
 *   1. rules (notify only, deduped by `on|nodeId|status`),
 *   2. readiness (`pending` → `ready` / `waiting_review` for gates),
 *   3. notifications (owners of newly ready nodes, gate approvers).
 * Paused boards and broken `BOARD.md` graph blocks produce an empty plan.
 */
export function planAutomation(ctx: AutomationPlanContext): AutomationPlan {
  const rules: Exclude<PatchEffects['rules'], undefined> = [];
  const advanced: string[] = [];
  const notifications: { sessionId: string; text: string }[] = [];
  const writes = new Map<string, string>();
  const activeKeys = new Set<string>();
  const empty: AutomationPlan = {
    writes,
    advanced,
    rules,
    notifications,
    notified: ctx.notified,
    notifiedChanged: false,
  };
  if (ctx.graph.paused === true || ctx.graphBroken) return empty;
  if (!ctx.dirExists) return empty;

  const autoMode = ctx.graph.automation?.auto_advance !== false;
  const statuses = new Map<string, NodeStatus>();
  for (const graphNode of ctx.graph.nodes) {
    statuses.set(graphNode.id, automationNodeStatus(ctx.nodes.get(graphNode.id)));
  }
  const statusOf = (id: string): NodeStatus | null => statuses.get(id) ?? null;

  // ---- rules ----
  for (const rule of ctx.graph.automation?.rules ?? []) {
    if (rule.enabled === false) continue;
    if (!rule.on || rule.notify.length === 0) continue;
    for (const graphNode of ctx.graph.nodes) {
      const status = statuses.get(graphNode.id) ?? 'pending';
      if (!evaluateStatusExpr(rule.on, status)) continue;
      const key = `${rule.on}|${graphNode.id}|${status}`;
      activeKeys.add(key);
      if (ctx.notified[key]) continue;
      const title = graphNode.title || ctx.nodes.get(graphNode.id)?.parsed?.title || graphNode.id;
      for (const sessionId of rule.notify) {
        notifications.push({
          sessionId,
          text: `[协作画布] 画板「${ctx.boardTitle}」节点「${title}」（${graphNode.id}）状态为 ${status}，命中规则 ${rule.on}。`,
        });
        rules.push({ rule: rule.on, session: sessionId, node_id: graphNode.id, status });
      }
    }
  }
  const previousKeys = Object.keys(ctx.notified);
  const notifiedChanged =
    previousKeys.length !== activeKeys.size || previousKeys.some((key) => !activeKeys.has(key));

  // ---- readiness ----
  const loopBackTargetsOf = (nodeId: string): string[] => {
    const targets: string[] = [];
    for (const edge of ctx.graph.edges) {
      if (edge.from !== nodeId || edge.edge_type !== 'loop_back' || edge.to === nodeId) continue;
      if (!targets.includes(edge.to)) targets.push(edge.to);
    }
    return targets;
  };
  const incomingSatisfied = (nodeId: string): boolean =>
    ctx.graph.edges
      .filter((edge) => edge.to === nodeId && edge.edge_type !== 'loop_back')
      .every((edge) => {
        if (statusOf(edge.from) !== 'done') return false;
        if (edge.edge_type === 'conditional' || edge.condition) {
          return evaluateEdgeCondition(edge.condition ?? '', edge.from, nodeId, statusOf);
        }
        return true;
      });
  const notifyGateWaiting = (graphNode: GraphNode, title: string): void => {
    for (const sessionId of resolveGateNotifyTargets({
      graphNode,
      ownerSession: ctx.nodes.get(graphNode.id)?.parsed?.owner_session ?? null,
      acl: ctx.acl,
    })) {
      notifications.push({
        sessionId,
        text: `[协作画布] 画板「${ctx.boardTitle}」审批门「${title}」（${graphNode.id}）等待审批。`,
      });
    }
  };
  if (autoMode) {
    for (const graphNode of ctx.graph.nodes) {
      const node = ctx.nodes.get(graphNode.id);
      if (!node || !node.exists || !node.raw || !node.parsed) continue;
      // Externally linked Markdown files are never rewritten by automation.
      if (!node.internal) continue;
      // Never rewrite a file whose front matter failed to parse: the human must
      // fix it first (it would mask the error and destroy raw text).
      if (node.parsed.degraded) continue;
      const status = node.parsed.status;
      const kind = graphNode.kind ?? 'step';
      // A rejected gate sits in `blocked` while its `loop_back` targets are
      // reworked. Once every target is `done` again (and the normal incoming
      // edges are still satisfied) the gate returns to `waiting_review` on its
      // own, so the rejection loop closes without a manual status poke.
      const loopBacks = status === 'blocked' && kind === 'gate' ? loopBackTargetsOf(graphNode.id) : [];
      const rejectedGateReady =
        loopBacks.length > 0 &&
        incomingSatisfied(graphNode.id) &&
        loopBacks.every((targetId) => statusOf(targetId) === 'done');
      if (status !== 'pending' && !rejectedGateReady) continue;
      if (ctx.isFrozen(graphNode.id)) continue;
      if (status === 'pending' && !incomingSatisfied(graphNode.id)) continue;
      const targetStatus: NodeStatus = kind === 'gate' ? 'waiting_review' : 'ready';
      let nextRaw: string;
      try {
        nextRaw =
          status === 'pending'
            ? patchFrontMatter(node.raw, { status: targetStatus })
            : // Re-opening a rejected gate also clears the stale rejection reason;
              // the append-only directive block keeps the review history.
              patchFrontMatter(node.raw, { status: targetStatus, blocker_reason: null });
      } catch {
        continue;
      }
      writes.set(node.sourceRel, nextRaw);
      advanced.push(graphNode.id);
      const title = graphNode.title || node.parsed.title || graphNode.id;
      if (targetStatus === 'ready') {
        const owner = node.parsed.owner_session;
        if (owner) {
          notifications.push({
            sessionId: owner,
            text: `[协作画布] 画板「${ctx.boardTitle}」节点「${title}」（${graphNode.id}）已就绪，可以开始执行。`,
          });
        }
      } else {
        notifyGateWaiting(graphNode, title);
      }
    }
  }

  return {
    writes,
    advanced,
    rules,
    notifications,
    notified: notifiedChanged
      ? Object.fromEntries([...activeKeys].map((key) => [key, ctx.now]))
      : ctx.notified,
    notifiedChanged,
  };
}