/**
 * op-specs.ts — the 22 agent-facing `CanvasOp` specs: structural validation
 * (INVALID_OP details / expected fields / field hints) plus the COMPACT
 * `ops.items` schema exposed to the model.
 *
 * Stage 2.1/4 slimming: the old model-facing schema was a `oneOf` of all 22
 * rich branches (~10.7 KB per tool). `AGENT_OPS_ITEMS_SCHEMA` below replaces it
 * with one short object whose `op.enum` lists every op and whose description
 * lists each op's required/optional fields in compact notation. The rich branch
 * schemas are retained here (`AgentOpSpec.schema`) but are no longer exported to
 * the model. Validators, `expectedFields`, `fieldHints` and `hint` strings are
 * unchanged, so INVALID_OP behavior is identical to before the move.
 */

import {
  EDGE_TYPES,
  NODE_KINDS,
  NODE_STATUSES,
  type CanvasError,
} from '@dsh-weaveflow/core';

import { isRecord } from './host-adapter.js';

// ---------------------------------------------------------------------------
// Stage A: agent-facing CanvasOp schema + structural validation
// ---------------------------------------------------------------------------

export interface AgentOpSpec {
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

/** Ordered op names exposed to the model (22 high-frequency CanvasOps). */
export const AGENT_OP_NAMES: string[] = AGENT_OPS.map((spec) => spec.name);

/** Spec lookup used by INVALID_OP enrichment (and diagnostics/tests). */
export const AGENT_OP_BY_NAME = new Map<string, AgentOpSpec>(AGENT_OPS.map((spec) => [spec.name, spec]));

/** Convenience accessor for one op spec. */
export function agentOpSpec(name: string): AgentOpSpec | undefined {
  return AGENT_OP_BY_NAME.get(name);
}

/**
 * Compact per-op field notes shown to the model (`?` = optional field).
 * Required fields mirror `expectedFields` (nested entries use `a{b}`); the table
 * is cross-checked against `AGENT_OPS` by `tests/integration/stage4-tools.test.ts`.
 */
export const AGENT_OP_FIELD_NOTES: Record<string, string> = {
  add_node: 'node,layout?',
  update_node: 'node_id,patch',
  remove_node: 'node_id,delete_file?',
  update_node_body: 'node_id,content',
  replace_node_lines: 'node_id,start_line,end_line,content',
  add_edge: 'edge{from,to,id?,label?,condition?,edge_type?}',
  update_edge: 'edge_id,patch',
  remove_edge: 'edge_id',
  set_board_title: 'title',
  set_paused: 'paused',
  add_group: 'group',
  update_group: 'group_id,patch',
  remove_group: 'group_id',
  set_node_layout: 'node_id,patch',
  add_sticky: 'note',
  update_sticky: 'note_id,patch',
  remove_sticky: 'note_id',
  attach_artifact: 'node_id,output{path,caption?,pinned?,version?}',
  detach_artifact: 'node_id,output_id',
  pin_artifact: 'node_id,output_id',
  append_directive: 'node_id,text',
  gate_decision: 'node_id,decision(approve|reject),comment?,reopen_loop_back?(仅reject,默认true)',
};

/**
 * The single compact `ops.items` schema shared by `canvas_patch` and
 * `canvas_propose` (same object instance). It replaces the former 22-branch
 * `oneOf` (~10.7 KB per tool) with one short description that still lists every
 * op name and its required/optional fields; the rich branch schemas above stay
 * internal. `additionalProperties: true` keeps every CanvasOp field legal.
 */
export const AGENT_OPS_ITEMS_SCHEMA = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: [...AGENT_OP_NAMES],
      description: '操作名；每个 op 的必填/可选字段见本对象的 description',
    },
  },
  required: ['op'],
  additionalProperties: true,
  description:
    '单个 CanvasOp（canvas_patch 与 canvas_propose 完全相同；括号内为字段，? 表示可选）：' +
    AGENT_OP_NAMES.map((name) => `${name}(${AGENT_OP_FIELD_NOTES[name]})`).join(' ') +
    '。node/patch 内可写 blocker_reason/next_action 等交接字段；核心的其他操作仍可在运行时提交。',
};

export type AgentOpCheck =
  | { kind: 'INVALID_OPS'; message: string }
  | { kind: 'INVALID_OP'; error: CanvasError }
  | null;

/** Validate the 22 schema-described ops before calling the store. */
export function validateAgentOps(ops: unknown[]): AgentOpCheck {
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
export function enrichInvalidOpError(error: CanvasError, ops: unknown[]): CanvasError {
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
        ? `未知操作「${opName}」；可用操作见 canvas_patch 的 ops.items.properties.op.enum（22 种常用操作）`
        : '请检查 ops 中每个操作的 op 名称与必填字段（见 canvas_patch 的 ops.items.properties.op.enum）';
  }
  return { ...error, details };
}
