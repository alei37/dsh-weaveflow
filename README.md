# 织流 WeaveFlow（dsh-weaveflow）

[![CI](https://github.com/alei37/dsh-weaveflow/actions/workflows/ci.yml/badge.svg)](https://github.com/alei37/dsh-weaveflow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> 多会话协作工作流画布：把工作区里多个会话共用的 Markdown 工作流，实时映射成一块可拖拽、可审批、可让 AI 精准改局部的多画板画布。

*WeaveFlow (`dsh-weaveflow`) is a DeepSeek Harness (DSH) 0.3.x web plugin: a shared right-sidebar workflow canvas driven by plain Markdown files in the workspace, where multiple independent sessions collaborate through scoped tickets, proposals and reviews.*

`dsh-weaveflow`（织流）是 DeepSeek Harness（DSH）0.3.x 的 Web 插件：右侧边栏里的共享工作流画布，由工作区的 `.md` 文件驱动，天然支持 **多个独立会话** 在同一工作区协作。人类可以在画布上拖拽、分组、冻结、审批；Agent 通过一组 `canvas_*` 工具按范围修改，写回同一批 Markdown，实时同步到所有人的画布。

- 适配版本：DSH `0.3.0-rc.1`（`>=0.3.0-rc.1 <0.4.0`），Web Profile
- 插件入口：`./dist/host/index.js`（Host，Cordis 插件）＋ `./dist/client/client.js`（Web Client）
- 依赖：`@xyflow/react`、`elkjs`、`yaml`（全部随插件打包；React/ReactDOM 由 DSH Web Shell 提供）

---

## 1. 它解决什么问题

传统多会话协作里，一个会话写方案、一个会话做执行、一个会话做质检，彼此只能靠聊天和散落的 `.md` 文件对齐进度；人类想改流程只能翻文件、改文字、再逐个通知会话。

织流把「流程」变成一张活的图：

- **拓扑与状态**：写在每个节点自己的 `.md` 里（front matter + 正文），画布只做映射；
- **几何布局**：坐标/分组/便签/冻结只存在 `layout.json`，绝不污染 Markdown；
- **多会话**：工作区 `.dsh-canvas/` 是唯一事实来源，多个会话各自直接读写同一批文件或通过画布工具修改；
- **人类控制权**：冻结（最高优先级）、审批门、一次性授权票据（Ticket）、提议（Proposal）、预览（Preview）四层机制，确保 Agent 不会越权改坏画板；
- **AI 可见性**：画布状态以结构化工具结果暴露给 Agent；人类可以把任意节点、行范围、连线、区域、分组、产出图作为引用（`@node:...`）派给某个会话修改，权限严格锁定在引用范围。

---

## 2. 界面与功能

入口：
- 右侧栏的画布引导卡片「织流 · 协作画布」（任何会话都可用，空白新会话也显示）；
- 会话顶部工具栏的「画布」按钮（带待审批/待确认/告警角标）。注意：DSH 0.3.0-rc.1 只在**非空白会话**渲染会话头部工具区，新建的空白会话没有这一排按钮，此时请用右侧栏引导卡片打开。

### 2.1 多画板画布

- 顶部画板标签：切换多个画板；`+` 新建画板（空白 / 演示流水线 / 链接工作区已有 `.md` 文件）；支持置顶、归档、删除（删除时目录移入 `.dsh-canvas/trash/`，不会丢数据）。
- 空白画板：创建时可直接把工作区扫描到的 Markdown 文件链接成节点，原文件不会被改写。
- 画板状态栏：暂停/恢复自动推进、撤销/重做、整理布局（全部/选中）、缩略图开关、视角（状态 / 负责人 / 评审与告警）、连接状态（SSE 实时刷新）。
- 大画板可读优先：没有保存视口时，若整图适配后字号过小（fit zoom < 0.68），默认以约 86% 比例锚定左上角打开，HUD 与阶段导航预留顶部安全区；点「适应 / F」或缩放到 < 56% 时自动进入远景 LOD（卡片简化为标题 + 状态色/色条），全图不再是一墙看不清的小字。有分组时顶部出现横向「阶段导航」胶囊，点击聚焦对应阶段。

### 2.2 节点、连线与画布操作

- 节点卡片只呈现必要信息：顶部状态色条 + 左侧/顶部 4px 状态色、类型图标块、标题（≥14px，最多 2 行）、负责人/元信息徽章、1–2 行摘要、右侧最多 1 张封面缩略图（86px 宽，+N 计数，可全局隐藏）、冻结/提议/批注/错误徽章、审批门标识、子画板进度；低倍率 LOD 下自动省略次要信息。
- 节点类型：步骤、审批门、分组引用、子画板、说明、引用、结果图；外部链接文件缺失时显示 `MISSING_SOURCE`；YAML 损坏时仅该节点降级为琥珀/红卡片并显示错误行号与原始文本；图片缺失显示占位。
- 分组泳道以低饱和阶段色 + 玻璃标题胶囊呈现（01、02… + 节点计数/完成数），保留折叠/展开/重命名/冻结与父子关系；便签改为柔和的琥珀提示卡（宽便签自动多列排布），不再是大块亮黄。
- 平移/缩放：**左键拖动空白处平移**，滚轮缩放，`Space`+拖动也可平移；缩放 HUD 提供缩小/百分比/放大/适应/1:1/整理；右下角小地图可显示/隐藏（pannable + zoomable）；`Shift`+拖动框选，`Shift`+单击加选；拖拽时显示磁性对齐辅助线（阈值 6px/zoom）并吸附。
- 节点/分组可缩放（NodeResizer，选中后显示）；分组支持折叠/展开。
- 选择与详情：**单击节点/边/分组/便签只选中**，底部浮出选区工具条；**双击卡片主体（或工具条「详情」/右键菜单）打开节点抽屉**；双击标题仍可就地改名，双击边标签可就地改标签。单选不再自动弹出抽屉遮挡画布。
- 连线：选中节点后点工具条的「连线」，再点目标节点即可完成连线（`Esc` 或点空白取消，状态条会提示）；也可直接拖节点边缘的连接点到另一节点。支持普通依赖、条件边（标签胶囊显示条件）、回环边（虚线曲线）、悬空/损坏边（红色虚线）；右键连线可切换类型/编辑标签。
- 新建与右键：左上角「+ 新建」菜单（新建步骤节点 / 审批门 / 便签 / 链接已有 `.md`，创建在视图中心）；双击空白处或右键空白处也可在指针位置打开同一创建菜单；右键节点/分组/便签/连线提供常用操作（详情、让 AI 改、连线、冻结、删除等）。
- 选区工具条：单节点「让 AI 改 / 连线 / 详情 / 插入对话 / 负责会话 / 冻结 / 移出分组 / 删除」（审批门另有通过/驳回）；多选/框选生成区域引用、创建分组、横向/纵向排布、冻结、删除；分组与便签保持各自操作。
- 帮助与提示：首次打开在左下角显示紧凑提示条（左键拖动平移 · 滚轮缩放 · Shift 框选 · 双击/右键新建 · 双击卡片详情），`更多快捷键` 或 `?` 打开完整操作面板，关闭后写入 `localStorage` 不再打扰；`F` 适应画布，`?` 打开帮助，`Esc` 关闭菜单/连线模式/抽屉/弹窗。
- 快捷键：`Ctrl+Z` / `Ctrl+Shift+Z`（或 `Ctrl+Y`）撤销/重做（基于 `ops.jsonl` 快照），`F` 适应画布，`Space`+拖拽平移。
- 视角（Lens）：按状态、按负责人、按评审/告警重新着色，快速发现阻塞节点和 QC 结论。

### 2.3 节点抽屉

- **内容**：Markdown 安全渲染预览；原文按行号展示，可拖选连续行用于生成 `@node:<id>#L<start>-L<end>` 引用（行号与 sha256 由服务端校验）；原始编辑区可保存正文。
- **产出图**：自动收集 front matter `outputs` 与正文 Markdown 图片；缩略图懒加载、点击灯箱看原图、置顶（决定封面）、移除、两张图左右并排对比；支持按图生成 `@node:<id>#img:<output_id>` 引用。
- **批注**：查看/追加 `notes.jsonl` 批注与评审结论（verdict），显示指令块（directives）与最近评审结果。
- **提议**：该节点相关的待审批提议入口。
- **错误**：解析问题、缺失源文件等诊断信息与原始内容。

### 2.4 引用与分配（让 AI 改）

画布支持 5 种粒度，分配时可同时勾选多个引用：

| 引用 | 令牌 | 注入给目标会话的内容 |
|---|---|---|
| 节点 | `@node:prework` | 该节点 front matter、摘要、状态、负责角色/会话、产出清单、相邻连线；不含整篇正文（Agent 用 `canvas_read` 读全文） |
| 行范围 | `@node:prework#L18-L29` | 选中行 + 前后各 5 行上下文 + 行内容的 sha256；Ticket 行范围锁定 |
| 区域 / 分组 | `@region[a,b]` / `@group:grp_stage1` | 区域边界、成员节点摘要、内部连线、分组信息 |
| 连线 | `@edge:e_prework_build` | 边的 from/to、类型、标签、条件以及两端节点状态 |
| 产出图 | `@node:prework#img:fig_cover` | 图片路径、图注、版本、节点摘要；目标会话支持视觉输入时可选择附上图片 |

在抽屉或工具条点「让 AI 改」打开分配面板：选择目标会话（当前会话或同工作区其他会话）、填写修改指令、选择写入模式（**直接写入** / **先预览再写入**）、调整允许能力，然后：

- **发送到会话**：Host 通过 `sessionController.prompt` 把带 Ticket 的任务消息发进目标会话，Agent 用 `canvas_patch(ticket_id=...)` 修改；
- **仅插入到当前输入框**：生成消息文本插入当前会话输入框（或复制到剪贴板兜底）；
- **插入到当前对话**：把引用文本/摘要插入当前会话 composer，由人类继续编辑；
- **跳转到负责会话**：打开节点 `owner_session` 所在会话（`uiWorkspace.openSession`）。

### 2.5 提议、预览、告警

- **提议（Proposal）**：Agent 调用 `canvas_propose(reason, ops)` 提交待审批变更；也可由越界操作自动生成。人类可 **同意一次**、**同意并授权该范围**（自动把推导出的 scope/capability 写入 `acl.yaml` 的 `auto_grants`，后续同类修改免打扰）、**拒绝**。
- **预览（Preview）**：`preview_then_accept` 票据下，`canvas_patch` 不落盘，只返回文件级 before/after diff 与幽灵预览（节点/连线在画布上以虚线半透明显示）。人类点「接受并写入」才会真正写盘；拒绝则磁盘完全不变。接受前若文件或画板 rev 已变化，会返回 `PREVIEW_CONFLICT`。
- **告警**：冻结节点文件被外部进程修改时产生 `FROZEN_EXTERNAL_MODIFY` 告警，可一键「回滚文件」或忽略；`layout.json` 损坏会备份并自动重建，同时产生 `LAYOUT_CORRUPT` 告警。

---

## 3. 工作区磁盘协议

所有状态都在 `<workspace_root>` 下，**纯文本、可 Git 管理**：

```
<workspace_root>/
├─ .dsh-canvas/
│  ├─ index.yaml              # 画板索引（default_board、pinned/archived）
│  ├─ roles.yaml              # 角色模板（零代码扩展）
│  ├─ tickets.json            # 一次性票据与预览（含撤销/过期）
│  ├─ proposals.json          # 待审批提议
│  ├─ alerts.json             # 告警（含回滚用的前一份内容）
│  └─ trash/                  # 删除画板时的目录回收站
└─ workflows/<board_id>/
   ├─ BOARD.md                # 标题 + 说明 + 唯一的 workflow-graph 块
   ├─ layout.json             # 几何：节点坐标/尺寸/分组/冻结、分组、便签、viewport、rev
   ├─ acl.yaml                # 会话角色、额外 grants、auto_grants、模式
   ├─ ops.jsonl               # 变更审计与撤销/重做快照（所有修改都记录）
   ├─ <board_id>.canvas       # 可选：JSON Canvas 1.0 导出（默认自动生成）
   └─ nodes/
      ├─ <node_id>.md         # 节点：front matter + 正文 + directives 块
      └─ <node_id>.notes.jsonl# 侧车批注/评审（单写者正文之外的追加写）
```

> **硬规则**：几何（x/y/宽高/分组/冻结/便签）永远不写进 `.md`；图片永远不 base64 内嵌，只存工作区相对路径。

### 3.1 `BOARD.md`

```markdown
# 发布流程

> 说明文字……

<!-- canvas:graph:start -->
```workflow-graph
schema_version: 1
board_id: "release"
paused: false
title: "发布流程"
nodes:
  - id: "prework"
    kind: "step"
    source: "nodes/prework.md"
    title: "前置检查"
  - id: "accept"
    kind: "gate"
    gate_mode: "human"
    source: "nodes/accept.md"
edges:
  - id: "e_prework_accept"
    from: "prework"
    to: "accept"
    label: "就绪后验收"
    edge_type: "conditional"
    condition: "status == 'done'"
automation:
  auto_advance: true
  rules:
    - on: "status == 'failed'"
      notify: ["session-debug"]
```
<!-- canvas:graph:end -->
```

- `nodes[].kind`：`step | gate | group_ref | board_link | note | reference | artifact`。
- `gate_mode`：`human`（默认，只能人类审批）或 `role:<role_id>`（具备 `review.write` 的会话可放行）。
- `target_board`：`board_link` 节点指向的子画板 id，卡片显示其 `done/total` 并可点击切换。
- 图块外的文字保持原样；画布只替换 `canvas:graph` 块。若图块 YAML 损坏：保留上一次有效图与全部节点/连线/坐标，画布顶部显示带行号的 `PARSE_ERROR` 横幅，并阻止会重写图块的拓扑操作，直到文件被修复。

### 3.2 节点 Markdown

```markdown
---
id: prework
title: 前置检查
status: running            # pending|ready|running|waiting_review|blocked|done|failed
owner_session: session-xxx # 当前负责的会话（owner:self 权限依据）
owner_role: qc_reviewer    # 可选，显示用
tags: [准备, 输入]
summary: 收集本次发布所需输入并确认基础事实。
outputs:
  - id: fig_check
    path: figs/precheck.png
    caption: 检查结果
    pinned: true
---

# 前置检查

正文……（支持 Markdown；`![图注](相对路径)` 也会自动进入产出图）

<!-- canvas:directives:start -->
- [2026-12-15 14:30][human] 请补充验收标准
<!-- canvas:directives:end -->
```

- front matter 解析容错：只有解析失败的节点降级显示（含错误行号、原始文本），其余节点照常显示；**损坏文件不会被自动重写**。
- 外部链接的 `.md`（例如 `docs/plan.md`）：画布只读映射其标题/正文/图片，自动化不会改写它；只有人类显式编辑或 Agent 获得包含该节点的 Ticket 时才会改动。
- 标题优先级：`graph` 中显式 `title` → front matter `title` → 正文第一个 `#` → 文件名。
- 正文图片相对于节点文件所在目录解析；front matter `outputs[].path` 相对于工作区根解析；所有路径都必须在工作区内（或配置的只读额外根之外不可访问）。

### 3.3 `layout.json`

```json
{
  "schema_version": 1,
  "rev": 12,
  "viewport": { "x": 40, "y": 20, "zoom": 0.9 },
  "groups": [
    { "id": "grp_stage1", "label": "准备阶段", "x": 40, "y": 60, "width": 640, "height": 360,
      "collapsed": false, "color": null, "frozen": true, "frozen_by": "human" }
  ],
  "nodes": {
    "prework": { "x": 80, "y": 120, "width": 268, "height": 132, "group_id": "grp_stage1", "color": null, "frozen": false, "frozen_by": null }
  },
  "notes": [
    { "id": "note_1", "text": "先评审再发布", "x": 60, "y": 460, "width": 220, "height": 120, "color": null }
  ]
}
```

- `rev` 是画板的 CAS 版本号：每次成功写入自增。所有 `canvas_patch` 建议带 `base_rev`，不一致返回 `CONFLICT`（带 `current_rev` 与最新数据供刷新）。
- `layout.json` 损坏/丢失：备份为 `layout.json.corrupt.<timestamp>`，用 elkjs 自动重排（网络/解析失败时退回网格布局），并继续展示，不出现白屏。
- 新增图节点若缺少布局条目：服务端自动补位并写回 `layout.json`。

### 3.4 `acl.yaml` 与 `roles.yaml`

```yaml
# acl.yaml
schema_version: 1
mode: role_based        # role_based | open | strict
sessions:
  session-worker-1:
    roles: [worker]
    grants: []
  session-qa-1:
    roles: [qc_reviewer]
auto_grants:
  - session_id: session-worker-1
    capabilities: [content.write]
    scope: "group:grp_stage1"
    granted_at: "2026-12-15T10:00:00.000Z"
    granted_by: human
    reason: "授权自提议 prop_xxx"
```

```yaml
# roles.yaml（工作区内可自由增删角色，无需改代码）
schema_version: 1
roles:
  pipeline_controller:
    title: 流程控制
    grants:
      - { capabilities: [read, propose, topology.write, layout.write, runtime.write, content.write, review.write], scope: "*" }
  layout_artist:
    grants:
      - { capabilities: [read, propose, layout.write], scope: "*" }
  qc_reviewer:
    grants:
      - { capabilities: [read, propose, review.write], scope: "*" }
  worker:
    grants:
      - { capabilities: [read, propose, content.write, runtime.report, layout.write], scope: "owner:self" }
  observer:
    grants:
      - { capabilities: [read, propose], scope: "*" }
```

**能力（capability）**：`read`, `propose`, `topology.write`, `layout.write`, `content.write`, `runtime.write`, `runtime.report`, `review.write`, `admin`。

**范围（scope）**：`*`、`owner:self`（节点 owner_session 为当前会话）、`group:<id>`、`tag:<name>`、`kind:<type>`、`nodes:[a,b]`。

**模式**：
- `role_based`（默认）：`read`/`propose` 所有会话隐式拥有；写权限来自角色/会话 grants/auto_grants；人类始终全部允许。
- `open`：所有会话获得除 `admin` 外的全部写权限（`*` 范围），适合信任环境。
- `strict`：与 role_based 相同，并额外启用 **`tools/pre-execute` 拦截**：Agent 对冻结节点 `.md` 的直接 `write` / `edit` / `apply_patch` 会被拒绝（提示 `FROZEN_BY_HUMAN`）。

**冻结优先级最高**：被人类冻结的节点/分组，任何 Agent（即使 open 模式或拥有 admin 角色）都不能修改；只有人类能解冻。Agent 尝试解冻、或通过 `set_node_layout` 写入 `frozen` 字段都会得到 `FROZEN_BY_HUMAN`/`FORBIDDEN`。
`worker` 的 `owner:self` 只允许修改 `owner_session` 为自己的节点；其他人要改就通过 Ticket 或先提交 Proposal。

---

## 4. Agent 工具

所有工具从调用 Agent 的会话工作目录（`exec.agent.session.header.cwd`）解析工作区，以上下文中的会话身份（`exec.agent.id`）执行权限判断。失败统一返回 `{"ok":false,"error":{"code","message"}}` 文本（不抛异常）。所有输出为紧凑 JSON 文本，不包含 base64 图片。

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `canvas_list_boards` | 列出工作区画板（进度、是否暂停、默认画板）及当前会话在各画板的角色/能力 | 无 |
| `canvas_read` | 分层读取：`summary`（拓扑+节点摘要）、`subgraph`（节点邻域）、`node_detail`（正文/front matter/批注/产出元数据）、`layout`（坐标/分组）、`proposals`（待审提议与预览） | `view`（必填）、`board_id`、`node_id`、`depth` |
| `canvas_patch` | 声明式修改（节点/正文/边/布局/状态/产出/审批门）。返回 `PatchResult`，含 `error` / `out_of_scope` / `ticket` / `effects` | `ops`（必填）、`board_id`、`base_rev`、`ticket_id` |
| `canvas_propose` | 提交待人类审批的提议（任意只读会话可用） | `reason`、`ops`（必填）、`board_id`、`requested_scope`、`base_rev` |
| `canvas_note_append` | 追加侧车批注/评审结论（`review.write` 权限用于 review/qc 或带 verdict） | `node_id`、`text`（必填）、`board_id`、`kind`、`verdict`、`data` |
| `canvas_layout_check` | 纯计算几何体检：重叠节点对、越出分组、交叉边、悬空边、建议坐标 | `board_id`、`include_suggestions` |

### 4.1 `CanvasOp` 一览

- **节点**：`add_node`、`remove_node`（内部节点默认删除文件；外部文件仅解除关联）、`update_node`（title/status/summary/tags/owner_session/owner_role/kind/source/gate_mode/target_board）、`update_node_body`、`replace_node_lines`、`relink_source`
- **连线**：`add_edge`、`update_edge`、`remove_edge`
- **画板**：`set_board_title`、`set_paused`、`set_automation`
- **布局**：`set_node_layout`、`set_layout`（节点/分组/便签/视口批量）、`add_group`、`update_group`、`remove_group`、`add_sticky`、`update_sticky`、`remove_sticky`、`set_frozen`
- **内容**：`attach_artifact`、`detach_artifact`、`pin_artifact`、`append_directive`、`gate_decision`

`ops` 串行应用、整体校验；任一操作失败则整批不落盘。权限不足、冻结、恶意路径、行号越界等都会返回明确错误码（见 §7）。

### 4.2 权限映射（摘要）

| 操作 | 能力 | 说明 |
|---|---|---|
| `add_node` / `remove_node` / 边操作 / `set_board_title` / `set_automation` / `relink_source` | `topology.write` | 结构变更 |
| 正文、标题、摘要、标签、负责人、产出挂载/置顶/移除、指令 | `content.write` | 节点内容 |
| `status` 更新 | `runtime.write` 或 `runtime.report` | `runtime.report` 只对 `owner:self` 节点生效 |
| 布局、分组、便签 | `layout.write` | 含移动、缩放、折叠 |
| `set_paused`、自动推进配置 | `runtime.write` | 全局调度 |
| `gate_decision` | `review.write`；`gate_mode=human` 时仅人类 | 人工审批门永远只能人类放行/驳回 |
| `set_frozen` / 修改 `frozen` 字段 | 仅人类 | Agent 一律拒绝 |
| 评审批注（`review`/`qc`/`verdict`） | `review.write` | 普通 `comment` 所有会话可写 |

---

## 5. 引用与 Ticket（一次性范围授权）

人类在画布上选中内容并「让 AI 改」时：

1. 画布调用 `POST /assign`，Host 用 `store.buildReferences` 生成引用上下文与 targets（`node` / `node_lines` / `region` / `group` / `edge` / `node_image`），签发 Ticket，并组装任务消息；
2. 目标会话收到消息（包含 `ticket_id`、引用上下文、允许能力、写入模式、人类指令与工具提示）；
3. Agent 调用 `canvas_patch(ticket_id=...)`，服务端逐条检查每个 op 是否落在票据 targets 内：
   - 范围内 → 应用（或生成预览）；
   - 范围外 → **不落盘**，自动拆成一个待审批 Proposal（`out_of_scope` 中返回 `proposal_id`）；
   - `humanOnly` 操作（人工审批门、冻结）永远不能被票据覆盖。
4. 票据一次性：成功应用或成功生成预览后即 `used`；过期（默认 30 分钟，可配 30s–24h）、撤销、换会话或换画板都会失败。
5. `node_lines` 票据还会校验所选行内容的 sha256；人类或其他人改动了所选行内容后票据失效（`TICKET_STALE`），防止 AI 基于过期文本改错位置。

Ticket 票据状态码：`TICKET_INVALID` / `TICKET_EXPIRED` / `TICKET_USED` / `TICKET_REVOKED` / `TICKET_SCOPE` / `TICKET_STALE`。越界 op 的 `out_of_scope` 附带 `TICKET_SCOPE` 错误信息与 Proposal id。

**预览模式**：消息中声明 `review_mode=preview_then_accept` 时，Agent 的 `canvas_patch` 返回 `{applied:false, preview_id, ...}`，人类在画布「提议 / 预览」面板查看文件级 diff 与幽灵预览后接受/拒绝。接受时若预览基准 `before_rev` 或任一文件内容已变化，返回 `PREVIEW_CONFLICT` 并保留原文件。

---

## 6. 自动推进与规则

- **readiness（就绪）**：当画板未暂停、节点未冻结、节点为内部 `.md`、front matter 可正常解析、状态为 `pending`、所有入边上游节点状态为 `done` 且条件边条件为真时：
  - 普通节点 → 自动变为 `ready`；
  - 审批门节点 → 自动变为 `waiting_review`（提醒负责人/门角色会话）。
- 节点变为 `ready` 时，向 `owner_session` 发送站内消息；审批门等待时通知 `owner_session` 或 `gate_mode=role:<role>` 绑定的会话（未配置时回退到 `pipeline_controller` 角色会话）。
- **规则**：`automation.rules[].on` 支持 `status == 'failed'`、`status != 'done'`，可用 `&&` 组合；命中且状态新进入时向 `notify` 里的会话发送消息（同一状态不重复轰炸，状态变化后可再次触发）。
- 自动推进/规则产生的改动也会写入 `ops.jsonl`（`source: "automation"`，不可撤销），并刷新 rev 与 SSE。
- `paused: true` 暂停自动推进；手动修改状态、审批、`set_paused`、`set_automation` 始终可用。

---

## 7. 错误码与冲突

| 错误码 | 含义 |
|---|---|
| `CONFLICT` | `base_rev` 过期；`error.current_rev` 为当前 rev，请重读后重试 |
| `FORBIDDEN` | 当前会话缺少对应能力/范围（`details.capability`、`op_index`） |
| `FROZEN_BY_HUMAN` | 目标节点/分组被人类冻结（Agent 一律拒绝） |
| `TICKET_*` | Ticket 无效/过期/已用/已撤销/范围不符/行内容已变 |
| `GRAPH_PARSE_ERROR` | `BOARD.md` 图块解析失败，拓扑写入被阻止，直到人类修复 |
| `PREVIEW_CONFLICT` | 预览接受前画板/文件已变化 |
| `PROPOSAL_NOT_FOUND` / `PROPOSAL_NOT_PENDING` | 提议不存在或已处理 |
| `NODE_NOT_FOUND` / `EDGE_NOT_FOUND` / `GROUP_NOT_FOUND` / `ARTIFACT_NOT_FOUND` | 目标不存在 |
| `INVALID_REQUEST` / `INVALID_OP` / `INVALID_PATH` | 参数/操作/路径非法 |
| `BOARD_NOT_FOUND` / `BOARD_EXISTS` | 画板不存在/已存在 |
| `IO_ERROR` | 磁盘写入失败（原子写回滚，内存状态不丢） |

---

## 8. 安装与启用

### 8.1 从源码构建

```bash
git clone https://github.com/alei37/dsh-weaveflow.git
cd dsh-weaveflow
pnpm install
pnpm build            # 产出 dist/host/index.js 与 dist/client/client.js
pnpm typecheck
pnpm test             # 核心/宿主单元与集成测试
pnpm verify           # 构建产物/元数据/包装器校验
```

要求 Node ≥ 22.12（开发机为 v26）、pnpm ≥ 10。`pnpm install` 首次会请求允许 `esbuild` 的安装脚本（`pnpm approve-builds esbuild`），本仓库已在 `pnpm-workspace.yaml` 中通过 `allowBuilds: { esbuild: true }` 允许。

### 8.2 安装到 DSH Web Profile

```bash
# 方式一：DSH CLI（会自动把插件加入 profile 的 dependencies 与 dsh.profile.bundles，并热重载）
dsh plugin --profile web add link:$(pwd)

# 方式二：通过 `plugin_manager` 工具（install_bundle，target 为上面的绝对路径）
```

安装后在插件管理中启用 **织流**；右侧栏会出现「织流 · 协作画布」入口，会话顶部工具栏出现「画布」按钮。Profile 的 HMR 会监听 `package.json`/patch 文件实时加载；重新 `pnpm build` 后客户端会在 ~0.5s 内热重载（`dist/client/client.js` 的 mtime 变化触发）。

> 说明：本插件不依赖任何未安装的 npm 包；`dist/host/index.js` 与 `dist/client/client.js` 已包含 `yaml`、`elkjs`、`@xyflow/react`。Host 不导入任何 `@deepseek-ai/*` 包，只通过 Cordis `ctx` 结构访问 0.3.0-rc.1 的服务；接口调研见 [`docs/dsh_03_api_probe.md`](docs/dsh_03_api_probe.md)。

### 8.3 升级/卸载

- 卸载：`dsh plugin --profile web remove dsh-weaveflow` 或在插件管理里移除；工作区里的 `.dsh-canvas/` 数据不受影响。
- 升级：更新源码后 `pnpm build` 即可热重载；重新安装/重载后从磁盘恢复全部画板、票据、提议、告警、撤销历史。
- 兼容性：`engines.dsh` 限定 `>=0.3.0-rc.1 <0.4.0`。若 DSH 大版本升级，请先按 `docs/dsh_03_api_probe.md` 重新核对 Host 的 `sessionController` / `tools` / `webServer` 与 Client 的 `sidebarRight` / slots API。

> 从 GitHub 安装备选：也可以 `git clone` 后直接运行 `pnpm install`（`prepare` 会自动构建 `dist/`），再用 `dsh plugin --profile web add link:<绝对路径>` 安装。

---

## 9. 配置

插件本身无需配置项；行为由工作区文件控制：

- **额外只读素材根**：若需要通过资产代理读取工作区外的图片根目录，可在 Host 侧构造 `WorkspaceStore` 时传 `assetRoots`（默认空）；资产代理仍会做 realpath containment 与图片类型白名单、SVG 安全响应头。
- **是否自动导出 `.canvas`**：`WorkspaceStoreOptions.exportJsonCanvas`（默认 true；导出 JSON Canvas 1.0 到 `workflows/<id>/<id>.canvas`，便于外部工具读取）。
- **角色模板**：首次加载工作区时若 `.dsh-canvas/roles.yaml` 不存在，会写入内置的 5 个角色（pipeline_controller / layout_artist / qc_reviewer / worker / observer）；之后完全以文件为准。

---

## 10. 安全与健壮性

- **路径/资产代理**：`GET /api/plugins/dsh-weaveflow/asset?workspace=<key>&path=<rel>&t=<mtime>` 只接受已知工作区，`realpath` 后必须位于工作区内（或配置的只读根）；拒绝 `..`、绝对路径、符号链接逃逸；扩展名白名单 `png/jpg/jpeg/webp/gif/svg`；SVG 额外返回 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`；不返回目录或非图片文件。所有修改类路径同样做工作区内校验，内部文件（`.dsh-canvas/`）不能通过 `ops` 写入。
- **CSRF**：JSON POST 校验 `Content-Type: application/json`，并比对 `Origin`/`Referer` 与请求 Host；同源 SSE/fetch 使用浏览器 Cookie 认证。
- **原子写与并发**：每工作区串行写队列 + 文件级原子写（tmp + fsync + rename）＋ `base_rev` CAS；`ops.jsonl` 记录前后快照支持撤销/重做。
- **Markdown 无损**：front matter 按键替换、正文整段替换/按行替换、图块只替换 `canvas:graph` 区块；`ops` 不写未知文件。
- **纯 HTTP LAN 兼容**：客户端不使用 `crypto.randomUUID` / `crypto.subtle`（在非 HTTPS 局域网环境不可用或受限），ID 使用普通随机源；SVG 安全响应头不依赖安全上下文。
- **错误降级**：任何单节点解析错误/缺失文件/图片坏链/布局损坏都只影响局部，不会白屏；画布组件包裹错误边界。
- **性能**：节点/边渲染 memo 化；拖拽只做本地乐观更新，drag stop 才落盘；快照仅在当前画板变化时刷新；图片懒加载。150 节点/220 边/40 图规模实测：core `getSnapshot` 5.7ms、`checkLayout` 2.8ms；真实 HTTP 下 `GET /board`（约 555 KiB JSON）中位 146.5ms、单节点详情 5.8ms、布局补丁 51.7ms、外部 Markdown 变更→SSE 154ms（见 `docs/e2e-report.md` §5；浏览器端大规模自动布局与渲染帧率未单独做基准）。

---

## 11. 已知边界

- 协作模型是「文件 + 乐观并发 + 轮询/SSE 刷新」，不是 CRDT；同一时刻对同一节点的正文写入仍遵循「单写者 + 其他角色追加 notes」的约定，冲突会以 `CONFLICT`/`PREVIEW_CONFLICT` 暴露，由人类刷新重试。
- 冻结文件的 strict 拦截覆盖 `write` / `edit` / `apply_patch` 三类文件编辑工具；不拦截 `bash` 等任意命令（需要更强隔离时请使用外部沙箱/权限策略）。
- 外部链接 `.md` 的自动化推进被刻意跳过（避免后台改写不属于画布的文件）；需要变更时由人类或 Ticket 显式操作。
- 预览接受要求预览基准后画板 rev 未变化；如果期间有人只改了无关节点，也会提示重新预览——这是为了绝对不覆盖别人修改的保守策略。
- 节点正文按行替换（`replace_node_lines`）基于当前磁盘行号，不适用于并行大幅编辑；票据模式下的行号/哈希校验会在内容变化后拒绝。
- 画布 tab 标题在首次打开时通过 slot title 组件显示；通过「画板」入口切换画板不会新建 tab（单 tab 内切换）。
- 本地图片仅支持浏览器可显示的位图/SVG；PDF 等不内嵌预览。
- **DSH 0.3.0-rc.1 热重载限制**：长驻 `dsh web` 进程不会卸载旧插件的 HTTP 路由（用无关插件对照复现）。从旧包名或旧 Host 构建升级后，建议重启一次 `dsh web` 再继续使用；全新安装通常可直接加载。
- **E2E 真实模型回合**：`--agent-flow` 是脚本的 opt-in 阶段（会驱动真实模型回合），默认自动验收跳过；详见 `tests/e2e/README.md`。

---

## 12. 开发与测试

```bash
pnpm test:core             # 核心纯模块测试（md-codec、schema、permissions、tickets、layout、layout-check、store）
pnpm test:integration      # Host 路由/工具/监听器的假 ctx 集成测试
pnpm exec vitest run       # 全部 vitest
pnpm test:coverage         # 核心行覆盖率（v8，当前约 85.4%）
node scripts/e2e.mjs       # 真实 DSH Web E2E（需要已安装插件、运行中的 3080 服务与 Chrome；见脚本头部说明）
```

目录结构：

```
packages/core/   纯 TypeScript 核心（无 DSH/React/DOM 依赖）：协议类型、Markdown 编解码、权限、Ticket、布局、WorkspaceStore
packages/host/   DSH Host 插件：Cordis 入口、DSH API 适配层、HTTP RPC/SSE/资产代理、Agent 工具、strict pre-execute 拦截、文件监听
packages/web-ui/ 浏览器 Client：React Flow 画布、节点/连线、抽屉、分配面板、提议/预览/告警、DSH 槽位注册
tests/           core / integration / web-ui / e2e 测试
docs/            接口调研、内部契约、用户详细说明、E2E 报告
scripts/         build.mjs（esbuild 打包 Host+Client）、verify.mjs、e2e.mjs
```

设计文档：

- [`docs/dsh_03_api_probe.md`](docs/dsh_03_api_probe.md)：DSH 0.3.0-rc.1 实测记录（源码 file:line + 真实 HTTP/RPC 验证），升级前必读；
- [`docs/INTERNAL_API.md`](docs/INTERNAL_API.md)：core / host / client 的冻结接口与 HTTP API；
- [`docs/e2e-report.md`](docs/e2e-report.md)：端到端验收报告与已知边界；
- [`docs/DETAIL.md`](docs/DETAIL.md)：插件详情页简述。

---

## 13. 快速上手（3 分钟）

1. 在某个工作区打开一个会话 → 点击顶部「画布」→ 点「新建画板」，标题填「发布流程」。
2. 点左上角「+ 新建」→ 新建步骤节点（或双击/右键空白处），或点「+ 新建 → 链接已有 .md」把已有流程文档挂进来；左键拖空白平移、滚轮缩放、Shift+拖动框选；连线用节点工具条的「连线」再点目标，或拖连接点；双击卡片看详情，双击标题改名。
3. 选中一个节点 → 工具条点「@引用让 AI 改」→ 选目标会话、写指令 → 选择「先预览再写入」→ 发送。
4. 目标会话收到带 Ticket 的任务后调用 `canvas_patch`；画布出现待确认预览（幽灵节点 + 文件 diff）。
5. 在「预览」面板点「接受并写入」——节点 `.md`、`BOARD.md`、`layout.json` 一起原子落盘，所有打开该工作区的会话在 1 秒内看到更新。
6. 试试把节点设为「冻结」，再让 Agent 修改它：会收到 `FROZEN_BY_HUMAN`；试试把 `acl.yaml` 的 `mode` 改成 `strict`，Agent 直接编辑冻结 `.md` 会被 `tools/pre-execute` 拒绝。

---

## 14. 许可与贡献

- 许可证：[MIT](LICENSE)。
- 问题与建议：[GitHub Issues](https://github.com/alei37/dsh-weaveflow/issues)。
- 欢迎提交 Pull Request；改动前请先读 [`docs/dsh_03_api_probe.md`](docs/dsh_03_api_probe.md) 与 [`docs/INTERNAL_API.md`](docs/INTERNAL_API.md)，并确保 `pnpm check` 与 `pnpm verify` 通过。涉及 Host/Client 接口的修改请同步更新文档与测试。
