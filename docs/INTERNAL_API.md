# Internal contracts (Lead-owned, frozen for parallel work)

This file freezes the interfaces between the three packages and the browser.
Protocol types live in `packages/core/src/protocol.ts`; codec/schema helpers in
`packages/core/src/md-codec.ts` and `schema.ts`.

## 1. `@dsh-weaveflow/core` public API

`packages/core/src/index.ts` must export everything from `protocol.ts`,
`md-codec.ts`, `schema.ts`, plus:

### `automation.ts` (Stage 5: extracted from `store.ts`, pure)

```ts
export interface AutomationNodeView { id: string; sourceRel: string; internal: boolean; exists: boolean; raw: string | null; parsed: ParsedNode | null }
export interface AutomationPlanContext {
  graph: BoardGraph; layout: LayoutData; acl: AclConfig; boardTitle: string;
  dirExists: boolean; graphBroken: boolean;
  notified: Record<string, string>; now: string;
  nodes: Map<string, AutomationNodeView>;
  isFrozen: (nodeId: string) => boolean;
}
export interface AutomationPlan {
  writes: Map<string, string>;    // sourceRel -> next raw (status advanced only)
  advanced: string[];             // node ids moved to ready / waiting_review
  rules: { rule: string; session: string; node_id?: string; status?: NodeStatus }[];
  notifications: { sessionId: string; text: string }[];
  notified: Record<string, string>;
  notifiedChanged: boolean;
}
export function evaluateStatusExpr(expr: string, status: NodeStatus): boolean;
export function evaluateEdgeCondition(condition: string, fromId: string, toId: string, statusOf: (nodeId: string) => NodeStatus | null): boolean;
export function resolveGateNotifyTargets(input: { graphNode: GraphNode; ownerSession?: string | null; acl: AclConfig }): string[];
export function automationNodeStatus(node: AutomationNodeView | null | undefined): NodeStatus;
export function planAutomation(ctx: AutomationPlanContext): AutomationPlan;
```
Semantics (unchanged from the in-store implementation): paused boards and broken
`BOARD.md` graph blocks produce an empty plan; rules are deduped by
`on|nodeId|status`; `pending` nodes with all non-`loop_back` incoming edges
`done` (and conditional conditions satisfied) advance to `ready`, or to
`waiting_review` for gates; a `blocked` gate that has at least one `loop_back`
out-edge returns to `waiting_review` (with `blocker_reason: null`) once all of
its `loop_back` targets are `done` and its non-`loop_back` incoming edges are
satisfied — the return leg of the reject → rework → review loop; frozen /
degraded / externally linked nodes are never rewritten; notifications are
returned (not sent) so the store commits writes first and then notifies. `evaluateStatusExpr` supports only `&&`-joined
`status ==/!= 'x'` terms — `||` is inert.

### `layout.ts`
```ts
export async function computeAutoLayout(
  graph: BoardGraph,
  options?: { direction?: 'RIGHT' | 'DOWN'; sizes?: Record<string, { width: number; height: number }> },
): Promise<LayoutData>;           // groups: [], notes: [], nodes positioned without overlap (elkjs)
export function fallbackGridLayout(graph: BoardGraph): LayoutData;
```

### `permissions.ts`
```ts
export interface PermissionTarget {
  nodeId?: string;
  groupId?: string;
  edgeId?: string;
  /** Node context for scope checks. */
  node?: { id: string; kind: NodeKind; tags: string[]; owner_session: string | null; group_id: string | null } | null;
  boardLevel?: boolean;
}
export interface PermissionQuery {
  boardId: string;
  graph: BoardGraph;
  layout: LayoutData;
  acl: AclConfig;
  roles: RolesConfig;
}
export interface PermissionDecision { allowed: boolean; code?: string; reason?: string; matched?: Grant }
export function rolesOfSession(sessionId: string, acl: AclConfig): string[];
export function grantsOfSession(sessionId: string, acl: AclConfig, roles: RolesConfig): Grant[];
export function sessionCapabilities(sessionId: string, acl: AclConfig, roles: RolesConfig): Capability[];
export function can(actor: PatchActor, capability: Capability, target: PermissionTarget, query: PermissionQuery): PermissionDecision;
/** Any-of capabilities. */
export function canAny(actor: PatchActor, capabilities: Capability[], target: PermissionTarget, query: PermissionQuery): PermissionDecision;
export function isFrozenTarget(target: PermissionTarget, layout: LayoutData): { frozen: boolean; scope?: 'node' | 'group' };
export interface OpPermission {
  /** Each inner array is an any-of requirement; every requirement must pass. */
  requirements: Capability[][];
  targets: PermissionTarget[];
  summary: string;
  humanOnly?: boolean;
}
export function describeOp(op: CanvasOp, state: { graph: BoardGraph; layout: LayoutData }): OpPermission;
```

Semantics:
- `actor.kind === 'human'` or `'system'` passes every capability check and freeze
  check. `actor.kind === 'session'` uses grants.
- `read` and `propose` are implicit for every session. `admin` is human-only
  unless a role explicitly grants it.
- `acl.mode === 'open'`: any session has every write capability on `*` (never
  `admin`). `role_based` / `strict`: union of `sessions[sid].roles` (from
  `roles.yaml`), `sessions[sid].grants`, and `acl.auto_grants` for `sid`.
- Scope selectors: `*`, `owner:self` (node.owner_session === actor.session_id),
  `group:<id>` (node group_id / target groupId), `tag:<name>`, `kind:<type>`,
  `nodes:[a,b]` (nodeId in list; for an edge target, either endpoint).
- `isFrozenTarget`: a node is frozen when its own `layout.nodes[id].frozen` or
  its group's `layout.groups[].frozen` is true. A group target checks the group.
- `describeOp` maps operations to capabilities:
  - topology: `add_node`, `remove_node`, `add_edge`, `update_edge`,
    `remove_edge`, `set_board_title`, `set_automation`, `relink_source`
    → `topology.write` (targets: the board for structural ops; node/dedge for
    node/edge specific ops)
  - content: `update_node_body`, `replace_node_lines`, `append_directive`,
    `attach_artifact`, `detach_artifact`, `pin_artifact`
    → `content.write` (targets: the node). `update_node` splits fields:
    title/summary/tags/owner_session/owner_role/kind/source/gate_mode/target_board
    → `content.write`; `status` → any-of `[runtime.write, runtime.report]`.
  - layout: `set_node_layout`, `set_layout`, `add_group`, `update_group`,
    `remove_group`, `add_sticky`, `update_sticky`, `remove_sticky`
    → `layout.write` (targets: the node(s)/group(s)/board).
  - `set_paused` → `runtime.write` (board target).
  - `gate_decision` → `review.write`, but `humanOnly: true` when the gate's
    `gate_mode === 'human'` or unset.
  - `set_frozen` → `admin`.
  - `add_node` creates a new node target; scope matching for new nodes should
    pass when the grant scope is `*`, `group:<given layout.group_id>`,
    `kind:<kind>`, `tag:<tag>`, or `nodes:[...]` containing the explicit id.

### `tickets.ts`
```ts
export interface TicketState { next: number; tickets: Ticket[]; previews: Preview[] }
export class TicketStore {
  constructor(state?: TicketState);
  issue(input: TicketInput, options?: { now?: Date; nowIso?: string }): Ticket;
  get(id: string): Ticket | undefined;
  list(boardId?: string): Ticket[];
  revoke(id: string): boolean;
  markUsed(id: string): void;
  isExpired(ticket: Ticket, now?: Date): boolean;
  prune(now?: Date): void;
  addPreview(preview: Preview): void;
  getPreview(id: string): Preview | undefined;
  listPreviews(boardId?: string, status?: Preview['status']): Preview[];
  updatePreview(id: string, patch: Partial<Preview>): Preview | undefined;
  removePreview(id: string): boolean;
  toJSON(): TicketState;
  static fromJSON(value: unknown): TicketStore;
}
export function newTicketId(sequence: number): string; // tkt_<4+ random/sequence hex>
export function newPreviewId(sequence: number): string;
export interface TicketCheckState { boardId: string; graph: BoardGraph; layout: LayoutData }
export interface TicketSplit {
  ok: boolean;
  error?: CanvasError;
  allowed: { index: number; op: CanvasOp; req: OpPermission }[];
  outOfScope: { index: number; op: CanvasOp; reason: string; code: string }[];
}
export function splitOpsByTicket(ticket: Ticket | undefined, ops: CanvasOp[], state: TicketCheckState, sessionId: string, now?: Date): TicketSplit;
```
Semantics:
- `issue` fills `ticket_id`, `created_at`, `expires_at` (default ttl 1800s),
  `status: 'active'`, `issued_by: 'human'`, default allowed caps from targets
  (`content.write`, plus `layout.write` for node/group/region/board targets).
- `splitOpsByTicket`: `ok:false` only for ticket-level failures (missing,
  expired, used, revoked, wrong session, wrong board). Per-op violations go to
  `outOfScope`. An op is in scope when:
  - a `board` target exists, or capability requirement matches
    `ticket.allowed_capabilities` AND every target is inside ticket targets:
    - `node` target: ops on that node (all caps on that node, layout included).
    - `node_lines` target: `replace_node_lines` on that node with
      `[start_line, end_line] ⊆ [lines[0], lines[1]]`; plus reads only; if the
      ticket carries `sha256`, the caller (store) verifies current selection
      hash and fails the ticket with code `TICKET_STALE`.
    - `edge` target: edge ops / layout on edge endpoints only if caps allow.
    - `group` target: group layout ops and node ops for nodes in that group.
    - `region` target: node ops for listed nodes, edge ops whose endpoints are
      both listed, group ops for the layout group containing them.
    - `node_image` target: `attach_artifact` / `detach_artifact` /
      `pin_artifact` on that node.
- `gate_decision` `humanOnly` ops are never allowed for a ticket.

### `layout-check.ts`
```ts
export function checkLayout(graph: BoardGraph, layout: LayoutData): LayoutCheckResult;
export async function suggestLayout(graph: BoardGraph, layout?: LayoutData): Promise<Record<string, { x: number; y: number }>>;
```

### `canvas-export.ts`
```ts
export function toJsonCanvas(input: { graph: BoardGraph; layout: LayoutData; nodes: NodeSummary[] }): string;
/** ASCII `<slug>-<boardId>.canvas` download name (sanitised, falls back to `board.canvas`). */
export function jsonCanvasFilename(title: string, boardId: string): string;
```

### `references.ts` (implemented by Lead in store.ts; exported)
The store exposes `buildReferences`.

### `store.ts`
`WorkspaceStore` is implemented by the Lead. Host uses only the methods below.
```ts
export interface WorkspaceStoreOptions {
  root: string;                       // canonical absolute workspace root
  now?: () => Date;
  notifySession?: (sessionId: string, text: string, extra?: { image?: { path: string; mediaType: string; data: string } }) => Promise<void> | void;
  onChange?: (event: CanvasEvent) => void;
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void; error?: (...a: unknown[]) => void };
  exportJsonCanvas?: boolean;
  assetRoots?: string[];              // extra read-only roots for artifacts
  roleTemplates?: RolesConfig;        // optional override of built-in templates
}
export class WorkspaceStore {
  readonly root: string;
  constructor(options: WorkspaceStoreOptions);
  async listBoards(): Promise<{ boards: BoardListing[]; default_board: string | null; issues: ParseIssue[] }>;
  async resolveBoardId(boardId?: string): Promise<string | null>;
  async getSnapshot(boardId: string | undefined, actor: PatchActor): Promise<BoardSnapshot>;
  async getNodeDetail(boardId: string, nodeId: string): Promise<NodeDetail>;
  async patch(boardId: string, ops: CanvasOp[], options: PatchOptions): Promise<PatchResult>;
  async propose(boardId: string, input: ProposeRequest, actor: PatchActor): Promise<ProposeResult>;
  async decideProposal(boardId: string, proposalId: string, decision: 'once' | 'grant' | 'reject', actor: PatchActor, options?: { reason?: string }): Promise<ProposalDecisionResult>;
  async appendNote(boardId: string, input: NoteAppendRequest, actor: PatchActor): Promise<{ ok: boolean; note?: NoteEntry; error?: CanvasError }>;
  async createBoard(input: BoardCreateRequest, actor: PatchActor): Promise<BoardCreateResult>;
  async updateBoardMeta(boardId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }>;
  async deleteBoard(boardId: string, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }>;
  async issueTicket(input: TicketInput): Promise<{ ok: boolean; ticket?: Ticket; error?: CanvasError }>;
  async decidePreview(boardId: string, previewId: string, decision: 'accept' | 'reject', actor: PatchActor): Promise<PreviewDecisionResult>;
  async undoRedo(boardId: string, direction: 'undo' | 'redo', actor: PatchActor): Promise<UndoRedoResult>;
  async getPermissions(boardId: string, sessionId: string): Promise<{ roles: string[]; capabilities: Capability[] }>;
  async setAcl(boardId: string, acl: AclConfig, actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }>;
  async getAclState(boardId: string): Promise<{ board_id: string; acl: AclConfig; roles: RolesConfig }>;
  async refreshWorkspaceBriefing(): Promise<void>; // atomic .dsh-canvas/BRIEFING.md rebuild
  async flushWorkspaceBriefing(): Promise<void>;   // waits for queued/in-flight auto refresh
  async listAlerts(boardId?: string): Promise<Alert[]>;
  async resolveAlert(boardId: string, alertId: string, action: 'rollback' | 'dismiss', actor: PatchActor): Promise<{ ok: boolean; error?: CanvasError }>;
  async refreshFromDisk(options?: { paths?: string[]; external?: boolean }): Promise<{ changed: boolean; board_ids: string[]; alerts: Alert[] }>;
  async scanMarkdownFiles(): Promise<MarkdownFileListing>;
  async buildReferences(boardId: string, refs: ReferenceSpec[]): Promise<{ ok: boolean; contexts?: ReferenceContext[]; targets?: TicketTarget[]; default_capabilities?: Capability[]; error?: CanvasError }>;
  /** Directories the host watcher should watch. Refreshed on demand. */
  watchedDirs(): string[];
  /** Relative paths of node files whose content is frozen (for strict pre-execute hook). */
  async frozenSources(): Promise<string[]>;
  dispose(): void;
}
```

Stage 2 additions: `NodeFrontmatter.blocker_reason?/next_action?`, `ParsedNode.blocker_reason/next_action`
(string|null), `NodeSummary.blocker_reason?/next_action?`, `add_node.node`/`update_node.patch` same fields,
`AutomationRule.enabled?` (false skips rule in `runAutomation`; preserved by graph parse + `set_automation`),
`BRIEFING_REL = '.dsh-canvas/BRIEFING.md'`. `emit()` schedules a coalesced 250ms debounced briefing refresh
(caught/logged; `flushWorkspaceBriefing()` cancels the timer and awaits in-flight + queued work).

Stage 7 (AI closed loop, core side): `packages/core/src/proposal-notify.ts` exports
`buildProposalDecisionNotification(input: ProposalDecisionNotificationInput): string | null` (human decision →
one-line message to the proposing session; reject text includes the reason or `（未填写原因）`, approve text includes
`rev N` and the grant note) and `recentProposalDecisions(proposals, limit = 10): RecentProposalDecision[]`
(newest-first by `created_at`, only `approved | rejected | conflict`, skips `pending | superseded`; fields
`id/status/decision?/decided_at?/decided_by?/decision_reason?/applied_rev?/session_id/session_title?/reason/summary?`).
`Proposal` gained `decision_reason?: string`; `ProposalSummary` carries `decision/decided_at/decided_by/decision_reason/
applied_rev/error`; `ProposalDecisionRequest.reason?: string`. `WorkspaceStore.decideProposal` trims `options.reason`
to 500 chars, persists it as `decision_reason` (reject), and after persisting notifies `proposal.session_id` on **both**
reject and approve (via `WorkspaceStoreOptions.notifySession`). `BoardLinkInfo` gained `blocked?: number` /
`waiting_review?: number` (child-board counts filled by `buildBoardLinks`). `node-context.ts` neighbors now expose
handoff fields: upstream `owner_session/blocker_reason/next_action`, downstream `owner_session/gate_mode/next_action`
(all `null` when absent). `briefing.ts` gained `BriefingNote{id,text,color?}`, `BriefingRule{on,notify,enabled?}`,
`BriefingAutomation{auto_advance,rules}`, `BriefingBoardLink{id,title,done,total,blocked?,waiting_review?,paused?,missing?}`;
`BriefingBoardState` gained `notes?/automation?/board_links?` and `renderWorkspaceBriefing` renders
`## 画布便签（人类约束）` (≤5 notes, text 「人类约束」 truncated 160), `## 自动流转`
(`自动推进：开启 · 生效规则：N 条` + ≤5 enabled rules `on → 通知：…`), `## 子画板联动`
(only children with `missing` or `blocked/waiting_review > 0`, `进度：done/total · N 个阻塞 · M 个待审批`).

Stage S1 (AI visibility): briefing rendering extracted into pure `packages/core/src/briefing.ts`
(`renderWorkspaceBriefing(input)`, `WorkspaceBriefingInput`, `BriefingBoardState`, `BriefingActiveBoard`,
`BriefingOtherBoard`, `BriefingStatusCounts`); store gathers via `collectWorkspaceBriefing` and calls the renderer.
Section order: `## 当前画板` (含 `阶段进度：label done/total · …` 与未分组统计) → `## 待人工审批` →
`## 画布便签（人类约束）` → `## 自动流转` → `## 进行中` (running 节点标题/ID、负责会话、摘要截断 80、source、可选 next_action；无则 `（暂无）`，上限 15 + 溢出) →
`## 阻塞与失败节点` → `## 可执行下一步` → `## 其他画板` → `## AI 协作约定`.
Neighbors: `packages/core/src/node-context.ts` exports `buildNodeNeighbors(snapshot,nodeId)` => `{ upstream, downstream }`;
upstream/ downstream entry fields plus edge `condition/label/edge_type`; upstream adds `summary/outputs[{path,caption}]/latest_review_verdict`
(kind review only); upstream also carries `owner_session/blocker_reason/next_action`, downstream carries
`owner_session/gate_mode/next_action` (null when absent) — so an AI reading `node_detail` sees who owns the
neighbour, why it is stuck and what it plans next without a second read; one entry per direct edge; missing
endpoints skipped; unknown node → empty arrays.
Claim: `AclConfig.allow_claim_unassigned?: boolean`; `permissions.ts` exports `claimUnassignedAllowed(acl)` (explicit true
wins, explicit false denies, else mode==='role_based') and `isValidClaimOp(op, actor, node, query)` (session update_node;
ready, non-degraded, unassigned, non-frozen node/group; patch non-empty subset of `{owner_session,status,summary,next_action}`;
owner_session === actor.session_id; status if present === 'running'); store `checkOpPermissions` checks normal permission
first and only falls back to claim when denied; freeze loop remains first. `PermissionNodeContext.status?/degraded?` added.
Implicit owner follow-up: `permissions.ts` also exports `IMPLICIT_OWNER_CAPABILITIES = ['content.write', 'runtime.report']`
and `hasImplicitOwnerGrant(sessionId, acl)` (claiming allowed + no roles configured for the session in `acl.yaml`).
In `can()`, after explicit grants fail and before the final FORBIDDEN, a session with `hasImplicitOwnerGrant` gets
`content.write` / `runtime.report` when the target matches `owner:self` (i.e. `owner_session === session_id`); freeze and
`admin` checks run earlier, and `allow_claim_unassigned: false` disables the fallback. Role-less ordinary sessions can
therefore claim a ready node and then update body/outputs/status; unrelated nodes remain FORBIDDEN.
`PatchOptions.actor` is required. `base_rev` is `options.base_rev`.

## 2. HTTP API (`packages/host/src/rpc.ts`)

Prefix `API_PREFIX = /api/plugins/dsh-weaveflow`. Every route registered
with `{ kind: 'prefix', path: API_PREFIX, auth: 'required', handler }` (see
`dsh-lectero/lib/routes.js`). JSON body limit 4 MiB. Cross-site write guard as
in lectero (`Origin/Referer` host match, `Content-Type: application/json`).
Responses: `{ ok: true, ... }` / `{ ok: false, error: { code, message, details? } }`.

- `GET /context?sessionId=` → `{ ok, sessionId, workspaceKey, workspaceRoot, session_title,
  default_board, boards: BoardListing[], session: SessionInfo, sessions: SessionInfo[] }`
- `GET /board?workspace=&board=&sessionId=` → `{ ok, snapshot: BoardSnapshot, sessions: SessionInfo[] }`
- `GET /node?workspace=&board=&node=&sessionId=` → `{ ok, detail: NodeDetail }`
- `POST /patch` `{ workspace, board_id, base_rev?, ops, ticket_id?, sessionId? }`
  → human actor; `{ ok, result: PatchResult }`
- `POST /board` `{ workspace, action: 'create' | 'update_meta' | 'delete', ... }`
  (human): create → `{ ok, board, snapshot }` (snapshot for the new board);
  update_meta `{ board_id, title?, pinned?, archived? }`; delete `{ board_id }`.
- `POST /undo` `{ workspace, board_id, direction }` → `{ ok, result: UndoRedoResult }`
- `POST /proposal/decide` `{ workspace, board_id, proposal_id, decision, reason? }` →
  `{ ok, result: ProposalDecisionResult }` (`reason` is stored as `proposal.decision_reason` on reject — trimmed,
  capped 500 chars — and the proposing session receives a decision message either way).
- `POST /preview/decide` `{ workspace, board_id, preview_id, decision }` →
  `{ ok, result: PreviewDecisionResult }`
- `POST /note` `{ workspace, board_id, node_id, text, kind?, verdict?, data? }`
  → `{ ok, note }`
- `POST /assign` (human, `AssignRequest` + `workspace`, `sessionId`) →
  `{ ok, result: AssignResult }`; builds references, issues a ticket, and when
  `deliver === 'send'` posts the composed message to the target session via
  `sessionController.prompt(...)`; `deliver === 'draft'` only returns text.
- `POST /ticket/revoke` `{ workspace, ticket_id }` → `{ ok }`
- `POST /alert` `{ workspace, board_id, alert_id, action: 'rollback' | 'dismiss' }`
  → `{ ok, result }`
- `GET /acl?workspace=&board=&sessionId=` → `{ ok, board_id, acl: AclConfig, roles: RolesConfig,
  sessions: SessionInfo[], my_roles: string[], my_capabilities: string[], auto_grants: AclAutoGrant[] }`
  (404 `BOARD_NOT_FOUND` for unknown board; session caps via `getSnapshot` best-effort).
- `POST /acl` legacy `{ workspace, board_id, acl }` → `{ ok, result }` (full object, unchanged).
  Action form `{ workspace, board_id, sessionId?, action, ... }` → `{ ok, result, acl?, error? }`
  (`set_claim_unassigned { allow: boolean }` added by S1; 400 `INVALID_REQUEST` for non-boolean):
  `set_mode { mode: open|role_based|strict }` (400 `INVALID_MODE`), `grant_session { session_id, roles? }`
  (role validated against `roles.roles`; default `worker` else first role; union existing roles;
  400 `INVALID_ROLE` + `details.available_roles`), `revoke_session { session_id }` (drops binding +
  matching auto_grants; idempotent), `clear_auto_grants` (empties auto_grants); unknown → 400 `INVALID_ACTION`.
  All actions write via `store.setAcl(..., actorHuman)` and invalidate frozen cache.
- `GET /asset/svg?workspace=&path=&sessionId=` → `{ ok, workspace, path, content, size, mtime, hash }`
  (workspace-relative `.svg` only, realpath inside workspace real root; 403
  `ASSET_FORBIDDEN` for traversal/escape/non-svg, 404 `ASSET_NOT_FOUND`).
- `POST /asset/svg` `{ workspace, path, content, expected_hash?, board_id?, node_id?, sessionId? }`
  → `{ ok, workspace, path, hash, size, mtime, backup? }`; validates content
  (`400 SVG_INVALID` for malformed XML/non-svg root/`<script>`/`on*`/
  `javascript:`/`<!ENTITY>`; 3 MiB limit), checks `expected_hash`
  (`409 SVG_CONFLICT` with `details.{current_hash,size,mtime}`), snapshots the
  old file under `.dsh-canvas/trash/svg-backups/`, writes atomically
  (tmp+fsync+rename), broadcasts SSE `invalidate` and refreshes affected node
  outputs mtime via `refreshFromDisk({ paths: [node.source] })`.
- `GET /files?workspace=` → `{ ok, files: MarkdownFileListing['files'] }`
- `GET /sessions?workspace=&sessionId=` → `{ ok, sessions: SessionInfo[] }`
- `GET /board/export?workspace=&board=&format=jsoncanvas&sessionId=` → JSON Canvas 1.0 text
  (`application/json; charset=utf-8`, `content-disposition: attachment; filename="<jsonCanvasFilename>"`,
  `cache-control: no-store`, `x-content-type-options: nosniff`). `format` defaults to `jsoncanvas` (`canvas` is an
  alias); anything else → 400 `INVALID_FORMAT`. Read-only (`read` capability only, never bumps the rev).
- `GET /activity?workspace=&board=&sessionId=&limit=` → `{ ok, board_id, rev, entries: ActivityEntry[] }`
  (newest-first merge of `ops.jsonl` change summaries and `notes.jsonl` notes;
  limit default 30, clamped 1..100; session actors enriched with `session_title`
  from `listSessionsSafe`; never returns raw `before`/`after` contents).
- `GET /asset?workspace=&path=&t=&w=` → binary image; see plan §5.3
  (realpath containment, whitelist png/jpg/jpeg/webp/gif/svg, SVG gets
  `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff`,
  403 otherwise; `w` may be ignored).
- `GET /events?workspace=&sessionId=&board=` → SSE (`text/event-stream`):
  initial `event: hello` with a `CanvasEvent`, then `event: change` on every
  store `onChange`; heartbeat `: ping` every 15s. Clean up on close.

Session resolution: client sends `sessionId`; host resolves `cwd` via
`ctx.sessionController.list({}, signal)` (`item.cwd`), canonicalizes with
`fs.realpath`, falls back to `resolveAgent(sessionId)` for hidden sessions.
`workspaceKey` is that canonical absolute path. The host keeps a
`WorkspaceStore` per canonical root.

## 3. Client UI (`packages/web-ui`)

- Bundle: `dist/client/client.js` is `window.__ModuleLoader__.load({ id: 'dsh-weaveflow', factory(require) { ... } })`.
  React/ReactDOM are required from the DSH module table (`require('react')`,
  `require('react-dom')`); everything else is bundled.
- Registers `ctx.sidebarRightTabs.register({ id: TAB_ID, kind: TAB_KIND, title,
  guide: [{ id: 'weaveflow', order: 45, title, description, icon }] })`,
  body `sidebar.right.pane.tab` keyed `TAB_ID`, title
  `sidebar.right.pane.tab.title`, header button in
  `conversation.session.header.utilities` (list, `id: 'weaveflow'`,
  `order: -7`) — NOT `conversation.session.header.corner` (single slot already
  occupied by the sidebar expand button).
- Uses `ctx.sidebarRight.openTab(TAB_KIND, { params })` to open/focus.
- Uses `ctx.uiWorkspace.openSession(sessionId)` to jump to a session.
- Uses `ctx.conversation.input.for(ctx.sessions.scope(sessionId))` to insert
  text into the current composer (`setDraft` / `insertQuote` / `focus`).
- Fetches via same-origin `fetch(`${API_PREFIX}/...`)`; SSE via `EventSource`
  with sessionId param. Fallback IDs: never call `crypto.randomUUID` directly.
- Phase 1/2 UI: `CanvasPanel.tsx` orchestrates the compact topbar (board switch,
  phase chips, lens, undo/redo, pending/issues, overflow menu), `CanvasBoard.tsx`
  owns React Flow + floating dock + selection actions/shortcuts, `nodes.tsx`
  renders compact cards/stickies/groups, `edges.tsx` renders normal/conditional/
  loop-back routes from `routing.ts`; `layout.ts` `arrangeBoardWithGroups` does
  compound ELK layout, `grouping.ts` holds group drop/fit helpers, `phases.ts`
  computes phase chips, `theme.ts` resolves light/dark tokens.
- Stage A (AI visibility): `validateAgentOps` / `enrichInvalidOpError` return
  `INVALID_OP` with `details.{op_index, op, expected_fields, field_hints, hint}`.
  Stage 5 moved the 22 op specs into `packages/host/src/op-specs.ts` and replaced
  the two per-tool `oneOf` trees with ONE compact items schema shared by
  `canvas_patch` and `canvas_propose` (`{type:'object', required:['op'],
  additionalProperties:true, properties:{op:{enum:[22 names]}}, description: '<per-op
  field table incl. gate_decision reopen_loop_back>'}`): measured
  `canvas_patch.parameters` 11,595 → 2,308 chars, `canvas_propose.parameters`
  11,151 → 1,863, combined −81.7%; `ops.items` 10,693 → 1,388. Runtime validation,
  `expected_fields`/`field_hints` per op and all error messages are unchanged
  (byte-identical move, guarded by `tests/integration/stage4-tools.test.ts`). `set_frozen`
  is human-only and excluded from agent schemas. `canvas_read` adds
  `view="briefing"` and enriches `summary` with `groups`/`notes`;
  `canvas_create_board` wraps `store.createBoardForAgent`; `canvas_auto_layout`
  wraps `store.autoLayout`; `canvas_patch` accepts `auto_layout?: boolean`.
  Stage S1: `canvas_read` adds `include_neighbors` (boolean, default true for `view="node_detail"`); the response merges
  top-level `upstream`/`downstream` from `buildNodeNeighbors(snapshot,nodeId)` (omitted only when explicitly false;
  `NODE_NOT_FOUND` unchanged). `packages/host/src/tool-guidance.ts` decorates `canvas_patch` FORBIDDEN write-capability
  errors with `hint` + `fallback: { tool: 'canvas_propose', arguments: { board_id, reason, ops, base_rev? }, note }`
  (arguments accepted by canvas_propose; original error object preserved; FROZEN_BY_HUMAN / admin-only / human-only gate /
  non-permission errors are not decorated). `POST /acl` action `set_claim_unassigned` persists `allow_claim_unassigned`.
  `ProposalSummary.ops?: CanvasOp[]` now cloned into snapshots for client-side proposal diff/preview.
  Briefing parity: `readTool(view='briefing')` also returns `running` (same shape as `ready`) and `groups`
  (`{id,label,done,total}` in `layout.groups` order, plus `{id:'', label:'未分组', done, total}` when ungrouped nodes
  exist) matching `BRIEFING.md`'s `阶段进度` line; both are described in the `canvas_read` tool schema/description.
  Stage 2: `AGENT_OPS` now covers 22 ops: the original 12 plus `remove_node`, `update_group`,
  `remove_group`, `add_sticky`, `update_sticky`, `remove_sticky`, `detach_artifact`,
  `pin_artifact`, `set_board_title`, `set_paused`; `add_node.node` / `update_node.patch`
  accept optional `blocker_reason` / `next_action`; briefing nodes expose both (nullable),
  reason precedence: waiting_review → next_action, blocker_reason; blocked/failed →
  blocker_reason, next_action, summary, issue.
  Core: `packages/core/src/arrange.ts` exports grouped ELK
  `computeBoardLayout(graph, layout, opts)` and is subpath-exported as
  `@dsh-weaveflow/core/arrange` (web-ui `layout.ts` re-exports it; do not import
  the core root barrel into the client bundle). Store adds
  `createBoardForAgent`, `getBoardActivity`, `autoLayout`, and `createBoard`
  accepts `{ groups, nodes, edges, auto_layout }`.
- Stage B (human UX): `packages/web-ui/src/collab.ts` holds pure helpers
  (`statusFilterMatch`, `boardProgress`, `searchBoard`, `activityNodeTarget`,
  `activityActorLabel`, `formatActivityTime`, `isNodeActiveRunning`,
  `ownerMicroBadge`, `changedNodeIds`, `statusPopoverOptions`,
  `statusPopoverFrozenNote`, `isGateWaitingReview`, `ASSIGN_PRESETS`,
  `applyInstructionPreset`); `api.ts` adds `getActivity`. `CanvasPanel` owns
  the topbar progress pill, 5 filter pills (tone classes `cc-filter-tone-*`;
  active class `cc-top-filter-active`; do not reuse `cc-top-filter-active` as
  a per-filter class), Ctrl/Cmd+K or `/` search popover and activity popover;
  `CanvasBoard` owns focus-in-viewport, pulse state (1.5s), SSE diff flash
  (`changedNodeIds`), running session set and quick status/gate actions;
  `flow.ts` applies `cc-node-pulse` / `cc-node-dimmed` / `cc-node-running` on
  React Flow node wrappers (`cc-rf-card-node`/`cc-rf-sticky-node`), while
  `nodes.tsx` adds `cc-card-running` on the card root, status popover
  (`.cc-status-pop`, `.cc-status-opt`, `.cc-status-pop-note`), gate quick
  actions (`.cc-gate-quick`), micro signals (`.cc-card-signals`);
  `AssignPopover` renders `.cc-preset-chip` for the 4 presets.
- Stage C1 (visual redesign + list view): `collab.ts` adds `nodeReason`,
  `dependencyChain`, `filterCounts`, `listViewSections`; `CanvasListView.tsx`
  shares `filterMatch` / search query via `viewMode: canvas|list`; narrow
  `cc-filter-btn` + `.cc-filter-pop` at `@container cc-canvas (max-width: 900px)`;
  `.cc-view-toggle*`; card summary/reason markup and `data-editing`; dependency
  classes `cc-node-focus/-up/-down/-dep-related/-dep-dim`, edge classes
  `cc-edge-done/-dep-hot/-dep-dim`, path classes `cc-edge-path-*`; card hover
  info shows only on genuine `:hover` (280ms delay; never selected/dragging/editing);
  single shared `light-dark()` token set.
- Stage C2 (settings + handoff): `CollabSettingsModal.tsx` + `collab-settings.ts`
  (GET/POST `/acl`, mode switch, session grant/revoke, auto_grants list/clear,
  `set_automation` auto_advance + per-rule `enabled`); `api.ts` adds `getAcl` /
  `postAcl` / `AclStateResponse` / `AclMutationResponse`; NodeDrawer renders
  `.cc-drawer-handoff` with `blocker_reason` / `next_action`; `.cc-modal-backdrop`
  is `position: absolute` inside `.cc-root` with `.cc-modal` `max-width/height: 100%`
  so modals stay within narrow sidebar panels.
- Stage S2 (human co-management): `handoff-edit.ts` + `HandoffEditor.tsx` (NodeDrawer inline editor for
  status/owner_session/blocker_reason/next_action; `buildHandoffPatch` only changed keys, blank→null, single update_node op);
  `proposal-changes.ts` + `ProposalDiffView.tsx` (structured change list for all 26 ops, counts; fallback hint for old
  proposals without ops); `proposal-preview.ts` (`buildProposalPreview` synthetic Preview with only added ids in
  `visual.changed`, `affectedNodeIds/EdgeIds/GroupIds`, `decorateProposalElements`, `proposalPreviewBanner`;
  `ProposalsPanel` props `onPreviewProposal`/`previewingProposalId`; CanvasPanel `proposalPreviewId` banner/ghost wiring;
  CanvasBoard prop `proposalPreview`); `NodeStatusMenu.tsx` shared card/list status popover (compact variant);
  `ListAssignButton.tsx` + CanvasListView `onQuickStatus`/`onAssignNode`; `status-actions.ts`; new CSS modules
  `styles/{handoff-editor,proposal-diff,proposal-preview,list-actions}.css` concatenated by `scripts/build-styles.mjs`.
  Ghost edge handle fix: `buildGhostElements` picks `sourceHandle = ghost ? 'out' : 'right'`, `targetHandle = ghost ? 'in' : 'left'`.
- Stage S3 (narrow topbar, flow reading): `attention.ts` (`buildAttentionSummary(snapshot)` => gates/issues/proposals/previews + counts.total,
  incident labels/reasons); `topbar-model.ts` (connection/progress/filter labels, more indicator dot); `CanvasTopbar.tsx` owns the whole
  44px topbar and local overlays: resident controls only board switch (`.cc-board-select` + progress track/count), view toggle
  (`.cc-view-toggle`), 需我处理 (`.cc-attention-btn` + `.cc-attention-count`, opens `.cc-attention-pop`), and `.cc-more-btn` opening
  `.cc-topbar-menu.cc-topbar-menu-rich` with sections 快捷操作 / 视角透镜 / 筛选 / 阶段快速跳转 / 画布操作 / 连接状态; legacy always-visible
  topbar controls removed from DOM; search/activity popovers remain owned by CanvasPanel. `CanvasPanel` only wires props/handlers.
  `group-progress.ts` (`groupProgressPercent`, `groupOrdinal`, `groupProgressLabel`, `clampGroupPercent`); `flow.ts` adds
  `GroupNodeData.order` (layout.groups index) and fixes ghost-edge handles (`sourceHandle = ghost ? 'out' : 'right'`,
  `targetHandle = ghost ? 'in' : 'left'` from Stage S2/S3); `nodes.tsx` GroupNode renders `.cc-group-index` + `.cc-group-progress[role=progressbar]`
  > `.cc-group-progress-bar` (2px, data-group-order/progress on `.cc-group`); `focus-hint.ts` + `DependencyFocusHint.tsx`
  (`dependencyFocusHint(chain)` => `聚焦依赖链：N 上游 · M 下游 · Esc 退出` or null; `.cc-focus-hint` inside `.cc-flow-wrap`,
  exit button calls `clearSelection`); new CSS modules `styles/{topbar,topbar-popovers,group-progress,focus-hint}.css`.
  `styles.ts` now concatenates XYFlow + app.css + sorted `styles/*.css` (8 modules).
- Stage 5 (human↔AI closed loop + AI-facing polish):
  Core: `gate_decision` gains `reopen_loop_back?: boolean` (default `true`) and
  `PatchEffects.reopened_loop_back?: string[]`; reject now writes the reject
  reason into the gate's `blocker_reason` (default
  `审批被驳回，请按评审意见返工后重新提交` when `comment` is blank), appends
  `审批驳回/<审批驳回返工>` directives, and re-opens every `loop_back` target that
  exists, parses without degradation, is internal (not an external `.md`) and is
  not frozen (node or group) to `status: ready` + `next_action: <reason>`, then
  notifies each target owner once after the commit. `briefing.ts` now lists ALL
  `waiting_review` nodes in `## 待人工审批` — gates labelled
  `审批门：<gate_mode>`, others `节点待评审（<kind label>）` (section heading in
  `BRIEFING.md` text is unchanged for compatibility). `attention.ts` exports
  `isAttentionReview(node)` / `attentionReviewLabel(node)` and its `gates`
  bucket now contains every `waiting_review` node, so the topbar badge, the
  `.dsh-canvas/BRIEFING.md` file and `canvas_read(view="briefing").waiting_review`
  agree on membership (guarded by `tests/integration/stage5-review-consistency.test.ts`).
  Host: `canvas_read(view="briefing")` accepts `include_notes` (default `true`
  for briefing) and returns `recent_notes` (≤5 newest: `ts, node_id, node_ids,
  author {kind, session_id?, name?}, note_kind, verdict?, text≈300`); optional
  `since_rev` returns `changes_since_rev {since_rev, current_rev, ops_summary
  (≤50 newest-first), node_ids, notes (≤20)}`; when the 200-entry activity
  window no longer contains a `rev <= since_rev` anchor the payload carries
  `truncated: true` + `window` + `hint` and notes are clamped to the oldest
  visible change ts (never replayed from beyond the window); `recent_activity` keeps its six
  fields and now also includes human notes.
  Client: `collab.ts` adds `StatusFilter 'frontier'` (`FRONTIER_STATUSES`,
  `isFrontierNode`, `frontierFocusTarget`, `nodeNextAction`); `topbar-model.ts`
  adds `menuFilterOptions()` / `attentionActions()`; `AttentionPopover.tsx`
  (extracted from `CanvasTopbar.tsx`) adds the 「聚焦当前前沿」 action
  (`.cc-attention-action-frontier`, `data-action="frontier"`) and labels rows via
  `attentionReviewLabel`; `nodes.tsx` renders a one-line `next_action` strip
  (`.cc-card-next[data-next-action="1"]`, hidden by far LOD) for ready/running
  nodes; `list-actions.ts` + `CanvasListView.tsx` add the inline
  `form.cc-list-create` (title + group, Enter-to-create, IME-safe) and
  `.cc-list-owner-select` owner switch (`nodeOwnerOptions` scopes to
  `in_workspace` sessions when present); `gate-reject.ts` + `GateRejectModal.tsx`
  back `panelApi.openGateReject(nodeId)` used by all four reject paths
  (card quick actions, multi-select toolbar, list row, drawer) with a reason
  textarea, `loop_back` target hint and an opt-out checkbox; `board-ai.ts` +
  `Modals.tsx` add the 4th create mode 「让 AI 生成初始工作流」 which inserts the
  `canvas_create_board` prompt through `insertIntoComposer`;
  `automation-presets.ts` + `AutomationRulesEditor.tsx` add preset chips
  (failed / blocked as two rules — `||` is inert —, ready, waiting_review),
  custom expression validation, session picker, per-rule switch and two-step
  delete, wiring `set_automation` through `CollabSettingsModal`;
  new CSS modules `styles/{frontier,automation-rules}.css`.
  Docs: DETAIL/README updated; tool count and test matrix unchanged (8 tools).
- Phase 3 SVG workbench: `SvgEditorModal.tsx` (full-viewport `.cc-svg-editor`
  fixed overlay inside `.cc-root`, z-index 90; inline sanitized SVG DOM,
  layers/inspector/undo/source/save/conflict/AI handoff), pure helpers in
  `svg-edit.ts`, API helpers `getSvgAsset`/`saveSvgAsset` in `api.ts`; entries
  are the card cover `.cc-cover-svg-btn`, NodeDrawer gallery/lightbox
  `.cc-svg-open-btn`, opening via `CanvasPanelApi.openSvgEditor(nodeId, outputId,
  path)`; AI handoff calls `onSendToAi(payload)` → `CanvasPanel.sendSvgToAi`
  opens `AssignPopover` with a `node_image` reference + instruction text.
- Stage S4 (render hot path + interaction feel): `flow.ts` is now split into a
  *base* builder (graph/filter/thumbnail inputs only) and `flow-decorate.ts`
  (`createFlowDecorator()`): `decorate(nodes, edges, { selectedNodeIds,
  selectedEdgeIds, pulseNodeIds, dependency })` reuses the previous object and
  data payload for every node/edge whose selection/pulse/dependency flags did
  not change, so a plain click no longer rebuilds the whole graph and
  `CardNode`/`GroupNode`/`StickyNode`/`CanvasEdge` keep referential stability
  (guarded by `tests/web-ui/stage10-canvas-perf.test.ts`). Build options
  `selectedNodeIds`/`selectedEdgeIds`/`pulseNodeIds`/`dependency` were removed
  from `buildFlowElements`; selection classes are `cc-node-focus/up/down/
  dep-related/dep-dim`, edges `cc-edge-dep-hot/dim`; pulse class stays
  `cc-node-pulse`. `CanvasBoard` memoizes base and decorated elements separately
  and enables `onlyRenderVisibleElements` only above **150** nodes (at 100
  nodes the measured pan/drag frame steadiness wins over the mount saving; see
  `docs/e2e-report.md` §14).
- `useCanvasDrag.ts` owns drag math: `buildDragIndex(nodes, snapshot)` builds
  the `Map<rfId, Node>`, absolute group rects and `membersByGroup` once per
  drag; `computeDragFrame({ index, dragged, snapshot, zoom, expansions })`
  returns `{ dx, dy, guides, targetGroupId, groupRects }` in O(N) per frame.
  `CanvasGuides.tsx` renders the alignment lines from a `GuidesStore`
  (`getState/subscribe/set/clear`) via `useSyncExternalStore` inside
  `ViewportPortal`, so guide updates never re-render `CanvasBoard`.
  `CanvasBoard.tsx` keeps only `commitDrop(list)` (op building) and wiring.
- `optimistic.ts` (`applyOptimistic(snapshot, ops)`) + `store.patch(ops,
  { optimistic?: boolean })` apply a local snapshot before the HTTP round-trip
  for whitelisted single-step edits (`update_node` title/status/summary/owner/
  next_action/blocker_reason, `set_node_layout` x/y/w/h, `update_group`,
  `update_sticky`, `update_edge` label/condition/edge_type/from/to) and roll
  back to the pre-optimistic snapshot when the server rejects the patch.
- `useCanvasKeyboard.ts`: `nudgeOps(snapshot, selected, dx, dy)`,
  `nudgeLocalNodes`, `useCanvasKeyboard(handlers)` (window keydown map:
  Esc/menu/connect/help/Space/Delete/arrows/`?`/f/v/h/n/g/s) and
  `useNudgeQueue(...)` — arrow nudge moves the canvas coords immediately and
  batches all changes within a 250 ms window into ONE `set_node_layout` /
  `set_layout` op (one rev, one undo step). Edge reconnect uses
  `flow.ts` `reconnectPatch(oldEdge, connection)` → `update_edge` keeping the
  old `label`/`edge_type`/`condition`; undoable like any other patch.
- `canvas-prefs.ts` stores `PanMode = 'wheel' | 'trackpad'` under
  `localStorage['dsh.weaveflow.panMode']` (`getPanMode/setPanMode/
  subscribePanMode/togglePanMode`); the dock `[data-pan-mode]` button toggles it
  and `CanvasBoard` maps it to `panOnScroll` / `zoomOnScroll` (trackpad = scroll
  pans, Ctrl/⌘+scroll and pinch zoom).
- Stage S5 (async catch-up + command palette): `catchup.ts`
  (`buildCatchUp(snapshot, { unreadNodeIds, labels, now })`,
  `catchUpCounts`, `nextCatchUpIndex`) produces ordered items
  `unread → proposal → gate → issue`; `CatchUpBar.tsx` renders
  `[data-cc-catchup]` (rows `.cc-catchup-row[data-kind][data-item-id]`,
  active row `.cc-catchup-row-active`, `[data-catchup-nav=prev|next]`,
  `[data-catchup-action=read-all|toggle]`, inline
  `[data-catchup-gate=approve|reject]`); gate decisions go through the shared
  `GateRejectModal` → `gate_decision` op so `BRIEFING.md`, `canvas_read` and
  session notifications stay authoritative. `command-palette.ts` +
  `CommandPalette.tsx` back ⌘/Ctrl+K: `[data-cc-command]`, `.cc-command-input`,
  `.cc-command-item[data-command-id]` with groups `node|board|view|action`
  (`view-frontier|issues|review|unread|running`, `view-list|view-canvas`,
  `create-node`, `arrange`, `export`); node items only appear while typing.
  `collab.ts` gains `runningNodesMatch` (append-only helper).
  Audit loop R1: `catchup.ts` adds a fifth kind `preview` (order
  `unread → proposal → preview → gate → issue`; `CatchUpOptions.previews`
  defaults to `snapshot.previews`; ids `preview:<id>`; row detail
  `待接受 · N 个文件 · 相对时间`; `CatchUpCounts.preview`). Clicking a preview
  row calls `panelApi.openPreviewReview(id)` (the existing `PreviewReview`
  sheet, `.cc-preview-sheet`); accepting/rejecting still goes through
  `store.decidePreview`, never local-only state. `briefing.ts` now renders
  `待接受预览：N 条` (from `ticketStore.listPreviews(board).status==='pending'`),
  matching `canvas_read(view="briefing").pending_previews` and the topbar
  `需我处理` badge — same fact, three surfaces.
