/**
 * tools.ts — the eight `canvas_*` agent tools (Stage A: briefing view,
 * `canvas_create_board`, `canvas_auto_layout`, 22 schema-described high-frequency
 * CanvasOps and INVALID_OP field hints; Stage 2 adds hand-off fields and more
 * op branches).
 *
 * Every tool resolves its workspace from the calling agent's
 * `exec.agent.session.header.cwd` and acts as a `session` actor
 * (`{ kind: 'session', session_id: exec.agent.id }`). Failures are returned as
 * `{"ok":false,"error":{code,message}}` text (never thrown), and every output
 * is compact JSON text: no base64 blobs, no full diff dumps.
 *
 * Tool contract (DSH 0.3): raw JSON Schema `parameters`, `execute(args, exec)`
 * returning the canonical JSON value, and `output: { schema, render }` where
 * `render(args, value)` returns `[{ type: 'text', text }]`.
 */

import path from 'node:path';

import {
  EDGE_TYPES,
  NODE_KINDS,
  NODE_STATUSES,
  buildNodeNeighbors,
  checkLayout,
  suggestLayout,
  type ActivityEntry,
  type BoardActivityResult,
  type BoardCreateRequest,
  type BoardCreateResult,
  type BoardSnapshot,
  type CanvasError,
  type CanvasOp,
  type Capability,
  type LayoutCheckResult,
  type NodeDetail,
  type NodeSummary,
  type PatchActor,
  type PatchResult,
  type ProposeResult,
} from '@dsh-weaveflow/core';

import {
  canonicalizePath,
  errorMessage,
  isRecord,
  type HostAdapter,
  type HostLoggerLike,
} from './host-adapter.js';
import { decorateToolError } from './tool-guidance.js';
import type { WorkspaceRegistry, WorkspaceRuntime } from './workspaces.js';

const TOOL_NAMES = [
  'canvas_list_boards',
  'canvas_read',
  'canvas_create_board',
  'canvas_patch',
  'canvas_auto_layout',
  'canvas_propose',
  'canvas_note_append',
  'canvas_layout_check',
] as const;

/** Structured tool-level failure that is safe to expose to the model. */
class ToolIssue extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolIssue';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : 'null';
  } catch {
    return JSON.stringify({ error: '输出无法序列化' });
  }
}

function errorPayload(error: unknown): { ok: false; error: CanvasError } {
  if (error instanceof ToolIssue) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  if (error !== null && typeof error === 'object' && typeof (error as any).code === 'string') {
    const value = error as { code: string; message?: unknown; details?: Record<string, unknown> };
    return {
      ok: false,
      error: {
        code: value.code,
        message: typeof value.message === 'string' && value.message ? value.message : value.code,
        ...(value.details !== undefined ? { details: value.details } : {}),
      },
    };
  }
  return {
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: errorMessage(error) || '内部错误' },
  };
}

function errorText(error: unknown): string {
  return safeStringify(errorPayload(error));
}

function truncate(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断，共 ${text.length} 字符]`;
}

function countLines(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  if (text === '') return 0;
  return text.split(/\r?\n/).length;
}

function summarizeNoteData(data: unknown): unknown {
  if (data === undefined || data === null) return undefined;
  let text = '';
  try {
    text = JSON.stringify(data) ?? '';
  } catch {
    return '[无法序列化]';
  }
  if (text.length > 1500 || text.includes(';base64,')) return { omitted: true, length: text.length };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// Stage A: agent-facing CanvasOp schema + structural validation
// ---------------------------------------------------------------------------

interface AgentOpSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  expectedFields: string[];
  fieldHints: Record<string, string>;
  hint: string;
  validate: (op: Record<string, any>) => string | null;
}

function opBranch(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return {
    type: 'object',
    properties: { op: { const: name }, ...properties },
    required: ['op', ...required],
    additionalProperties: true,
    description,
  };
}

/** Required-field check used for malformed known ops (INVALID_OP, never store.patch). */
function missingOrWrong(
  op: Record<string, any>,
  key: string,
  label: string,
  kind: 'string' | 'number' | 'object' | 'boolean',
  enumValues?: readonly string[],
): string | null {
  const value = op[key];
  const expected = `${kind}${enumValues ? `：${enumValues.join(' / ')}` : ''}`;
  if (value === undefined || value === null) return `缺少必填字段 ${label}（应为 ${expected}）`;
  if (kind === 'string' && typeof value !== 'string') return `字段 ${label} 应为 string`;
  if (kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
    return `字段 ${label} 应为 number`;
  }
  if (kind === 'object' && !isRecord(value)) return `字段 ${label} 应为 object`;
  if (kind === 'boolean' && typeof value !== 'boolean') return `字段 ${label} 应为 boolean`;
  if (enumValues && typeof value === 'string' && !enumValues.includes(value)) {
    return `字段 ${label} 必须是 ${enumValues.join(' / ')} 之一`;
  }
  return null;
}

const NODE_PROPERTY_SCHEMA: Record<string, unknown> = {
  title: { type: 'string', description: '标题' },
  kind: { type: 'string', enum: [...NODE_KINDS], description: '节点类型' },
  status: { type: 'string', enum: [...NODE_STATUSES], description: '节点状态' },
  summary: { type: 'string', description: '摘要' },
  tags: { type: 'array', items: { type: 'string' }, description: '标签' },
  owner_session: { type: ['string', 'null'], description: '负责会话 id' },
  owner_role: { type: ['string', 'null'], description: '负责角色' },
  gate_mode: { type: 'string', description: '审批门模式（如 human / role:<id>）' },
  target_board: { type: 'string', description: 'board_link 目标画板 id' },
  source: { type: 'string', description: '节点 Markdown 源文件（工作区相对路径）' },
  blocker_reason: {
    type: ['string', 'null'],
    description: '阻塞原因（交接字段，可写；null 清除）',
  },
  next_action: {
    type: ['string', 'null'],
    description: '下一步行动/交接说明（交接字段，可写；null 清除）',
  },
};

const NODE_LAYOUT_SCHEMA: Record<string, unknown> = {
  x: { type: 'number', description: 'X 坐标（像素）' },
  y: { type: 'number', description: 'Y 坐标（像素）' },
  width: { type: 'number', description: '宽度' },
  height: { type: 'number', description: '高度' },
  group_id: { type: ['string', 'null'], description: '所属分组 id；null 表示移出分组' },
  color: { type: ['string', 'null'], description: '节点颜色' },
};

const EDGE_PATCH_SCHEMA: Record<string, unknown> = {
  label: { type: 'string', description: '边标签' },
  condition: { type: 'string', description: '条件表达式' },
  edge_type: { type: 'string', enum: [...EDGE_TYPES], description: '边类型' },
  from: { type: 'string', description: '起点节点 id' },
  to: { type: 'string', description: '终点节点 id' },
};

const AGENT_OPS: AgentOpSpec[] = [
  {
    name: 'add_node',
    description: '新增节点（写入 nodes/<id>.md）',
    schema: opBranch(
      'add_node',
      '新增节点',
      {
        node: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '节点 id（可选，缺省由标题生成）' },
            ...NODE_PROPERTY_SCHEMA,
            body: { type: 'string', description: 'Markdown 正文' },
          },
          additionalProperties: true,
        },
        layout: {
          type: 'object',
          properties: NODE_LAYOUT_SCHEMA,
          additionalProperties: true,
          description: '可选初始布局',
        },
      },
      ['node'],
    ),
    expectedFields: ['node'],
    fieldHints: {
      node: 'object：节点定义（建议填 title；可含 id/title/kind/status/summary/tags/owner_session/owner_role/gate_mode/target_board/body/source/blocker_reason/next_action）',
      layout: 'object（可选）：初始位置 {x,y,width,height,group_id}',
    },
    hint: '示例：{"op":"add_node","node":{"title":"调研","kind":"step","status":"ready"},"layout":{"x":80,"y":80}}',
    validate: (op) => missingOrWrong(op, 'node', 'node', 'object'),
  },
  {
    name: 'update_node',
    description: '修改节点属性、状态或摘要',
    schema: opBranch(
      'update_node',
      '修改节点属性、状态或摘要',
      {
        node_id: { type: 'string', description: '目标节点 id' },
        patch: {
          type: 'object',
          properties: { ...NODE_PROPERTY_SCHEMA },
          additionalProperties: true,
          description: '要修改的字段',
        },
      },
      ['node_id', 'patch'],
    ),
    expectedFields: ['node_id', 'patch'],
    fieldHints: {
      node_id: 'string：目标节点 id',
      patch: 'object：要修改的字段，可含 title/status/summary/tags/owner_session/owner_role/gate_mode/target_board/kind/source/blocker_reason/next_action',
    },
    hint: '示例：{"op":"update_node","node_id":"plan","patch":{"status":"running","summary":"进行中"}}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'patch', 'patch', 'object'),
  },
  {
    name: 'remove_node',
    description: '删除节点及其关联连线（可选删除节点文件）',
    schema: opBranch(
      'remove_node',
      '删除节点及其关联连线',
      {
        node_id: { type: 'string', description: '要删除的节点 id' },
        delete_file: { type: 'boolean', description: '是否同时删除 nodes/<id>.md（默认 true）' },
      },
      ['node_id'],
    ),
    expectedFields: ['node_id'],
    fieldHints: {
      node_id: 'string：要删除的节点 id',
      delete_file: 'boolean（可选）：是否同时删除节点 Markdown 文件，默认 true',
    },
    hint: '示例：{"op":"remove_node","node_id":"plan","delete_file":true}',
    validate: (op) => missingOrWrong(op, 'node_id', 'node_id', 'string'),
  },
  {
    name: 'update_node_body',
    description: '整体替换节点 Markdown 正文',
    schema: opBranch(
      'update_node_body',
      '整体替换节点 Markdown 正文',
      {
        node_id: { type: 'string', description: '目标节点 id' },
        content: { type: 'string', description: '新的 Markdown 正文' },
      },
      ['node_id', 'content'],
    ),
    expectedFields: ['node_id', 'content'],
    fieldHints: {
      node_id: 'string：目标节点 id',
      content: 'string：新的 Markdown 正文（替换 body）',
    },
    hint: '示例：{"op":"update_node_body","node_id":"plan","content":"## 正文\\n\\n内容"}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'content', 'content', 'string'),
  },
  {
    name: 'replace_node_lines',
    description: '按行号范围替换节点文件内容',
    schema: opBranch(
      'replace_node_lines',
      '按行号范围替换节点文件内容',
      {
        node_id: { type: 'string', description: '目标节点 id' },
        start_line: { type: 'number', description: '起始行号（从 1 开始）' },
        end_line: { type: 'number', description: '结束行号（含）' },
        content: { type: 'string', description: '替换后的内容' },
      },
      ['node_id', 'start_line', 'end_line', 'content'],
    ),
    expectedFields: ['node_id', 'start_line', 'end_line', 'content'],
    fieldHints: {
      node_id: 'string：目标节点 id',
      start_line: 'number：起始行号（从 1 开始）',
      end_line: 'number：结束行号（含）',
      content: 'string：替换后的内容',
    },
    hint: '示例：{"op":"replace_node_lines","node_id":"plan","start_line":5,"end_line":6,"content":"新的两行"',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'start_line', 'start_line', 'number') ??
      missingOrWrong(op, 'end_line', 'end_line', 'number') ??
      missingOrWrong(op, 'content', 'content', 'string'),
  },
  {
    name: 'add_edge',
    description: '新增有向连线',
    schema: opBranch(
      'add_edge',
      '新增有向连线',
      {
        edge: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '边 id（可选）' },
            from: { type: 'string', description: '起点节点 id' },
            to: { type: 'string', description: '终点节点 id' },
            label: { type: 'string', description: '边标签' },
            condition: { type: 'string', description: '条件表达式' },
            edge_type: { type: 'string', enum: [...EDGE_TYPES], description: '边类型' },
          },
          required: ['from', 'to'],
          additionalProperties: true,
        },
      },
      ['edge'],
    ),
    expectedFields: ['edge', 'edge.from', 'edge.to'],
    fieldHints: {
      edge: 'object：边定义，必填 from/to；可含 id/label/condition/edge_type',
      'edge.from': 'string：起点节点 id',
      'edge.to': 'string：终点节点 id',
      'edge.edge_type': `string 枚举：${EDGE_TYPES.join(' / ')}`,
    },
    hint: '示例：{"op":"add_edge","edge":{"from":"plan","to":"execute","label":"完成后执行","edge_type":"normal"}}',
    validate: (op) =>
      missingOrWrong(op, 'edge', 'edge', 'object') ??
      missingOrWrong(op.edge, 'from', 'edge.from', 'string') ??
      missingOrWrong(op.edge, 'to', 'edge.to', 'string'),
  },
  {
    name: 'update_edge',
    description: '修改边属性',
    schema: opBranch(
      'update_edge',
      '修改边属性',
      {
        edge_id: { type: 'string', description: '边 id' },
        patch: {
          type: 'object',
          properties: { ...EDGE_PATCH_SCHEMA },
          additionalProperties: true,
          description: '要修改的边字段',
        },
      },
      ['edge_id', 'patch'],
    ),
    expectedFields: ['edge_id', 'patch'],
    fieldHints: {
      edge_id: 'string：边 id',
      patch: 'object：可修改 label/condition/edge_type/from/to',
    },
    hint: '示例：{"op":"update_edge","edge_id":"e_plan_execute","patch":{"label":"新标签"}}',
    validate: (op) =>
      missingOrWrong(op, 'edge_id', 'edge_id', 'string') ??
      missingOrWrong(op, 'patch', 'patch', 'object'),
  },
  {
    name: 'remove_edge',
    description: '删除边',
    schema: opBranch(
      'remove_edge',
      '删除边',
      {
        edge_id: { type: 'string', description: '要删除的边 id' },
      },
      ['edge_id'],
    ),
    expectedFields: ['edge_id'],
    fieldHints: { edge_id: 'string：要删除的边 id' },
    hint: '示例：{"op":"remove_edge","edge_id":"e_plan_execute"}',
    validate: (op) => missingOrWrong(op, 'edge_id', 'edge_id', 'string'),
  },
  {
    name: 'set_board_title',
    description: '重命名画板标题',
    schema: opBranch(
      'set_board_title',
      '重命名画板标题',
      {
        title: { type: 'string', description: '新的画板标题' },
      },
      ['title'],
    ),
    expectedFields: ['title'],
    fieldHints: { title: 'string：新的画板标题（非空）' },
    hint: '示例：{"op":"set_board_title","title":"发布流程 v2"}',
    validate: (op) => {
      const issue = missingOrWrong(op, 'title', 'title', 'string');
      if (issue) return issue;
      return typeof op.title === 'string' && op.title.trim() === '' ? '字段 title 不能为空' : null;
    },
  },
  {
    name: 'set_paused',
    description: '暂停或恢复画板自动推进',
    schema: opBranch(
      'set_paused',
      '暂停或恢复画板自动推进',
      {
        paused: { type: 'boolean', description: 'true 暂停自动推进；false 恢复' },
      },
      ['paused'],
    ),
    expectedFields: ['paused'],
    fieldHints: { paused: 'boolean：true 暂停画板自动推进；false 恢复' },
    hint: '示例：{"op":"set_paused","paused":true}',
    validate: (op) => missingOrWrong(op, 'paused', 'paused', 'boolean'),
  },
  {
    name: 'add_group',
    description: '新增分组',
    schema: opBranch(
      'add_group',
      '新增分组',
      {
        group: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '分组 id（可选，缺省自动生成）' },
            label: { type: 'string', description: '分组名称' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            collapsed: { type: 'boolean', description: '是否折叠' },
            color: { type: ['string', 'null'], description: '分组颜色' },
          },
          additionalProperties: true,
          description: '分组定义',
        },
      },
      ['group'],
    ),
    expectedFields: ['group'],
    fieldHints: {
      group: 'object：分组定义，可含 id/label/x/y/width/height/collapsed/color',
    },
    hint: '示例：{"op":"add_group","group":{"id":"grp_stage1","label":"阶段一","x":40,"y":40}}',
    validate: (op) => missingOrWrong(op, 'group', 'group', 'object'),
  },
  {
    name: 'update_group',
    description: '修改分组属性（名称/位置/尺寸/折叠/颜色）',
    schema: opBranch(
      'update_group',
      '修改分组属性',
      {
        group_id: { type: 'string', description: '分组 id' },
        patch: {
          type: 'object',
          properties: {
            label: { type: 'string', description: '分组名称' },
            x: { type: 'number', description: 'X 坐标（像素）' },
            y: { type: 'number', description: 'Y 坐标（像素）' },
            width: { type: 'number', description: '宽度' },
            height: { type: 'number', description: '高度' },
            collapsed: { type: 'boolean', description: '是否折叠' },
            color: { type: ['string', 'null'], description: '分组颜色' },
            frozen: { type: 'boolean', description: '是否冻结（仅人类可修改）' },
            frozen_by: { type: ['string', 'null'], description: '冻结人（仅人类可修改）' },
          },
          additionalProperties: true,
          description: '要修改的分组字段',
        },
      },
      ['group_id', 'patch'],
    ),
    expectedFields: ['group_id', 'patch'],
    fieldHints: {
      group_id: 'string：分组 id',
      patch: 'object：可修改 label/x/y/width/height/collapsed/color（frozen/frozen_by 仅人类可修改）',
    },
    hint: '示例：{"op":"update_group","group_id":"grp_stage1","patch":{"label":"阶段一","collapsed":false}}',
    validate: (op) =>
      missingOrWrong(op, 'group_id', 'group_id', 'string') ??
      missingOrWrong(op, 'patch', 'patch', 'object'),
  },
  {
    name: 'remove_group',
    description: '删除分组（组内节点移出分组，不删除节点）',
    schema: opBranch(
      'remove_group',
      '删除分组',
      {
        group_id: { type: 'string', description: '要删除的分组 id' },
      },
      ['group_id'],
    ),
    expectedFields: ['group_id'],
    fieldHints: { group_id: 'string：要删除的分组 id' },
    hint: '示例：{"op":"remove_group","group_id":"grp_stage1"}',
    validate: (op) => missingOrWrong(op, 'group_id', 'group_id', 'string'),
  },
  {
    name: 'set_node_layout',
    description: '调整节点位置/尺寸/所属分组',
    schema: opBranch(
      'set_node_layout',
      '调整节点位置、尺寸或所属分组',
      {
        node_id: { type: 'string', description: '节点 id' },
        patch: {
          type: 'object',
          properties: { ...NODE_LAYOUT_SCHEMA },
          additionalProperties: true,
          description: '布局字段',
        },
      },
      ['node_id', 'patch'],
    ),
    expectedFields: ['node_id', 'patch'],
    fieldHints: {
      node_id: 'string：节点 id',
      patch: 'object：可修改 x/y/width/height/group_id/color（数字为像素坐标）',
    },
    hint: '示例：{"op":"set_node_layout","node_id":"plan","patch":{"x":80,"y":80,"group_id":"grp_stage1"}}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'patch', 'patch', 'object'),
  },
  {
    name: 'add_sticky',
    description: '新增便签（画布笔记）',
    schema: opBranch(
      'add_sticky',
      '新增便签',
      {
        note: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '便签 id（可选，缺省自动生成 note_N）' },
            text: { type: 'string', description: '便签正文' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            color: { type: ['string', 'null'], description: '便签颜色' },
          },
          additionalProperties: true,
          description: '便签定义',
        },
      },
      ['note'],
    ),
    expectedFields: ['note'],
    fieldHints: {
      note: 'object：便签定义，可含 id/text/x/y/width/height/color',
    },
    hint: '示例：{"op":"add_sticky","note":{"id":"s1","text":"注意验收标准","x":900,"y":120,"width":220,"height":120}}',
    validate: (op) => missingOrWrong(op, 'note', 'note', 'object'),
  },
  {
    name: 'update_sticky',
    description: '修改便签正文/位置/尺寸/颜色',
    schema: opBranch(
      'update_sticky',
      '修改便签属性',
      {
        note_id: { type: 'string', description: '便签 id' },
        patch: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '便签正文' },
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            color: { type: ['string', 'null'], description: '便签颜色' },
          },
          additionalProperties: true,
          description: '要修改的便签字段',
        },
      },
      ['note_id', 'patch'],
    ),
    expectedFields: ['note_id', 'patch'],
    fieldHints: {
      note_id: 'string：便签 id',
      patch: 'object：可修改 text/x/y/width/height/color',
    },
    hint: '示例：{"op":"update_sticky","note_id":"s1","patch":{"text":"更新说明"}}',
    validate: (op) =>
      missingOrWrong(op, 'note_id', 'note_id', 'string') ??
      missingOrWrong(op, 'patch', 'patch', 'object'),
  },
  {
    name: 'remove_sticky',
    description: '删除便签',
    schema: opBranch(
      'remove_sticky',
      '删除便签',
      {
        note_id: { type: 'string', description: '要删除的便签 id' },
      },
      ['note_id'],
    ),
    expectedFields: ['note_id'],
    fieldHints: { note_id: 'string：要删除的便签 id' },
    hint: '示例：{"op":"remove_sticky","note_id":"s1"}',
    validate: (op) => missingOrWrong(op, 'note_id', 'note_id', 'string'),
  },
  {
    name: 'attach_artifact',
    description: '为节点关联产出文件（写入 frontmatter outputs）',
    schema: opBranch(
      'attach_artifact',
      '为节点关联产出文件',
      {
        node_id: { type: 'string', description: '节点 id' },
        output: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '产出 id（可选）' },
            path: { type: 'string', description: '工作区相对文件路径' },
            caption: { type: 'string', description: '说明文字' },
            pinned: { type: 'boolean', description: '是否置顶' },
            version: { type: 'string', description: '版本（可选）' },
          },
          required: ['path'],
          additionalProperties: true,
        },
      },
      ['node_id', 'output'],
    ),
    expectedFields: ['node_id', 'output', 'output.path'],
    fieldHints: {
      node_id: 'string：节点 id',
      output: 'object：产出定义，必填 path；可含 id/caption/pinned/version',
      'output.path': 'string：工作区相对文件路径',
    },
    hint: '示例：{"op":"attach_artifact","node_id":"plan","output":{"path":"artifacts/plan.md","caption":"规划文档"}}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'output', 'output', 'object') ??
      missingOrWrong(op.output, 'path', 'output.path', 'string'),
  },
  {
    name: 'detach_artifact',
    description: '解除节点与产出文件的关联（从 frontmatter outputs 移除）',
    schema: opBranch(
      'detach_artifact',
      '解除节点产出关联',
      {
        node_id: { type: 'string', description: '节点 id' },
        output_id: { type: 'string', description: '要移除的产出 id' },
      },
      ['node_id', 'output_id'],
    ),
    expectedFields: ['node_id', 'output_id'],
    fieldHints: {
      node_id: 'string：节点 id',
      output_id: 'string：要移除的产出 id（outputs 中的 id）',
    },
    hint: '示例：{"op":"detach_artifact","node_id":"plan","output_id":"plan_md"}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'output_id', 'output_id', 'string'),
  },
  {
    name: 'pin_artifact',
    description: '置顶节点产出文件（列表排到最前，pinned=true）',
    schema: opBranch(
      'pin_artifact',
      '置顶节点产出',
      {
        node_id: { type: 'string', description: '节点 id' },
        output_id: { type: 'string', description: '要置顶的产出 id' },
      },
      ['node_id', 'output_id'],
    ),
    expectedFields: ['node_id', 'output_id'],
    fieldHints: {
      node_id: 'string：节点 id',
      output_id: 'string：要置顶的产出 id（outputs 中的 id）',
    },
    hint: '示例：{"op":"pin_artifact","node_id":"plan","output_id":"plan_md"}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'output_id', 'output_id', 'string'),
  },
  {
    name: 'append_directive',
    description: '向节点追加指令',
    schema: opBranch(
      'append_directive',
      '向节点追加指令',
      {
        node_id: { type: 'string', description: '节点 id' },
        text: { type: 'string', description: '指令内容' },
      },
      ['node_id', 'text'],
    ),
    expectedFields: ['node_id', 'text'],
    fieldHints: {
      node_id: 'string：节点 id',
      text: 'string：追加的指令内容',
    },
    hint: '示例：{"op":"append_directive","node_id":"plan","text":"补充验收标准"}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'text', 'text', 'string'),
  },
  {
    name: 'gate_decision',
    description: '对审批门节点做出通过/驳回决定（人工门仅人类可操作）',
    schema: opBranch(
      'gate_decision',
      '对审批门节点做出通过/驳回决定（人工门仅人类可操作）',
      {
        node_id: { type: 'string', description: '审批门节点 id' },
        decision: { type: 'string', enum: ['approve', 'reject'], description: '决定：通过或驳回' },
        comment: { type: 'string', description: '审批意见（可选）' },
      },
      ['node_id', 'decision'],
    ),
    expectedFields: ['node_id', 'decision'],
    fieldHints: {
      node_id: 'string：审批门节点 id',
      decision: 'string 枚举：approve / reject',
      comment: 'string（可选）：审批意见',
    },
    hint: '示例：{"op":"gate_decision","node_id":"accept","decision":"approve","comment":"验收通过"}',
    validate: (op) =>
      missingOrWrong(op, 'node_id', 'node_id', 'string') ??
      missingOrWrong(op, 'decision', 'decision', 'string', ['approve', 'reject']),
  },
];

const AGENT_OP_BY_NAME = new Map<string, AgentOpSpec>(AGENT_OPS.map((spec) => [spec.name, spec]));

const OP_ITEMS_SCHEMA = {
  type: 'object',
  properties: { op: { type: 'string' } },
  required: ['op'],
  description:
    '单个 CanvasOp：必须是带 op 字符串的对象；oneOf 列出 22 种常用操作的精确字段结构（按 op 选择对应分支）。核心的其他操作仍可在运行时提交。',
  oneOf: AGENT_OPS.map((spec) => spec.schema),
};

type AgentOpCheck =
  | { kind: 'INVALID_OPS'; message: string }
  | { kind: 'INVALID_OP'; error: CanvasError }
  | null;

/** Validate the 22 schema-described ops before calling the store. */
function validateAgentOps(ops: unknown[]): AgentOpCheck {
  for (let index = 0; index < ops.length; index += 1) {
    const raw = ops[index];
    if (!isRecord(raw) || typeof raw.op !== 'string') {
      return { kind: 'INVALID_OPS', message: '每个操作必须是带 op 字段的对象' };
    }
    const spec = AGENT_OP_BY_NAME.get(raw.op);
    if (!spec) continue; // Unknown/other core ops are left to the store.
    const issue = spec.validate(raw);
    if (issue) {
      const error: CanvasError = {
        code: 'INVALID_OP',
        message: `操作 #${index + 1}（${raw.op}）结构不合法：${issue}`,
        details: {
          op_index: index,
          op: raw.op,
          expected_fields: [...spec.expectedFields],
          field_hints: { ...spec.fieldHints },
          hint: spec.hint,
        },
      };
      return { kind: 'INVALID_OP', error };
    }
  }
  return null;
}

function extractOpIndexFromMessage(message: string): number | undefined {
  const indexed = /ops\[(\d+)\]/.exec(message);
  if (indexed) return Number(indexed[1]);
  const chinese = /第\s*(\d+)\s*个/.exec(message);
  if (chinese) return Math.max(0, Number(chinese[1]) - 1);
  return undefined;
}

/** Enrich store INVALID_OP errors with op_index / expected_fields / hint. */
function enrichInvalidOpError(error: CanvasError, ops: unknown[]): CanvasError {
  if (error.code !== 'INVALID_OP') return error;
  const existing: Record<string, unknown> = isRecord(error.details) ? { ...error.details } : {};
  const parsedIndex =
    typeof existing.op_index === 'number' ? existing.op_index : extractOpIndexFromMessage(error.message);
  const opEntry = typeof parsedIndex === 'number' && Array.isArray(ops) ? ops[parsedIndex] : undefined;
  let opName =
    typeof existing.op === 'string'
      ? existing.op
      : isRecord(opEntry) && typeof opEntry.op === 'string'
        ? opEntry.op
        : undefined;
  if (!opName) {
    const matched = /未知(?:画布)?操作：(.+)$/.exec(error.message);
    if (matched && matched[1]?.trim()) opName = matched[1].trim();
  }
  const spec = opName ? AGENT_OP_BY_NAME.get(opName) : undefined;
  if (typeof parsedIndex !== 'number' && !opName && !spec) return error;
  const details: Record<string, unknown> = { ...existing };
  if (typeof parsedIndex === 'number' && details.op_index === undefined) details.op_index = parsedIndex;
  if (opName && details.op === undefined) details.op = opName;
  if (spec) {
    if (details.expected_fields === undefined) details.expected_fields = [...spec.expectedFields];
    if (details.field_hints === undefined) details.field_hints = { ...spec.fieldHints };
  }
  if (details.hint === undefined) {
    details.hint = spec
      ? spec.hint
      : opName
        ? `未知操作「${opName}」；可用操作见 canvas_patch 的 ops.items.oneOf（22 种常用操作）`
        : '请检查 ops 中每个操作的 op 名称与必填字段（见 canvas_patch 的 ops.items.oneOf）';
  }
  return { ...error, details };
}

// ---------------------------------------------------------------------------
// Stage A: board creation / auto-layout parameter schemas
// ---------------------------------------------------------------------------

const CREATE_GROUP_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '分组 id（可选，缺省自动生成 grp_N）' },
    label: { type: 'string', description: '分组名称' },
    collapsed: { type: 'boolean', description: '是否折叠（默认 false）' },
    color: { type: 'string', description: '分组颜色（可选）' },
    members: {
      type: 'array',
      items: { type: 'string' },
      description: '成员节点 id（也可在 node.group_id 指定）',
    },
  },
  additionalProperties: false,
};

const CREATE_NODE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '节点 id（可选，缺省由标题生成）' },
    title: { type: 'string', description: '节点标题' },
    kind: { type: 'string', enum: [...NODE_KINDS], description: '节点类型，默认 step' },
    status: { type: 'string', enum: [...NODE_STATUSES], description: '初始状态，默认 pending' },
    summary: { type: 'string', description: '摘要' },
    tags: { type: 'array', items: { type: 'string' }, description: '标签' },
    owner_session: { type: 'string', description: '负责会话 id（可选）' },
    owner_role: { type: 'string', description: '负责角色（可选）' },
    gate_mode: { type: 'string', description: '审批门模式（gate 节点，默认 human）' },
    target_board: { type: 'string', description: 'board_link 目标画板 id' },
    body: { type: 'string', description: 'Markdown 正文' },
    group_id: { type: 'string', description: '所属分组 id（可选）' },
  },
  additionalProperties: false,
};

const CREATE_EDGE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '边 id（可选）' },
    from: { type: 'string', description: '起点节点 id' },
    to: { type: 'string', description: '终点节点 id' },
    label: { type: 'string', description: '边标签' },
    condition: { type: 'string', description: '条件表达式' },
    edge_type: { type: 'string', enum: [...EDGE_TYPES], description: '边类型，默认 normal' },
  },
  required: ['from', 'to'],
  additionalProperties: false,
};

const CREATE_PARAMS = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '画板标题' },
    id: { type: 'string', description: '画板 id（仅字母、数字、下划线、连字符；可选，缺省由标题生成）' },
    template: {
      type: 'string',
      enum: ['blank', 'pipeline'],
      description: '模板：blank（默认，空白或仅使用 groups/nodes/edges）/ pipeline（内置 规划→执行→验收 起步流水线）',
    },
    groups: {
      type: 'array',
      items: CREATE_GROUP_ITEM_SCHEMA,
      description: '初始分组（可选）',
    },
    nodes: {
      type: 'array',
      items: CREATE_NODE_ITEM_SCHEMA,
      description: '初始节点（可选；写入 workflows/<board>/nodes/<id>.md）',
    },
    edges: {
      type: 'array',
      items: CREATE_EDGE_ITEM_SCHEMA,
      description: '初始连线（可选；from/to 必须是 nodes 中的节点 id）',
    },
    auto_layout: {
      type: 'boolean',
      default: true,
      description: '创建后是否自动排版（默认 true；false 时使用简单网格布局）',
    },
  },
  additionalProperties: false,
};

const AUTO_LAYOUT_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    direction: {
      type: 'string',
      enum: ['RIGHT', 'DOWN'],
      default: 'RIGHT',
      description: '排版方向：RIGHT（默认，从左到右）或 DOWN（从上到下）',
    },
    base_rev: {
      type: 'number',
      description: '读取时的画板 rev（可选）；不一致会返回 CONFLICT 错误',
    },
  },
  additionalProperties: false,
};


/** Compact group progress projections (never geometry). */
function compactGroups(snapshot: BoardSnapshot) {
  const stats = new Map<string, { members: number; done: number }>();
  for (const node of snapshot.nodes ?? []) {
    const gid = node.group_id;
    if (!gid) continue;
    const entry = stats.get(gid) ?? { members: 0, done: 0 };
    entry.members += 1;
    if (node.status === 'done') entry.done += 1;
    stats.set(gid, entry);
  }
  return (snapshot.layout?.groups ?? []).map((group) => ({
    id: group.id,
    label: group.label ?? '',
    collapsed: group.collapsed === true,
    frozen: group.frozen === true,
    member_count: stats.get(group.id)?.members ?? 0,
    done_count: stats.get(group.id)?.done ?? 0,
  }));
}

function compactStickyNotes(snapshot: BoardSnapshot) {
  return (snapshot.layout?.notes ?? []).map((note) => ({
    id: note.id,
    text: truncate(note.text ?? '', 400),
  }));
}

/**
 * Per-group phase progress for the briefing view, matching BRIEFING.md's
 * `阶段进度` line: groups in `layout.groups` order, plus an `未分组` bucket
 * only when ungrouped nodes exist. Keeps only id/label/done/total (no coords).
 */
function briefingGroups(snapshot: BoardSnapshot): Array<{ id: string; label: string; done: number; total: number }> {
  const groups = snapshot.layout?.groups ?? [];
  const known = new Set(groups.map((group) => group.id));
  const totalByGroup = new Map<string, number>();
  const doneByGroup = new Map<string, number>();
  let ungroupedTotal = 0;
  let ungroupedDone = 0;
  for (const node of snapshot.nodes ?? []) {
    const groupId = node.group_id;
    if (typeof groupId === 'string' && groupId !== '' && known.has(groupId)) {
      totalByGroup.set(groupId, (totalByGroup.get(groupId) ?? 0) + 1);
      if (node.status === 'done') doneByGroup.set(groupId, (doneByGroup.get(groupId) ?? 0) + 1);
    } else {
      ungroupedTotal += 1;
      if (node.status === 'done') ungroupedDone += 1;
    }
  }
  const result = groups.map((group) => ({
    id: group.id,
    label: (typeof group.label === 'string' && group.label.trim() !== '' ? group.label.trim() : '') || group.id,
    done: doneByGroup.get(group.id) ?? 0,
    total: totalByGroup.get(group.id) ?? 0,
  }));
  if (ungroupedTotal > 0) result.push({ id: '', label: '未分组', done: ungroupedDone, total: ungroupedTotal });
  return result;
}

function briefingReason(node: NodeSummary): string {
  const blocker = typeof node.blocker_reason === 'string' ? node.blocker_reason.trim() : '';
  const next = typeof node.next_action === 'string' ? node.next_action.trim() : '';
  if (node.status === 'waiting_review') {
    if (next) return truncate(next, 300);
    if (blocker) return truncate(blocker, 300);
  } else if (node.status === 'blocked' || node.status === 'failed') {
    if (blocker) return truncate(blocker, 300);
    if (next) return truncate(next, 300);
  }
  const summary = typeof node.summary === 'string' ? node.summary.trim() : '';
  if (summary) return truncate(summary, 300);
  const reviewText = node.review && typeof node.review.text === 'string' ? node.review.text.trim() : '';
  if (reviewText) return truncate(reviewText, 300);
  const issue = node.issues?.[0]?.message;
  if (typeof issue === 'string' && issue.trim()) return truncate(issue.trim(), 300);
  return `状态为 ${node.status}，未填写原因`;
}

function briefingNode(node: NodeSummary) {
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
    owner_session: node.owner_session ?? null,
    owner_role: node.owner_role ?? null,
    group_id: node.group_id ?? null,
    source: node.source,
    blocker_reason: node.blocker_reason ?? null,
    next_action: node.next_action ?? null,
    ...(node.summary ? { summary: truncate(node.summary, 240) } : {}),
    ...(node.gate_mode ? { gate_mode: node.gate_mode } : {}),
    ...(node.tags && node.tags.length > 0 ? { tags: node.tags } : {}),
  };
}

function briefingProblemNode(node: NodeSummary) {
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
    owner_session: node.owner_session ?? null,
    source: node.source,
    reason: briefingReason(node),
    blocker_reason: node.blocker_reason ?? null,
    next_action: node.next_action ?? null,
  };
}

// ---------------------------------------------------------------------------
// Context + board resolution
// ---------------------------------------------------------------------------

interface ToolContext {
  runtime: WorkspaceRuntime;
  actor: PatchActor;
  sessionId: string;
}

async function resolveToolContext(registry: WorkspaceRegistry, exec: any): Promise<ToolContext> {
  if (exec?.signal?.aborted) throw new ToolIssue('CANCELLED', '工具调用已取消');
  const agent = exec?.agent;
  const cwdRaw = agent?.session?.header?.cwd;
  if (typeof cwdRaw !== 'string' || !cwdRaw.trim()) {
    throw new ToolIssue('NO_WORKSPACE', '无法确定当前会话工作区（缺少 exec.agent.session.header.cwd）');
  }
  const sessionId =
    typeof agent?.id === 'string' && agent.id
      ? agent.id
      : typeof agent?.session?.id === 'string' && agent.session.id
        ? agent.session.id
        : typeof agent?.session?.header?.id === 'string'
          ? agent.session.header.id
          : '';
  if (!sessionId) throw new ToolIssue('NO_SESSION', '无法确定当前会话 ID（缺少 exec.agent.id）');
  const root = await canonicalizePath(cwdRaw);
  const runtime = await registry.ensure(root);
  const actor: PatchActor = { kind: 'session', session_id: sessionId };
  return { runtime, actor, sessionId };
}

async function resolveBoard(runtime: WorkspaceRuntime, boardId: unknown): Promise<string> {
  const raw = typeof boardId === 'string' && boardId.trim() ? boardId.trim() : undefined;
  let resolved: string | null = null;
  try {
    resolved = await runtime.store.resolveBoardId(raw);
  } catch (error) {
    throw new ToolIssue('BOARD_NOT_FOUND', errorMessage(error));
  }
  if (!resolved) {
    throw new ToolIssue(
      'BOARD_NOT_FOUND',
      raw ? `画板不存在：${raw}` : '工作区还没有画板，请先在画布中创建画板',
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Compact projections (never include image binaries)
// ---------------------------------------------------------------------------

function compactIssue(issue: { code?: unknown; message?: unknown; line?: unknown }) {
  return {
    code: typeof issue.code === 'string' ? issue.code : 'ISSUE',
    message: truncate(issue.message, 200),
    ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
  };
}

function compactNode(node: NodeSummary) {
  const out: Record<string, unknown> = {
    id: node.id,
    title: node.title,
    kind: node.kind,
    status: node.status,
  };
  if (node.summary) out.summary = truncate(node.summary, 240);
  if (node.tags && node.tags.length > 0) out.tags = node.tags;
  if (node.owner_session) out.owner_session = node.owner_session;
  if (node.owner_role) out.owner_role = node.owner_role;
  if (node.gate_mode) out.gate_mode = node.gate_mode;
  if (node.source) out.source = node.source;
  if (node.source_exists === false) out.source_exists = false;
  if (node.group_id) out.group_id = node.group_id;
  if (node.frozen) {
    out.frozen = true;
    if (node.frozen_by) out.frozen_by = node.frozen_by;
  }
  if (node.notes_count) out.notes_count = node.notes_count;
  if (node.pending_proposals) out.pending_proposals = node.pending_proposals;
  if (node.has_directives) out.has_directives = true;
  if (node.degraded) out.degraded = true;
  if (node.issues && node.issues.length > 0) out.issues = node.issues.slice(0, 5).map(compactIssue);
  if (node.outputs && node.outputs.length > 0) {
    out.outputs = node.outputs.map((output) => ({
      id: output.id,
      path: output.path,
      ...(output.caption ? { caption: truncate(output.caption, 160) } : {}),
      ...(output.pinned === true ? { pinned: true } : {}),
      ...(output.exists === false ? { exists: false } : {}),
      ...(typeof output.mtime === 'number' ? { mtime: output.mtime } : {}),
    }));
  }
  if (node.review) {
    out.review = {
      id: node.review.id,
      kind: node.review.kind,
      ...(node.review.verdict ? { verdict: node.review.verdict } : {}),
      text: truncate(node.review.text, 240),
      ts: node.review.ts,
    };
  }
  if (node.target_board) out.target_board = node.target_board;
  if (node.board_link) out.board_link = node.board_link;
  return out;
}

function compactEdges(edges: { id: string; from: string; to: string; label?: string; condition?: string; edge_type?: string }[]) {
  return edges.map((edge) => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    ...(edge.label ? { label: edge.label } : {}),
    ...(edge.condition ? { condition: edge.condition } : {}),
    ...(edge.edge_type && edge.edge_type !== 'normal' ? { edge_type: edge.edge_type } : {}),
  }));
}

function compactBoardListing(board: {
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
  error?: unknown;
}) {
  return {
    id: board.id,
    title: board.title,
    path: board.path,
    pinned: board.pinned,
    archived: board.archived,
    node_count: board.node_count,
    done_count: board.done_count,
    paused: board.paused,
    ...(board.default ? { default: true } : {}),
    ...(typeof board.updated_at === 'number' ? { updated_at: board.updated_at } : {}),
    ...(board.error ? { error: board.error } : {}),
  };
}

function compactDetail(detail: NodeDetail) {
  const maxBody = 64 * 1024;
  const rawBody = typeof detail.body === 'string' ? detail.body : '';
  const truncated = rawBody.length > maxBody;
  const body = truncated ? rawBody.slice(0, maxBody) : rawBody;
  const notes = detail.notes ?? [];
  const directives = detail.directives ?? [];
  const data = detail.frontmatter ?? null;
  return {
    board_id: detail.board_id,
    node: compactNode(detail.node),
    file_path: detail.file_path,
    frontmatter: data,
    body,
    body_start_line: detail.body_start_line,
    total_lines: detail.total_lines,
    ...(truncated ? { body_truncated: true, body_length: rawBody.length } : {}),
    ...(detail.raw === null ? { raw_missing: true } : {}),
    notes: notes.slice(-50).map((note) => {
      const summarized = summarizeNoteData(note.data);
      return {
        id: note.id,
        ts: note.ts,
        author: note.author,
        kind: note.kind,
        ...(note.verdict ? { verdict: note.verdict } : {}),
        text: truncate(note.text, 4000),
        ...(summarized !== undefined ? { data: summarized } : {}),
      };
    }),
    notes_total: notes.length,
    directives: directives.slice(-50).map((directive) => ({
      ...(directive.time ? { time: directive.time } : {}),
      ...(directive.author ? { author: directive.author } : {}),
      text: truncate(directive.text, 2000),
      line: directive.line,
    })),
    outputs: detail.node.outputs ?? [],
    issues: detail.node.issues ?? [],
  };
}


// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function listBoardsTool(registry: WorkspaceRegistry, exec: any): Promise<string> {
  const { runtime, sessionId } = await resolveToolContext(registry, exec);
  const listing = await runtime.store.listBoards();
  const boards = [];
  for (const board of listing.boards) {
    let myRoles: string[] = [];
    let myCapabilities: Capability[] = [];
    try {
      const permissions = await runtime.store.getPermissions(board.id, sessionId);
      myRoles = permissions.roles ?? [];
      myCapabilities = permissions.capabilities ?? [];
    } catch {
      // Permissions are informational; a broken ACL must not hide the listing.
    }
    boards.push({
      ...compactBoardListing(board),
      ...(board.default ? { default: true } : {}),
      my_roles: myRoles,
      my_capabilities: myCapabilities,
    });
  }
  return safeStringify({
    ok: true,
    workspace: runtime.root,
    default_board: listing.default_board,
    boards,
    ...(listing.issues && listing.issues.length > 0 ? { issues: listing.issues } : {}),
  });
}

async function readTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const viewRaw = typeof args.view === 'string' ? args.view.trim() : '';
  const view = viewRaw || 'summary';
  if (!['summary', 'subgraph', 'node_detail', 'layout', 'proposals', 'briefing'].includes(view)) {
    throw new ToolIssue('INVALID_ARGS', 'view 必须是 briefing / summary / subgraph / node_detail / layout / proposals');
  }
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);

  if (view === 'briefing') {
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    const counts: Record<string, number> = {};
    for (const status of NODE_STATUSES) counts[status] = 0;
    for (const node of snapshot.nodes ?? []) counts[node.status] = (counts[node.status] ?? 0) + 1;
    const titleById = new Map((snapshot.nodes ?? []).map((node) => [node.id, node.title]));
    const activity = await runtime.store.getBoardActivity(boardId, { limit: 10, include_notes: false });
    const recentActivity = (activity?.entries ?? []).map((entry) => ({
      ts: entry.ts,
      actor: {
        kind: entry.actor.kind,
        ...(entry.actor.session_id ? { session_id: entry.actor.session_id } : {}),
        ...(entry.actor.name ? { name: entry.actor.name } : {}),
      },
      source: entry.source,
      summary: truncate(entry.summary, 300),
      node_ids: entry.node_ids,
      node_titles: entry.node_ids.map((id) => titleById.get(id) ?? id),
    }));
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      workspace: snapshot.workspaceKey || runtime.root,
      board: {
        id: snapshot.board.id,
        title: snapshot.board.title,
        path: snapshot.board.path,
        paused: snapshot.paused,
      },
      paused: snapshot.paused,
      acl_mode: snapshot.acl_mode,
      my_roles: snapshot.my_roles ?? [],
      my_capabilities: snapshot.my_capabilities ?? [],
      progress: {
        total: (snapshot.nodes ?? []).length,
        done: counts.done ?? 0,
        counts,
      },
      groups: briefingGroups(snapshot),
      ready: (snapshot.nodes ?? []).filter((node) => node.status === 'ready').map(briefingNode),
      running: (snapshot.nodes ?? []).filter((node) => node.status === 'running').map(briefingNode),
      blocked: (snapshot.nodes ?? []).filter((node) => node.status === 'blocked').map(briefingProblemNode),
      failed: (snapshot.nodes ?? []).filter((node) => node.status === 'failed').map(briefingProblemNode),
      waiting_review: (snapshot.nodes ?? []).filter((node) => node.status === 'waiting_review').map(briefingNode),
      pending_proposals: (snapshot.proposals ?? []).filter((proposal) => proposal.status === 'pending').length,
      pending_previews: (snapshot.previews ?? []).filter((preview) => preview.status === 'pending').length,
      alerts: (snapshot.alerts ?? []).length,
      ...(snapshot.graph_error ? { graph_error: snapshot.graph_error } : {}),
      recent_activity: recentActivity,
    });
  }

  if (view === 'summary') {
    const listing = await runtime.store.listBoards();
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    return safeStringify({
      ok: true,
      workspace: runtime.root,
      board_id: snapshot.board.id,
      board: {
        id: snapshot.board.id,
        title: snapshot.board.title,
        path: snapshot.board.path,
        paused: snapshot.paused,
        pinned: snapshot.board.pinned,
        archived: snapshot.board.archived,
      },
      rev: snapshot.rev,
      acl_mode: snapshot.acl_mode,
      my_roles: snapshot.my_roles,
      my_capabilities: snapshot.my_capabilities,
      ...(snapshot.graph_error ? { graph_error: snapshot.graph_error } : {}),
      default_board: listing.default_board,
      boards: listing.boards.map((board) => ({
        ...compactBoardListing(board),
        ...(board.default ? { default: true } : {}),
      })),
      counts: {
        nodes: snapshot.nodes.length,
        edges: snapshot.edges.length,
        pending_proposals: (snapshot.proposals ?? []).filter((p) => p.status === 'pending').length,
        pending_previews: (snapshot.previews ?? []).filter((p) => p.status === 'pending').length,
        alerts: (snapshot.alerts ?? []).length,
      },
      nodes: snapshot.nodes.map(compactNode),
      edges: compactEdges(snapshot.edges),
      groups: compactGroups(snapshot),
      notes: compactStickyNotes(snapshot),
    });
  }

  if (view === 'subgraph') {
    const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
    if (!nodeId) throw new ToolIssue('INVALID_ARGS', 'subgraph 视图需要 node_id');
    const depthRaw = Number(args.depth ?? 1);
    const depth = Number.isFinite(depthRaw) ? Math.min(3, Math.max(1, Math.floor(depthRaw))) : 1;
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    if (!snapshot.nodes.some((node) => node.id === nodeId)) {
      throw new ToolIssue('NODE_NOT_FOUND', `节点不存在：${nodeId}`);
    }
    const adjacency = new Map<string, Set<string>>();
    for (const edge of snapshot.edges) {
      if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
      if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
      adjacency.get(edge.from)!.add(edge.to);
      adjacency.get(edge.to)!.add(edge.from);
    }
    const selected = new Set<string>([nodeId]);
    let frontier: string[] = [nodeId];
    for (let step = 0; step < depth; step += 1) {
      const next: string[] = [];
      for (const current of frontier) {
        for (const neighbor of adjacency.get(current) ?? []) {
          if (!selected.has(neighbor)) {
            selected.add(neighbor);
            next.push(neighbor);
          }
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    const nodes = snapshot.nodes.filter((node) => selected.has(node.id)).map(compactNode);
    const edges = compactEdges(
      snapshot.edges.filter((edge) => selected.has(edge.from) && selected.has(edge.to)),
    );
    const layout: Record<string, unknown> = {};
    for (const id of selected) layout[id] = snapshot.layout.nodes[id] ?? null;
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      node_id: nodeId,
      depth,
      nodes,
      edges,
      layout,
    });
  }

  if (view === 'node_detail') {
    const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
    if (!nodeId) throw new ToolIssue('INVALID_ARGS', 'node_detail 视图需要 node_id');
    const detail = await runtime.store.getNodeDetail(boardId, nodeId);
    // Direct upstream/downstream context is on by default; only an explicit
    // `include_neighbors: false` opts out (any other non-boolean value keeps it).
    const includeNeighbors = args.include_neighbors !== false;
    let neighbors: { upstream: unknown[]; downstream: unknown[] } | undefined;
    if (includeNeighbors) {
      const snapshot = await runtime.store.getSnapshot(boardId, actor);
      neighbors = buildNodeNeighbors(snapshot, nodeId);
    }
    return safeStringify({
      ok: true,
      ...compactDetail(detail),
      ...(neighbors ? { upstream: neighbors.upstream, downstream: neighbors.downstream } : {}),
    });
  }

  if (view === 'layout') {
    const snapshot = await runtime.store.getSnapshot(boardId, actor);
    return safeStringify({
      ok: true,
      board_id: snapshot.board.id,
      rev: snapshot.rev,
      layout: snapshot.layout,
    });
  }

  // proposals
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  return safeStringify({
    ok: true,
    board_id: snapshot.board.id,
    rev: snapshot.rev,
    pending_proposals: (snapshot.proposals ?? [])
      .filter((proposal) => proposal.status === 'pending')
      .map((proposal) => ({
        id: proposal.id,
        status: proposal.status,
        session_id: proposal.session_id,
        ...(proposal.session_title ? { session_title: proposal.session_title } : {}),
        created_at: proposal.created_at,
        reason: truncate(proposal.reason, 1000),
        ...(proposal.requested_scope ? { requested_scope: proposal.requested_scope } : {}),
        op_count: proposal.op_count,
        summary: truncate(proposal.summary, 1000),
      })),
    pending_previews: (snapshot.previews ?? [])
      .filter((preview) => preview.status === 'pending')
      .map((preview) => ({
        id: preview.id,
        ticket_id: preview.ticket_id,
        board_id: preview.board_id,
        session_id: preview.session_id,
        created_at: preview.created_at,
        ...(preview.description ? { description: truncate(preview.description, 600) } : {}),
        before_rev: preview.before_rev,
        files: (preview.files ?? []).map((file) => ({
          path: file.path,
          before_lines: countLines(file.before),
          after_lines: countLines(file.after),
        })),
      })),
    alerts: snapshot.alerts ?? [],
  });
}

async function patchTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  const opIssue = validateAgentOps(args.ops);
  if (opIssue) {
    if (opIssue.kind === 'INVALID_OPS') throw new ToolIssue('INVALID_OPS', opIssue.message);
    return safeStringify({ ok: false, applied: false, board_id: boardId, error: opIssue.error });
  }
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  let autoLayout = false;
  if (args.auto_layout !== undefined && args.auto_layout !== null) {
    if (typeof args.auto_layout !== 'boolean') throw new ToolIssue('INVALID_ARGS', 'auto_layout 必须是布尔值');
    autoLayout = args.auto_layout;
  }
  const ticketId = typeof args.ticket_id === 'string' && args.ticket_id.trim() ? args.ticket_id.trim() : undefined;
  if (ticketId) await runtime.forceRefresh();
  let result: PatchResult = await runtime.store.patch(boardId, args.ops as CanvasOp[], {
    actor,
    ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    ...(ticketId ? { ticket_id: ticketId } : {}),
    ...(autoLayout ? { auto_layout: true } : {}),
  });
  if (!result.ok && result.error) {
    const enriched = enrichInvalidOpError(result.error, args.ops);
    if (enriched !== result.error) result = { ...result, error: enriched };
    // Permission denials get a ready-to-replay `canvas_propose` fallback while
    // keeping the original error object intact.
    result = decorateToolError(result, {
      tool: 'canvas_patch',
      boardId,
      ops: args.ops,
      ...(baseRev !== undefined ? { baseRev } : {}),
    });
  }
  runtime.syncWatchers();
  return safeStringify(result);
}

async function proposeTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  if (!Array.isArray(args.ops)) throw new ToolIssue('INVALID_OPS', 'ops 必须是数组');
  const opIssue = validateAgentOps(args.ops);
  if (opIssue) {
    if (opIssue.kind === 'INVALID_OPS') throw new ToolIssue('INVALID_OPS', opIssue.message);
    throw new ToolIssue('INVALID_OP', opIssue.error.message, opIssue.error.details);
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!reason) throw new ToolIssue('MISSING_REASON', '请填写提议理由 reason');
  const requestedScope =
    typeof args.requested_scope === 'string' && args.requested_scope.trim()
      ? args.requested_scope.trim()
      : undefined;
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  const result: ProposeResult = await runtime.store.propose(
    boardId,
    {
      board_id: boardId,
      reason,
      ops: args.ops as CanvasOp[],
      ...(requestedScope ? { requested_scope: requestedScope } : {}),
      ...(baseRev !== undefined ? { base_rev: baseRev } : {}),
    },
    actor,
  );
  runtime.syncWatchers();
  if (!result.ok && result.error) {
    const enriched = enrichInvalidOpError(result.error, args.ops);
    return safeStringify({ ...result, error: enriched });
  }
  return safeStringify(result);
}

async function noteAppendTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
  if (!nodeId) throw new ToolIssue('MISSING_NODE_ID', '缺少 node_id');
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim()) throw new ToolIssue('MISSING_TEXT', '批注内容不能为空');
  let kind: 'comment' | 'qc' | 'instruction' | 'review' = 'review';
  if (args.kind !== undefined && args.kind !== null && args.kind !== '') {
    if (typeof args.kind !== 'string' || !['comment', 'qc', 'instruction', 'review'].includes(args.kind)) {
      throw new ToolIssue('INVALID_KIND', 'kind 必须是 comment / qc / instruction / review');
    }
    kind = args.kind as 'comment' | 'qc' | 'instruction' | 'review';
  }
  let verdict: 'pass' | 'fail' | 'info' | undefined;
  if (args.verdict !== undefined && args.verdict !== null && args.verdict !== '') {
    if (typeof args.verdict !== 'string' || !['pass', 'fail', 'info'].includes(args.verdict)) {
      throw new ToolIssue('INVALID_VERDICT', 'verdict 必须是 pass / fail / info');
    }
    verdict = args.verdict as 'pass' | 'fail' | 'info';
  }
  const result = await runtime.store.appendNote(
    boardId,
    {
      board_id: boardId,
      node_id: nodeId,
      kind,
      text,
      ...(verdict ? { verdict } : {}),
      ...(args.data !== undefined ? { data: args.data } : {}),
    },
    actor,
  );
  runtime.syncWatchers();
  return safeStringify(result);
}

async function layoutCheckTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  const check: LayoutCheckResult = checkLayout(snapshot.graph, snapshot.layout);
  let suggestions: Record<string, { x: number; y: number }> = check.suggestions ?? {};
  const overlapCount = check.overlaps?.length ?? 0;
  const outOfBoundsCount = check.out_of_bounds?.length ?? 0;
  if (
    Object.keys(suggestions).length === 0 &&
    (overlapCount > 0 || outOfBoundsCount > 0) &&
    args.include_suggestions !== false
  ) {
    try {
      suggestions = await suggestLayout(snapshot.graph, snapshot.layout);
    } catch {
      suggestions = {};
    }
  }
  const limit = <T,>(items: T[] | undefined, max = 100): T[] => (items ?? []).slice(0, max);
  return safeStringify({
    ok: true,
    board_id: snapshot.board.id,
    rev: snapshot.rev,
    counts: {
      overlaps: overlapCount,
      out_of_bounds: outOfBoundsCount,
      crossings: check.crossings?.length ?? 0,
      dangling_edges: check.dangling_edges?.length ?? 0,
    },
    overlaps: limit(check.overlaps),
    out_of_bounds: limit(check.out_of_bounds),
    crossings: limit(check.crossings),
    dangling_edges: limit(check.dangling_edges),
    suggestions,
  });
}

async function createBoardTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  if (args.title !== undefined && args.title !== null && typeof args.title !== 'string') {
    throw new ToolIssue('INVALID_ARGS', 'title 必须是字符串');
  }
  if (args.id !== undefined && args.id !== null && typeof args.id !== 'string') {
    throw new ToolIssue('INVALID_ARGS', 'id 必须是字符串');
  }
  if (args.template !== undefined && args.template !== null && args.template !== 'blank' && args.template !== 'pipeline') {
    throw new ToolIssue('INVALID_ARGS', 'template 必须是 blank 或 pipeline');
  }
  for (const key of ['groups', 'nodes', 'edges'] as const) {
    if (args[key] !== undefined && args[key] !== null && !Array.isArray(args[key])) {
      throw new ToolIssue('INVALID_ARGS', `${key} 必须是数组`);
    }
  }
  if (args.auto_layout !== undefined && args.auto_layout !== null && typeof args.auto_layout !== 'boolean') {
    throw new ToolIssue('INVALID_ARGS', 'auto_layout 必须是布尔值');
  }
  const input: BoardCreateRequest = {
    ...(typeof args.title === 'string' ? { title: args.title } : {}),
    ...(typeof args.id === 'string' ? { id: args.id } : {}),
    ...(args.template === 'blank' || args.template === 'pipeline' ? { template: args.template } : {}),
    ...(Array.isArray(args.groups) ? { groups: args.groups } : {}),
    ...(Array.isArray(args.nodes) ? { nodes: args.nodes } : {}),
    ...(Array.isArray(args.edges) ? { edges: args.edges } : {}),
    ...(typeof args.auto_layout === 'boolean' ? { auto_layout: args.auto_layout } : {}),
  };
  const result = await runtime.store.createBoardForAgent(input, actor);
  runtime.syncWatchers();
  if (!result.ok || !result.board) {
    return safeStringify({ ok: false, error: result.error ?? { code: 'INTERNAL_ERROR', message: '创建画板失败' } });
  }
  const snapshot = await runtime.store.getSnapshot(result.board.id, actor);
  return safeStringify({
    ok: true,
    board: result.board,
    rev: snapshot.rev,
    auto_layout: result.auto_layout === true,
    counts: {
      nodes: snapshot.nodes.length,
      edges: snapshot.edges.length,
      groups: (snapshot.layout.groups ?? []).length,
    },
    groups: compactGroups(snapshot),
    nodes: snapshot.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      kind: node.kind,
      status: node.status,
      owner_session: node.owner_session ?? null,
      group_id: node.group_id ?? null,
    })),
    edges: compactEdges(snapshot.edges),
  });
}

async function autoLayoutTool(registry: WorkspaceRegistry, args: Record<string, any>, exec: any): Promise<string> {
  const { runtime, actor } = await resolveToolContext(registry, exec);
  const boardId = await resolveBoard(runtime, args.board_id);
  let direction: 'RIGHT' | 'DOWN' = 'RIGHT';
  if (args.direction !== undefined && args.direction !== null) {
    if (args.direction !== 'RIGHT' && args.direction !== 'DOWN') {
      throw new ToolIssue('INVALID_ARGS', 'direction 必须是 RIGHT 或 DOWN');
    }
    direction = args.direction;
  }
  let baseRev: number | undefined;
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev)) {
      throw new ToolIssue('INVALID_BASE_REV', 'base_rev 必须是数字');
    }
    baseRev = args.base_rev;
  }
  const result = await runtime.store.autoLayout(
    boardId,
    { direction, ...(baseRev !== undefined ? { base_rev: baseRev } : {}) },
    actor,
  );
  runtime.syncWatchers();
  if (!result.ok) return safeStringify(result);
  const snapshot = await runtime.store.getSnapshot(boardId, actor);
  const check = checkLayout(snapshot.graph, snapshot.layout);
  return safeStringify({
    ...result,
    board_id: boardId,
    layout_check: {
      overlaps: check.overlaps?.length ?? 0,
      out_of_bounds: check.out_of_bounds?.length ?? 0,
      crossings: check.crossings?.length ?? 0,
      dangling_edges: check.dangling_edges?.length ?? 0,
    },
    counts: {
      nodes: snapshot.nodes.length,
      edges: snapshot.edges.length,
      groups: (snapshot.layout.groups ?? []).length,
    },
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const EMPTY_OBJECT = { type: 'object', properties: {}, additionalProperties: false };

const READ_PARAMS = {
  type: 'object',
  properties: {
    view: {
      type: 'string',
      enum: ['briefing', 'summary', 'subgraph', 'node_detail', 'layout', 'proposals'],
      description:
        '视图：briefing=态势简报（进度、groups 阶段进度 id/label/done/total、可执行 ready、running 进行中节点（含 owner_session/summary/next_action）、阻塞/失败原因+交接字段 blocker_reason/next_action、待审批门、待审提议/预览数、最近 10 条变更）；summary=紧凑拓扑（节点/边/分组进度/便签，无坐标）；subgraph=某节点邻域（需 node_id/depth）；node_detail=节点正文+批注+产出清单（需 node_id）；layout=坐标与分组；proposals=待审提议与预览',
    },
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    node_id: { type: 'string', description: 'subgraph / node_detail 视图必填' },
    depth: { type: 'number', description: 'subgraph 视图的邻居层数（1-3，默认 1）' },
    include_neighbors: {
      type: 'boolean',
      description: 'node_detail 是否附带直接上下游上下文，默认 true；设为 false 可精简输出',
    },
  },
  required: ['view'],
  additionalProperties: false,
};

const PATCH_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    base_rev: { type: 'number', description: '读取时的画板 rev；不一致会返回 CONFLICT 错误' },
    ops: {
      type: 'array',
      items: OP_ITEMS_SCHEMA,
      description:
        '声明式操作数组（CanvasOp）。oneOf 精确列出 22 种高频操作：add_node / update_node / remove_node / update_node_body / replace_node_lines / add_edge / update_edge / remove_edge / set_board_title / set_paused / add_group / update_group / remove_group / set_node_layout / add_sticky / update_sticky / remove_sticky / attach_artifact / detach_artifact / pin_artifact / append_directive / gate_decision；冻结/解冻仅人类可在画布上操作，不提供给 Agent 工具。',
    },
    ticket_id: { type: 'string', description: '人类指派签发的一次性票据 id；修改必须落在票据范围内' },
    auto_layout: {
      type: 'boolean',
      description: '为 true 时在本次 patch 提交内按分组复合 ELK 自动排版整板（需要 layout.write；批量增删节点/连线后推荐；带 ticket_id 时不可用，请改用 canvas_auto_layout）',
    },
  },
  required: ['ops'],
  additionalProperties: false,
};

const PROPOSE_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    reason: { type: 'string', description: '为什么提议这些修改（给人类审批时阅读）' },
    requested_scope: { type: 'string', description: '期望的授权范围（可选，如 group:grp_stage1 / node:x）' },
    ops: {
      type: 'array',
      items: OP_ITEMS_SCHEMA,
      description: '同 canvas_patch 的 ops 数组（oneOf 列出 22 种高频操作结构）',
    },
    base_rev: { type: 'number', description: '读取时的画板 rev（可选）' },
  },
  required: ['reason', 'ops'],
  additionalProperties: false,
};

const NOTE_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    node_id: { type: 'string', description: '节点 id' },
    text: { type: 'string', description: '批注 / 评审结论正文' },
    kind: {
      type: 'string',
      enum: ['comment', 'review', 'qc', 'instruction'],
      description: '批注类型，默认 review',
    },
    verdict: { type: 'string', enum: ['pass', 'fail', 'info'], description: '评审结论（可选）' },
    data: { type: 'object', additionalProperties: true, description: '附加结构化数据（可选，避免大对象/图片 base64）' },
  },
  required: ['node_id', 'text'],
  additionalProperties: false,
};

const LAYOUT_PARAMS = {
  type: 'object',
  properties: {
    board_id: { type: 'string', description: '画板 id；省略则使用默认画板' },
    include_suggestions: {
      type: 'boolean',
      description: '是否在存在重叠/越界时计算建议坐标（默认 true）',
    },
  },
  additionalProperties: false,
};

function makeTool(
  name: string,
  description: string,
  parameters: unknown,
  run: (args: Record<string, any>, exec: any) => Promise<string>,
): unknown {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [
        { type: 'text', text: typeof value === 'string' ? value : safeStringify(value) },
      ],
    },
    async execute(args: unknown, exec: any): Promise<string> {
      try {
        const normalized: Record<string, any> = isRecord(args) ? args : {};
        const value = await run(normalized, exec);
        return typeof value === 'string' ? value : safeStringify(value);
      } catch (error) {
        return errorText(error);
      }
    },
  };
}

/**
 * Register the canvas agent tools on the adapter's `tools` service.
 * Returns a combined disposer; individual registration failures are logged and
 * skipped so a partially available host still gets the remaining tools.
 */
export function registerAgentTools(deps: {
  adapter: HostAdapter;
  registry: WorkspaceRegistry;
  logger: HostLoggerLike;
}): () => void {
  const { adapter, registry, logger } = deps;
  const definitions: { name: string; definition: unknown }[] = [
    {
      name: 'canvas_list_boards',
      definition: makeTool(
        'canvas_list_boards',
        '列出当前工作区的协作画布（id、标题、进度、暂停、默认画板）及当前会话在每个画板的角色/能力。协作闭环：canvas_list_boards → canvas_read(view="briefing") 看态势或 view="summary" 看拓扑 → 改动前用 node_detail 读目标节点 → canvas_patch 更新状态/摘要/产出（或 canvas_note_append 追加评审结论）→ 结构修改无权限时用 canvas_propose；工作区还没有画板时可用 canvas_create_board 建板。',
        EMPTY_OBJECT,
        (_args, exec) => listBoardsTool(registry, exec),
      ),
    },
    {
      name: 'canvas_read',
      definition: makeTool(
        'canvas_read',
        '分层读取协作画布（避免上下文爆炸）；先用 canvas_list_boards 确认画板，读取后按需用 canvas_patch / canvas_note_append / canvas_propose：view=briefing 返回行动导向态势简报（进度、groups 阶段进度摘要 id/label/done/total（与 BRIEFING.md 一致）、ready 可执行节点含 owner_session、running 进行中节点含 owner_session/summary/next_action、阻塞/失败原因与交接字段 blocker_reason/next_action、waiting_review 待审批门、待审提议/预览数、最近 10 条 ops.jsonl 变更摘要；blocker_reason/next_action 可通过 canvas_patch 的 add_node/update_node 写入）；view=summary 返回紧凑拓扑、分组进度（id/label/collapsed/frozen/member_count/done_count）与便签（id/text），不含坐标与正文；subgraph 节点邻域；node_detail 读取节点正文/front matter/批注/指令/产出（修改前先读它），默认附带直接上下游上下文 upstream/downstream（include_neighbors=false 可精简）；layout 返回坐标/分组；proposals 返回待审提议与预览。先 briefing/summary 定位，再按需 node_detail。',
        READ_PARAMS,
        (args, exec) => readTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_create_board',
      definition: makeTool(
        'canvas_create_board',
        '用 canvas_create_board 创建项目工作流画板（新建前可先 canvas_list_boards 查看）：可用 template=pipeline（规划→执行→验收 3 节点起步）或直接传入 groups / nodes / edges 一次创建初始工作流，默认自动分组复合排版（auto_layout=true）。工作区尚无画板时任何会话可直接创建；已有画板时当前会话需具备 topology.write（open 模式自动具备，或由人类角色/授权），否则会被拒绝并提示改用 canvas_propose 或请人类创建/授权。',
        CREATE_PARAMS,
        (args, exec) => createBoardTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_patch',
      definition: makeTool(
        'canvas_patch',
        '用声明式操作修改协作画布（节点属性/正文/交接字段 blocker_reason/next_action、连线、分组、布局、便签、产出物、指令、审批门、画板标题/暂停）。ops 的 oneOf 列出 22 种高频操作的精确字段：add_node / update_node / remove_node / update_node_body / replace_node_lines / add_edge / update_edge / remove_edge / set_board_title / set_paused / add_group / update_group / remove_group / set_node_layout / add_sticky / update_sticky / remove_sticky / attach_artifact / detach_artifact / pin_artifact / append_directive / gate_decision；结构不合法会返回 INVALID_OP 并在 error.details 给出 op_index / expected_fields / field_hints。缺少直接写入权限时返回 FORBIDDEN，并附带 hint 与 fallback（可直接复用为 canvas_propose 的参数）。必须带 base_rev 做并发校验；批量增删节点/连线后建议传 auto_layout=true（或随后调用 canvas_auto_layout）自动整理整板；带 ticket_id 时修改必须严格落在票据范围且不能同时自动排版。不要直接编辑节点的 .md 文件；冻结/解冻仅由人类在画布上操作。',
        PATCH_PARAMS,
        (args, exec) => patchTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_auto_layout',
      definition: makeTool(
        'canvas_auto_layout',
        '对整张画板执行确定性的分组复合 ELK 自动排版：组内排布 → 计算分组包围盒 → 组间排列，保证节点位于所属分组内且不重叠；返回 PatchResult 与 layout_check（overlaps/out_of_bounds/crossings/dangling_edges）。需要 layout.write 权限，遵守冻结与并发 base_rev（冲突返回 CONFLICT）；适合在 canvas_patch 批量增删节点/连线之后一步整理（也可直接在 canvas_patch 传 auto_layout=true），整理后用 canvas_layout_check 复核。',
        AUTO_LAYOUT_PARAMS,
        (args, exec) => autoLayoutTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_propose',
      definition: makeTool(
        'canvas_propose',
        '提交一组带理由的变更提议，等待人类在画布上审批（once / grant / reject）。只读会话也可使用；当缺少 topology.write 或希望人类先确认较大结构改动时，用它代替 canvas_patch。ops 使用与 canvas_patch 相同的 oneOf 结构（22 种高频操作：add_node / update_node / remove_node / update_node_body / replace_node_lines / add_edge / update_edge / remove_edge / set_board_title / set_paused / add_group / update_group / remove_group / set_node_layout / add_sticky / update_sticky / remove_sticky / attach_artifact / detach_artifact / pin_artifact / append_directive / gate_decision），结构不合法同样返回 INVALID_OP 与字段提示。',
        PROPOSE_PARAMS,
        (args, exec) => proposeTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_note_append',
      definition: makeTool(
        'canvas_note_append',
        '向节点追加侧车批注 / 评审结论（nodes/<id>.notes.jsonl）。kind=comment/qc/instruction/review，verdict=pass/fail/info（review/qc 或带 verdict 需要 review.write）。标准闭环：读取节点并检查后，用本工具写评审结论，再用 canvas_patch 更新节点状态/摘要或让自动流转接手。',
        NOTE_PARAMS,
        (args, exec) => noteAppendTool(registry, args, exec),
      ),
    },
    {
      name: 'canvas_layout_check',
      definition: makeTool(
        'canvas_layout_check',
        '纯计算几何体检：返回重叠节点对、越出分组的节点、交叉边、悬空边及建议坐标（suggestions），供排版前后校验，无需无头浏览器；发现重叠/越界并需要自动整理时调用 canvas_auto_layout。',
        LAYOUT_PARAMS,
        (args, exec) => layoutCheckTool(registry, args, exec),
      ),
    },
  ];

  const disposers: (() => void)[] = [];
  const registered: string[] = [];
  for (const entry of definitions) {
    const result = adapter.registerTool(entry.definition);
    if (result.ok) {
      disposers.push(result.dispose);
      registered.push(entry.name);
    } else {
      logger.warn(`Agent 工具 ${entry.name} 注册失败：${result.error ?? '未知错误'}`);
    }
  }
  if (registered.length > 0) logger.info(`已注册 Agent 工具：${registered.join(', ')}`);
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch (error) {
        logger.warn(`释放 Agent 工具失败：${errorMessage(error)}`);
      }
    }
  };
}

export { TOOL_NAMES };
