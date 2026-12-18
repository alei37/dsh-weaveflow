/**
 * Pure protocol vocabulary shared by the Host plugin, the pure core, and the
 * browser Client. No Node.js, DOM, React, or DSH imports may appear here: the
 * Client bundle imports this module too.
 */

export const PLUGIN_NAME = 'dsh-weaveflow';
export const PLUGIN_TITLE = '织流';
export const TAB_ID = '@dsh-weaveflow/board';
export const TAB_KIND = 'weaveflow';
export const API_PREFIX = '/api/plugins/dsh-weaveflow';
export const ASSET_PATH = `${API_PREFIX}/asset`;
export const EVENTS_PATH = `${API_PREFIX}/events`;

export const CANVAS_DIR = '.dsh-canvas';
export const DEFAULT_BOARDS_DIR = 'workflows';
export const BRIEFING_REL = '.dsh-canvas/BRIEFING.md';
export const GRAPH_START = '<!-- canvas:graph:start -->';
export const GRAPH_END = '<!-- canvas:graph:end -->';
export const DIRECTIVES_START = '<!-- canvas:directives:start -->';
export const DIRECTIVES_END = '<!-- canvas:directives:end -->';

export const NODE_STATUSES = [
  'pending',
  'ready',
  'running',
  'waiting_review',
  'blocked',
  'done',
  'failed',
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const NODE_KINDS = [
  'step',
  'gate',
  'group_ref',
  'board_link',
  'note',
  'reference',
  'artifact',
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_TYPES = ['normal', 'conditional', 'loop_back'] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

export const CAPABILITIES = [
  'read',
  'propose',
  'topology.write',
  'layout.write',
  'content.write',
  'runtime.write',
  'runtime.report',
  'review.write',
  'admin',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const ACL_MODES = ['role_based', 'open', 'strict'] as const;
export type AclMode = (typeof ACL_MODES)[number];

export const LAYOUT_SCHEMA_VERSION = 1;
export const GRAPH_SCHEMA_VERSION = 1;

/** A node declaration inside the `workflow-graph` block of BOARD.md. */
export interface GraphNode {
  id: string;
  kind: NodeKind;
  /** `human` or `role:<role_id>`; meaningful for kind `gate`. */
  gate_mode?: string;
  /** Board-relative (`nodes/x.md`) or workspace-relative path. */
  source?: string;
  /** Target board id for `board_link` nodes. */
  target_board?: string;
  /** Optional explicit title overriding the node file's title. */
  title?: string;
  [key: string]: unknown;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  condition?: string;
  edge_type?: EdgeType;
  [key: string]: unknown;
}

export interface AutomationRule {
  /** Simple status expression such as `status == 'failed'` or `status == 'done'`. */
  on: string;
  notify: string[];
  /** `false` pauses this rule; `true`/undefined keeps it active. */
  enabled?: boolean;
}

export interface AutomationConfig {
  auto_advance?: boolean;
  rules?: AutomationRule[];
}

export interface BoardGraph {
  schema_version: number;
  board_id: string;
  paused: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
  automation?: AutomationConfig;
  [key: string]: unknown;
}

export interface ArtifactInput {
  id?: string;
  path: string;
  caption?: string;
  pinned?: boolean;
  version?: string;
}

export interface OutputArtifact extends ArtifactInput {
  id: string;
  path: string;
  /** Whether the file exists under the workspace right now. */
  exists?: boolean;
  /** File mtime in milliseconds, used for cache-busting asset URLs. */
  mtime?: number | null;
  /** Where the artifact was declared. */
  origin?: 'frontmatter' | 'markdown';
}

export interface NodeFrontmatter {
  id?: string;
  title?: string;
  status?: NodeStatus;
  owner_session?: string | null;
  owner_role?: string | null;
  tags?: string[];
  summary?: string;
  blocker_reason?: string | null;
  next_action?: string | null;
  outputs?: ArtifactInput[];
  [key: string]: unknown;
}

export interface Directive {
  time?: string;
  author?: string;
  text: string;
  line: number;
  raw: string;
}

export interface ParseIssue {
  code: string;
  message: string;
  line?: number;
  column?: number;
}

export interface ParsedNode {
  raw: string;
  body: string;
  /** 1-based line number of the first body line. */
  bodyStartLine: number;
  totalLines: number;
  hasFrontmatter: boolean;
  frontmatter: NodeFrontmatter | null;
  frontmatterRaw: string;
  bodySha256: string;
  title: string;
  status: NodeStatus;
  summary: string;
  blocker_reason: string | null;
  next_action: string | null;
  tags: string[];
  owner_session: string | null;
  owner_role: string | null;
  outputs: OutputArtifact[];
  directives: Directive[];
  issues: ParseIssue[];
  degraded: boolean;
}

export interface NodeSummary {
  id: string;
  kind: NodeKind;
  title: string;
  status: NodeStatus;
  summary: string;
  tags: string[];
  owner_session: string | null;
  owner_role: string | null;
  /** Structured handoff: why the node is blocked, or null when absent. */
  blocker_reason?: string | null;
  /** Structured handoff: the concrete next step, or null when absent. */
  next_action?: string | null;
  gate_mode?: string;
  source: string;
  source_exists: boolean;
  internal: boolean;
  degraded: boolean;
  issues: ParseIssue[];
  outputs: OutputArtifact[];
  cover: OutputArtifact | null;
  group_id: string | null;
  frozen: boolean;
  frozen_by: string | null;
  /** Number of lines in `.notes.jsonl`. */
  notes_count: number;
  pending_proposals: number;
  has_directives: boolean;
  target_board?: string;
  /** Progress of a `board_link` target board, when resolvable. */
  board_link?: BoardLinkInfo | null;
  /**
   * The latest sidecar review verdict for this node, if any. `null` when no
   * review note exists.
   */
  review?: NoteEntry | null;
}

export interface BoardLinkInfo {
  board_id: string;
  title: string;
  done: number;
  total: number;
  paused: boolean;
  missing: boolean;
  /** Child-board nodes currently blocked (surfaced in briefing / cards). */
  blocked?: number;
  /** Child-board nodes waiting for review/approval. */
  waiting_review?: number;
}

export interface NoteEntry {
  id: string;
  node_id: string;
  ts: string;
  author: {
    kind: 'session' | 'human' | 'system';
    session_id?: string;
    role?: string;
    name?: string;
  };
  kind: 'comment' | 'qc' | 'instruction' | 'review';
  text: string;
  verdict?: 'pass' | 'fail' | 'info';
  data?: unknown;
}

export interface NodeDetail {
  board_id: string;
  node: NodeSummary;
  /** Raw file content (absent when the source is missing). */
  raw: string | null;
  body: string | null;
  body_start_line: number;
  total_lines: number;
  parsed: ParsedNode | null;
  notes: NoteEntry[];
  directives: Directive[];
  file_path: string | null;
  frontmatter: NodeFrontmatter | null;
}

export interface NodeLayout {
  x: number;
  y: number;
  width?: number;
  height?: number;
  group_id?: string | null;
  color?: string | null;
  frozen?: boolean;
  frozen_by?: string | null;
}

export interface GroupLayout {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed?: boolean;
  color?: string | null;
  frozen?: boolean;
  frozen_by?: string | null;
}

export interface StickyNote {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string | null;
  frozen?: boolean;
}

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export interface LayoutData {
  schema_version: number;
  rev: number;
  viewport?: ViewportState;
  groups: GroupLayout[];
  nodes: Record<string, NodeLayout>;
  notes: StickyNote[];
}

export interface BoardMeta {
  id: string;
  title: string;
  path: string;
  pinned: boolean;
  archived: boolean;
}

export interface BoardIndex {
  schema_version: number;
  default_board?: string;
  boards: BoardMeta[];
}

export interface BoardListing {
  id: string;
  title: string;
  path: string;
  pinned: boolean;
  archived: boolean;
  node_count: number;
  done_count: number;
  paused: boolean;
  default?: boolean;
  updated_at?: number;
  error?: ParseIssue | null;
}

export interface Proposal {
  id: string;
  board_id: string;
  session_id: string;
  session_title?: string;
  created_at: string;
  reason: string;
  requested_scope?: string;
  ops: CanvasOp[];
  base_rev?: number;
  status: 'pending' | 'approved' | 'rejected' | 'superseded' | 'conflict';
  decided_at?: string;
  decided_by?: string;
  decision?: 'once' | 'grant' | 'reject';
  /** Human's reason when the proposal was rejected (optional). */
  decision_reason?: string;
  applied_rev?: number;
  error?: string;
}

export interface ProposalSummary {
  id: string;
  board_id: string;
  session_id: string;
  session_title?: string;
  created_at: string;
  reason: string;
  requested_scope?: string;
  status: Proposal['status'];
  op_count: number;
  summary: string;
  /** Structured operations of the proposal (for the change list and preview). */
  ops?: CanvasOp[];
  /** Decision echo (Stage A.3): what happened after the human acted. */
  decision?: Proposal['decision'];
  decided_at?: string;
  decided_by?: string;
  decision_reason?: string;
  applied_rev?: number;
  error?: string;
}

export type TicketTarget =
  | { kind: 'node'; node_id: string }
  | { kind: 'node_lines'; node_id: string; lines: [number, number]; sha256?: string }
  | { kind: 'edge'; edge_id: string }
  | { kind: 'group'; group_id: string }
  | { kind: 'region'; node_ids: string[] }
  | { kind: 'node_image'; node_id: string; output_id: string }
  | { kind: 'board' };

export interface Ticket {
  ticket_id: string;
  board_id: string;
  issued_by: 'human';
  target_session: string;
  targets: TicketTarget[];
  allowed_capabilities: Capability[];
  review_mode: 'direct' | 'preview_then_accept';
  expires_at: string;
  created_at: string;
  status: 'active' | 'used' | 'revoked';
  instruction?: string;
  reference_tokens?: string[];
}

export interface TicketInput {
  board_id: string;
  target_session: string;
  targets: TicketTarget[];
  allowed_capabilities?: Capability[];
  review_mode?: 'direct' | 'preview_then_accept';
  ttl_seconds?: number;
  instruction?: string;
  reference_tokens?: string[];
}

/** A file-level before/after pair produced by a preview or a diff. */
export interface FileSnapshot {
  path: string;
  before: string | null;
  after: string | null;
}

export interface PreviewVisual {
  graph?: BoardGraph;
  layout?: LayoutData;
  nodes?: NodeSummary[];
  changed?: {
    node_ids?: string[];
    edge_ids?: string[];
    group_ids?: string[];
    sticky_ids?: string[];
  };
}

export interface Preview {
  id: string;
  ticket_id: string;
  board_id: string;
  session_id: string;
  created_at: string;
  description?: string;
  files: FileSnapshot[];
  before_rev: number;
  status: 'pending' | 'accepted' | 'rejected' | 'conflict';
  error?: string;
  visual?: PreviewVisual;
}

export interface Alert {
  id: string;
  board_id: string;
  kind: 'FROZEN_EXTERNAL_MODIFY' | 'PARSE_ERROR' | 'LAYOUT_CORRUPT' | 'OTHER';
  node_id?: string;
  path?: string;
  message: string;
  detected_at: string;
  can_rollback?: boolean;
}

export interface Grant {
  capabilities: Capability[];
  scope: string;
}

export interface RoleDefinition {
  title?: string;
  description?: string;
  grants: Grant[];
}

export interface RolesConfig {
  schema_version: number;
  roles: Record<string, RoleDefinition>;
}

export interface AclSessionBinding {
  roles?: string[];
  grants?: Grant[];
}

export interface AclAutoGrant extends Grant {
  session_id: string;
  granted_at?: string;
  granted_by?: string;
  reason?: string;
}

export interface AclConfig {
  schema_version: number;
  mode: AclMode;
  /**
   * When true, a session may claim an unassigned `ready` node by updating
   * `owner_session` (to itself), `status: "running"`, `summary` and
   * `next_action` in one `update_node` op. Explicit `false` denies; when
   * omitted, role_based allows and strict denies.
   */
  allow_claim_unassigned?: boolean;
  sessions: Record<string, AclSessionBinding>;
  auto_grants: AclAutoGrant[];
}

export interface BoardSnapshot {
  workspaceKey: string;
  board: BoardMeta;
  rev: number;
  paused: boolean;
  graph: BoardGraph;
  graph_error: ParseIssue | null;
  nodes: NodeSummary[];
  edges: GraphEdge[];
  layout: LayoutData;
  proposals: ProposalSummary[];
  previews: Preview[];
  alerts: Alert[];
  acl_mode: AclMode;
  board_links: Record<string, BoardLinkInfo>;
  my_roles: string[];
  my_capabilities: Capability[];
  server_time: number;
  /** Whether a layout recovery wrote a fresh layout during this read. */
  layout_recovered?: boolean;
}

export interface WorkspaceContext {
  sessionId: string;
  workspaceKey: string;
  workspaceRoot: string;
  boards: BoardListing[];
  default_board: string | null;
  session_title?: string;
  key_source: 'session-cwd';
}

export interface SessionInfo {
  sessionId: string;
  title: string;
  displayTitle: string;
  cwd: string;
  running: boolean;
  blank: boolean;
  agentAvailable: boolean;
  updatedAt: number;
  parentSessionId?: string;
  origin?: string;
  in_workspace: boolean;
  is_current?: boolean;
}

export interface CanvasError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  current_rev?: number;
}

/** Declarative mutation operations accepted by `canvas_patch` and the HTTP API. */
export type CanvasOp =
  | {
      op: 'add_node';
      node: {
        id?: string;
        title?: string;
        kind?: NodeKind;
        source?: string;
        status?: NodeStatus;
        summary?: string;
        tags?: string[];
        owner_session?: string | null;
        owner_role?: string | null;
        blocker_reason?: string | null;
        next_action?: string | null;
        gate_mode?: string;
        target_board?: string;
        body?: string;
      };
      layout?: { x?: number; y?: number; width?: number; height?: number; group_id?: string | null };
    }
  | { op: 'remove_node'; node_id: string; delete_file?: boolean }
  | {
      op: 'update_node';
      node_id: string;
      patch: {
        title?: string;
        status?: NodeStatus;
        summary?: string;
        tags?: string[];
        owner_session?: string | null;
        owner_role?: string | null;
        blocker_reason?: string | null;
        next_action?: string | null;
        gate_mode?: string;
        target_board?: string;
        kind?: NodeKind;
        source?: string;
      };
    }
  | { op: 'update_node_body'; node_id: string; content: string }
  | {
      op: 'replace_node_lines';
      node_id: string;
      start_line: number;
      end_line: number;
      content: string;
    }
  | {
      op: 'add_edge';
      edge: { id?: string; from: string; to: string; label?: string; condition?: string; edge_type?: EdgeType };
    }
  | {
      op: 'update_edge';
      edge_id: string;
      patch: { label?: string; condition?: string; edge_type?: EdgeType; from?: string; to?: string };
    }
  | { op: 'remove_edge'; edge_id: string }
  | { op: 'set_board_title'; title: string }
  | { op: 'set_paused'; paused: boolean }
  | { op: 'set_automation'; automation: AutomationConfig | null }
  | {
      op: 'set_node_layout';
      node_id: string;
      patch: {
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        group_id?: string | null;
        color?: string | null;
        frozen?: boolean;
        frozen_by?: string | null;
      };
    }
  | {
      op: 'set_layout';
      nodes?: { id: string; x?: number; y?: number; width?: number; height?: number; group_id?: string | null }[];
      groups?: { id: string; x?: number; y?: number; width?: number; height?: number; collapsed?: boolean }[];
      notes?: { id: string; x?: number; y?: number; width?: number; height?: number; text?: string }[];
      viewport?: ViewportState;
    }
  | { op: 'add_group'; group: Partial<GroupLayout> & { id?: string; label?: string } }
  | {
      op: 'update_group';
      group_id: string;
      patch: Partial<Pick<GroupLayout, 'label' | 'x' | 'y' | 'width' | 'height' | 'collapsed' | 'color' | 'frozen' | 'frozen_by'>>;
    }
  | { op: 'remove_group'; group_id: string }
  | { op: 'add_sticky'; note: Partial<StickyNote> & { text?: string; id?: string } }
  | { op: 'update_sticky'; note_id: string; patch: Partial<Pick<StickyNote, 'text' | 'x' | 'y' | 'width' | 'height' | 'color'>> }
  | { op: 'remove_sticky'; note_id: string }
  | { op: 'set_frozen'; target_kind: 'node' | 'group'; target_id: string; frozen: boolean; by?: string }
  | {
      op: 'attach_artifact';
      node_id: string;
      output: { id?: string; path: string; caption?: string; pinned?: boolean; version?: string };
    }
  | { op: 'detach_artifact'; node_id: string; output_id: string }
  | { op: 'pin_artifact'; node_id: string; output_id: string }
  | { op: 'append_directive'; node_id: string; text: string }
  | {
      op: 'gate_decision';
      node_id: string;
      decision: 'approve' | 'reject';
      comment?: string;
      /**
       * Reject only: re-open `loop_back` targets (default `true`). When a target
       * node is not frozen and parses cleanly, it goes back to `ready`, receives
       * the reject reason as `next_action`, and its owner session is notified.
       */
      reopen_loop_back?: boolean;
    }
  | { op: 'relink_source'; node_id: string; source: string };

export interface PatchActor {
  kind: 'human' | 'session' | 'system';
  session_id?: string;
  name?: string;
}

export interface PatchOptions {
  base_rev?: number;
  ticket_id?: string;
  actor: PatchActor;
  /** Internal dry-run that never writes. */
  dry_run?: boolean;
  /**
   * When true, after applying the ops recompute the grouped ELK layout for the
   * whole board and persist it in the same commit. Requires `layout.write` for
   * every node/group target; rejected with active tickets to keep ticket scope
   * strictly locked.
   */
  auto_layout?: boolean;
}

export interface PatchEffects {
  advanced?: string[];
  rules?: { rule: string; session: string; node_id?: string; status?: string }[];
  preview_id?: string;
  /** Nodes re-opened to `ready` by a rejected gate's `loop_back` edges. */
  reopened_loop_back?: string[];
}

export interface PatchResult {
  ok: boolean;
  applied: boolean;
  board_id: string;
  rev?: number;
  preview_id?: string;
  error?: CanvasError;
  changes?: string[];
  effects?: PatchEffects;
  out_of_scope?: { ops: CanvasOp[]; proposal_id?: string; error?: CanvasError };
  ticket?: Ticket;
}

export interface ProposeResult {
  ok: boolean;
  proposal_id?: string;
  status?: 'pending';
  error?: CanvasError;
}

export interface ConflictDetails {
  current_rev: number;
  expected_rev: number;
  latest?: {
    layout?: LayoutData;
    graph?: BoardGraph;
    node_ids?: string[];
  };
}

export type ReferenceSpec =
  | { kind: 'node'; node_id: string; board_id?: string }
  | { kind: 'region'; node_ids: string[]; board_id?: string }
  | { kind: 'group'; group_id: string; board_id?: string }
  | { kind: 'edge'; edge_id: string; board_id?: string }
  | { kind: 'node_lines'; node_id: string; lines: [number, number]; board_id?: string }
  | { kind: 'node_image'; node_id: string; output_id: string; board_id?: string };

export interface ReferenceContext {
  token: string;
  kind: ReferenceSpec['kind'];
  text: string;
  sha256?: string;
  lines?: [number, number];
}

export interface AssignRequest {
  board_id: string;
  /** Session issuing the assignment (the human's current session). */
  session_id?: string;
  target_session?: string;
  references: ReferenceSpec[];
  instruction: string;
  allowed_capabilities?: Capability[];
  review_mode?: 'direct' | 'preview_then_accept';
  /** `send`: post the message into the target session; `draft`: return text for the composer; `none`: ticket only. */
  deliver: 'send' | 'draft' | 'none';
  include_image?: boolean;
  ttl_seconds?: number;
}

export interface AssignResult {
  ok: boolean;
  ticket?: Ticket;
  token_text?: string;
  message?: string;
  delivered?: boolean;
  error?: CanvasError;
}

export interface BoardCreateSpecGroup {
  id?: string;
  label?: string;
  collapsed?: boolean;
  color?: string | null;
  /** Optional explicit member node ids (nodes may also set `group_id`). */
  members?: string[];
}

export interface BoardCreateSpecNode {
  id?: string;
  title?: string;
  kind?: NodeKind;
  status?: NodeStatus;
  summary?: string;
  tags?: string[];
  owner_session?: string | null;
  owner_role?: string | null;
  blocker_reason?: string | null;
  next_action?: string | null;
  gate_mode?: string;
  target_board?: string;
  body?: string;
  group_id?: string | null;
}

export interface BoardCreateSpecEdge {
  id?: string;
  from: string;
  to: string;
  label?: string;
  condition?: string;
  edge_type?: EdgeType;
}

export interface BoardCreateRequest {
  title?: string;
  id?: string;
  path?: string;
  files?: string[];
  template?: 'blank' | 'pipeline';
  /** Optional initial groups for an AI-created project workflow board. */
  groups?: BoardCreateSpecGroup[];
  /** Optional initial nodes (written as `nodes/<id>.md` if not linking files). */
  nodes?: BoardCreateSpecNode[];
  /** Optional initial edges between the created / linked nodes. */
  edges?: BoardCreateSpecEdge[];
  /**
   * Recompute the grouped compound layout after creation (default true).
   * The saved viewport stays unset so the client fits the graph on open.
   */
  auto_layout?: boolean;
}

export interface BoardCreateResult {
  ok: boolean;
  board?: BoardMeta;
  error?: CanvasError;
  /** True when the grouped auto layout was applied during creation. */
  auto_layout?: boolean;
}

// ---------------------------------------------------------------------------
// Activity / audit feed (`ops.jsonl` history + node sidecar notes)
// ---------------------------------------------------------------------------

export interface ActivityActor {
  kind: 'human' | 'session' | 'system';
  session_id?: string;
  name?: string;
  role?: string;
  /** Filled by the host when the session is known (read-only convenience). */
  session_title?: string;
}

export type ActivitySource = 'patch' | 'preview_accept' | 'undo' | 'redo' | 'automation';

export interface ActivityEntry {
  id: string;
  kind: 'change' | 'note';
  ts: string;
  actor: ActivityActor;
  source?: ActivitySource;
  rev?: number;
  /** Primary node to focus when the entry is clicked (first of `node_ids`). */
  node_id?: string;
  node_ids: string[];
  summary: string;
  /** Op names included in a change record (e.g. `update_node`). */
  ops?: string[];
  /** Note metadata when `kind === 'note'`. */
  note_kind?: NoteEntry['kind'];
  verdict?: NoteEntry['verdict'];
  text?: string;
  ticket_id?: string;
}

export interface BoardActivityResult {
  board_id: string;
  rev: number;
  entries: ActivityEntry[];
}

export interface ProposeRequest {
  board_id: string;
  reason: string;
  ops: CanvasOp[];
  requested_scope?: string;
  base_rev?: number;
}

export interface ProposalDecisionRequest {
  board_id: string;
  proposal_id: string;
  decision: 'once' | 'grant' | 'reject';
  /** Optional human reason, recorded on `reject` and echoed to the proposer. */
  reason?: string;
  session_id?: string;
}

export interface ProposalDecisionResult {
  ok: boolean;
  proposal?: ProposalSummary;
  applied?: boolean;
  rev?: number;
  error?: CanvasError;
  granted?: boolean;
}

export interface PreviewDecisionRequest {
  board_id: string;
  preview_id: string;
  decision: 'accept' | 'reject';
}

export interface PreviewDecisionResult {
  ok: boolean;
  rev?: number;
  preview?: Preview;
  error?: CanvasError;
}

export interface NoteAppendRequest {
  board_id: string;
  node_id: string;
  kind?: NoteEntry['kind'];
  text: string;
  verdict?: NoteEntry['verdict'];
  data?: unknown;
}

export interface UndoRedoRequest {
  board_id: string;
  direction: 'undo' | 'redo';
  /** Optional op id target. */
  op_id?: string;
}

export interface UndoRedoResult {
  ok: boolean;
  rev?: number;
  changed?: boolean;
  error?: CanvasError;
}

export interface MarkdownFileListing {
  files: { path: string; title?: string; size?: number; mtime?: number }[];
}

export interface AssetMeta {
  path: string;
  workspaceKey: string;
  mtime: number;
}

export interface LayoutCheckResult {
  overlaps: { a: string; b: string; area: number; suggestion?: { node_id: string; x: number; y: number } }[];
  out_of_bounds: { node_id: string; group_id: string; overflow: { left: number; top: number; right: number; bottom: number } }[];
  crossings: { edge_a: string; edge_b: string; x: number; y: number }[];
  dangling_edges: { edge_id: string; missing: string }[];
  suggestions: Record<string, { x: number; y: number }>;
}

export interface ToolOk<T> {
  ok: true;
  data: T;
}
export interface ToolError {
  ok: false;
  error: CanvasError;
}
export type ToolResult<T> = ToolOk<T> | ToolError;

/** Event payload broadcast over SSE. */
export interface CanvasEvent {
  type: 'invalidate' | 'alert' | 'hello';
  workspaceKey: string;
  board_id?: string;
  rev?: number;
  reason?: string;
  alert?: Alert;
  ts: number;
}

export function isCapability(value: unknown): value is Capability {
  return typeof value === 'string' && (CAPABILITIES as readonly string[]).includes(value);
}

export function isNodeStatus(value: unknown): value is NodeStatus {
  return typeof value === 'string' && (NODE_STATUSES as readonly string[]).includes(value);
}

export function isNodeKind(value: unknown): value is NodeKind {
  return typeof value === 'string' && (NODE_KINDS as readonly string[]).includes(value);
}

export function isEdgeType(value: unknown): value is EdgeType {
  return typeof value === 'string' && (EDGE_TYPES as readonly string[]).includes(value);
}

/** `${API_PREFIX}/asset?workspace=...&path=...&t=...` for an artifact inside a workspace. */
export function assetUrl(workspaceKey: string, relPath: string, mtime?: number | null): string {
  const params = new URLSearchParams();
  params.set('workspace', workspaceKey);
  params.set('path', relPath);
  if (typeof mtime === 'number' && Number.isFinite(mtime)) params.set('t', String(Math.round(mtime)));
  return `${ASSET_PATH}?${params.toString()}`;
}

export function nodeCanvasId(boardId: string, nodeId: string): string {
  return `${boardId}\u0000${nodeId}`;
}

/** Normalize a status label to its CSS token. */
export function statusLabel(status: NodeStatus): string {
  switch (status) {
    case 'pending':
      return '待开始';
    case 'ready':
      return '就绪';
    case 'running':
      return '进行中';
    case 'waiting_review':
      return '待审核';
    case 'blocked':
      return '阻塞';
    case 'done':
      return '完成';
    case 'failed':
      return '失败';
    default:
      return status;
  }
}

export function kindLabel(kind: NodeKind): string {
  switch (kind) {
    case 'step':
      return '步骤';
    case 'gate':
      return '审批门';
    case 'group_ref':
      return '分组';
    case 'board_link':
      return '子画板';
    case 'note':
      return '说明';
    case 'reference':
      return '引用';
    case 'artifact':
      return '结果图';
    default:
      return kind;
  }
}

export function edgeTypeLabel(type: EdgeType | undefined): string {
  switch (type ?? 'normal') {
    case 'conditional':
      return '条件边';
    case 'loop_back':
      return '回环边';
    default:
      return '依赖边';
  }
}
