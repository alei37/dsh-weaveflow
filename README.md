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

### 2.1 多画板与紧凑顶栏

- 顶部只有一条 ≤44px 的紧凑顶栏，**常驻主区仅保留 4 项**：① 画板切换下拉（新建 / 重命名 / 置顶 / 归档 / 删除；删除时目录移入 `.dsh-canvas/trash/`，不丢数据）+ `done/total` 微型进度条；② 画布 / 清单视图切换；③ **「需我处理」** 按钮（聚合待审批门 + 阻塞/失败节点 + 待审提议 + 待确认预览，角标显示总数；点击打开紧凑面板，分类列出并支持点击定位节点、打开提议/预览，底部提供「查看全部待办」「定位问题节点」「聚焦当前前沿」）；④ `⋯` 菜单。
- `⋯` 菜单收拢全部次级能力：快速定位（⌘K）、动态、撤销 / 重做、**视角透镜**（状态 / 负责人 / 评审）、**状态筛选**（全部 / **当前前沿** / 进行中 / 待审批 / 阻塞与异常 / 待处理提议，含匹配计数与当前项；激活筛选时 `⋯` 出现提示点）、**阶段快速跳转**（各分组标签与完成数）、**最近变动**（未读计数 + 「聚焦最近变动」/「标记已读」，见 §2.4.1）、画布操作（缩略图开关 / 暂停恢复 / 刷新 / **导出 JSON Canvas (.canvas)** / 协作设置）以及**连接状态明细**（实时连接文案、同步中/错误指示）。顶栏在 DSH 400–650px 右侧边栏（实测 480px）保持单行 44px、四项均完整可见且无横向溢出。
- **全局态势与筛选**：画板切换按钮内嵌 `done/total` 微型进度条（悬停展示各状态计数）；「`⋯` → 筛选」一键切换「全部 / 当前前沿 / 进行中 / 待审批 / 阻塞与异常 / 待处理提议」（含各筛选计数），非匹配节点、连线与便签自动淡化（0.22，悬停 0.55），匹配项保持全亮，便于在大图中锁定问题链；菜单内同时保留快捷筛选 Popover 入口。激活筛选时 `⋯` 按钮出现提示点。
- **当前推进前沿（Frontier）**：15–40 个节点时一键回答「现在执行到哪、卡在哪」——高亮全部 `ready / running / waiting_review / blocked / failed` 节点及其**直接上游连线**，其余 `done` 与远期待开始的 `pending` 平滑淡化（复用同一套淡化视觉）。入口有两处：`⋯` → 筛选、以及「需我处理」面板底部的「聚焦当前前沿」（同时定位到第一个前沿节点）。
- **卡片下一步提示**：`ready` / `running` 节点若填写了 `next_action`，卡片底部以与 `blocked/failed` 原因条**同一槽位、同一排版的单行柔和信息条**展示（超出省略、`title` 全文），无需点开抽屉即可扫读全盘下一步；卡片高度不跳动，远景 LOD（zoom < 56%）自动隐藏。
- **画布 / 清单双视图**：顶栏切换「画布 / 清单」，两者共享同一份状态筛选与快速搜索。清单视图按分组（含 `done/total` 进度）与依赖拓扑顺序列出节点，展示状态、负责人、摘要或卡点原因、审批门快捷通过/驳回；每行提供**状态快速切换胶囊**（复用卡片状态下拉）、**负责人快捷切换下拉**（列出本工作区会话，未分配可一键清空，冻结行禁用）与**「让 AI 处理」**（直接打开分配面板并预填该节点引用），以及「定位画布 / 详情」操作。列表顶部有**行内「+ 新建节点」**：输入标题、可选分组（默认「未分组」，新节点自动落在该分组成员下方并保持在分组边界内），回车即创建（IME 组合输入与 Shift+Enter 不会误触），Esc 取消。窄侧边栏里无需切回画布即可完成日常调度。
- **快速定位（`Ctrl/Cmd+K` 或 `/`）**：即时模糊搜索节点标题、ID、标签、负责人、摘要与便签正文（子串优先 + 顺序子序列 + 多词 AND），回车或点击后平滑居中并短暂高亮目标节点（约 1.5s），Esc 关闭。
- **动态流（Activity Feed）**：顶栏「动态」浮层读取 `GET /activity`（最近 30 条 `ops.jsonl` 变更与 `notes.jsonl` 批注的合并流），区分人类 / AI 会话（显示会话标题）/ 自动化；点击条目直接定位节点并脉冲高亮。`status === 'running'` 或所属会话运行中的节点显示呼吸状态点与流动虚线边；SSE 收到外部更新时对应节点短暂脉冲描边。
- 大画板可读优先：没有保存视口时，若整图适配后字号过小（fit zoom < 0.68），默认以约 86% 比例锚定左上角打开；`F` 或底部工具坞的「适应」回到全图；缩放到 < 56% 时自动进入远景 LOD（卡片简化为标题 + 状态色/色条），全图不再是一墙看不清的小字。
- 画板创建（空白 / 演示流水线 / 链接工作区已有 `.md` 文件 / **让 AI 生成初始工作流**）、置顶、归档、删除都在画板下拉中完成；支持多画板并行与 `board_link` 子画板进度展示。
- **让 AI 生成初始工作流**：新建画板弹窗的第四个入口，展示 `canvas_create_board` 协作说明与「规划 → 执行 → 验收」阶段徽标；点击「插入提示词到当前会话」会把结构化提示词（含画板标题/ID、阶段大纲、一次性 `canvas_create_board` + `canvas_auto_layout` 要求、`BOARD.md` / `layout.json` 语义约束）插入当前会话 composer，由 AI 执行建板；**不会自动建板**，插入失败时提供可复制的只读文本框兜底。

### 2.2 节点、连线与画布操作

- **节点卡片（信息层次与四类形态）**：默认展示类型图标、最多 2 行标题（280px 宽防孤字）、最多 2 行 `summary` 摘要预览（12px）与极简状态点/胶囊；`blocked / failed / waiting_review` 在卡片底部以柔和语义浅底条优先显示 1 行 `blocker_reason / next_action`（缺省回退摘要），无需悬停即可扫清卡点。四类节点视觉分化：`step` 采用左侧 3px 圆润语义竖条 + 1px 细边；`gate` 为双层细边 + 微琥珀徽章，通过/驳回快捷按钮固定在卡片底部独立操作槽（不再挤压标题）；`artifact` 带封面时以全宽顶部封面呈现「作品卡」；`board_link` 用叠层卡片阴影 + 子画板进度条。`done` 节点温和退让，`waiting_review / blocked / failed` 柔和语义描边微光，`running` 保留呼吸状态点与流动边。负责人、审批方式、冻结、提议、批注数、标签、源文件等次要信息只在**纯悬停**（约 280ms 延迟，选中/拖拽/编辑时绝不出现）的浮层与选中工具条中展示。低于 ~56% 缩放自动进入远景 LOD（只留标题与状态色）。
- **原地微操与协作信号**：点击卡片状态胶囊弹出 7 状态切换面板（`pending/ready/running/waiting_review/blocked/done/failed`，即时落盘并进入撤销历史）；冻结节点全部选项禁用并显示冻结原因。`waiting_review` 审批门在卡片右下显示「通过 / 驳回」快捷按钮。负责人（角色缩写或会话缩写点）、产出物数量、未忽略告警数在卡片底部以低噪音微徽章呈现（≥56% 缩放可见，远景 LOD 自动隐藏）。
- **依赖链聚焦**：选中单个节点时自动沿 `edges` 计算全部上游前置与下游影响节点及相关连线并高亮整条链路，其余无关节点/连线平滑淡化（0.28 / 0.26）；上游蓝调、下游琥珀调、焦点保持品牌环与完整不透明度；点击空白或按 `Esc` 立即恢复。存在上下游关联时，画布顶部会浮出极简提示条（如 `聚焦依赖链：1 上游 · 3 下游 · Esc 退出`，可点击「Esc 退出」清除选区）。筛选淡化与依赖聚焦可叠加。
- **连线与分组质感**：默认边 1.5px、标签胶囊低侵入（10px、默认 0.74 透明度），悬停/选中/聚焦链/已完成边（低饱和）分别提亮或弱化；回退边虚线绕行、条件边标签胶囊、断边红色保持区分。分组使用 3%–4% 极轻着染 + 1px 发丝边 + 18px 圆角，阶段标题为左上角自适应胶囊（`01`/`02` 阶段序号 + 组名 + `done/total` + **2px 细进度条**，随完成度填充），画布底色为清爽中性纸感/深炭灰。
- **便签**：柔和的暖黄 / 薄荷 / 浅粉 / 浅蓝实色底、微投影与清晰文字对比度；双击便签正文原地编辑。
- **悬浮工具坞（底部居中）**：选择(V) / 抓手(H) / 新建节点(N) / 新建分组(G) / 新建便签(S) / 一键整理 / 缩放 −、百分比、+ / 适应 / 小地图开关 / 帮助(?)。常驻底部文字提示条已移除；点击 `?` 打开帮助浮层，不再遮挡节点。
- **平移与缩放**：默认「选择」模式下左键拖空白为框选（Shift 加选）；「抓手」模式或按住 `Space` 临时左键拖拽平移（鼠标中键也可平移）；滚轮缩放；`F` 适应视图。窄侧栏下关闭了 React Flow 的「拖拽到画布边缘自动平移」（40px 内会整屏平移，抓取顶部框时观感是画布抖动），需要时用 `Space`/中键/缩略图平移。
- **分组自由拖拽**：卡片可直接拖入分组（目标分组边框高亮，松手自动归组）或直接拖出分组（松手自动移出）；拖动子节点贴近分组右/下边缘时分组实时撑大；节点/分组可缩放（NodeResizer），分组支持折叠/展开、重命名、冻结。
- **四向连接桩与路由**：卡片上/下/左/右 4 个连接桩，默认隐藏，悬停卡片、选中或连线时柔和显现；按起终点相对位置自动选择最合适的连接桩；回退边（`loop_back`）绕行上方/下方并带标签，不穿越卡片；从连接桩拖到空白处松手，立即在该位置新建节点并自动连线；也可使用选区工具条「连线」或拖到其它节点的连接桩。边支持普通依赖、条件边（标签胶囊显示条件）、回退边（虚线平滑绕行）与悬空/损坏边（红色虚线）。
- **选择与编辑**：单击选中节点/边/分组/便签，底部浮出选区工具条；双击卡片主体（或工具条「详情」/右键菜单）打开节点抽屉；双击标题原地改名、双击边标签原地改标签、双击便签编辑正文。双击空白处直接新建步骤节点；右键空白处打开创建菜单（步骤节点 / 审批门 / 便签 / 链接已有 `.md`）；新建分组用 `G` 或工具坞按钮。
- **键盘快捷键**：`V` 选择、`H` 抓手、`Space` 临时平移、`N`/`G`/`S` 新建、`Ctrl/Cmd+D` 复制选中节点、方向键 1px / `Shift+方向键` 10px 微调、`Delete`/`Backspace` 删除选中项（冻结节点/分组跳过，写入可撤销 patch）、`Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z`（`Ctrl+Y`）撤销/重做（基于 `ops.jsonl` 快照）、`F` 适应画布、`?` 帮助、`Esc` 关闭菜单/连线/抽屉/弹窗。
- **一键整理**：ELK 分组复合布局——先计算分组内成员排布，再计算分组包围盒并做组间排列；整理后节点严格位于所属分组内、分组框自动贴合子节点且互不重叠；折叠组保持尺寸与相对位置，ELK 异常时回退为确定性行列布局。
- **选区工具条**：单节点「让 AI 改 / 连线 / 详情 / 插入对话 / 负责会话 / 冻结 / 移出分组 / 删除」（审批门另有通过/驳回）；多选/框选生成区域引用、创建分组、横向/纵向排布、冻结、删除；分组与便签保持各自操作。
- **视角（Lens）**：按状态、按负责人、按评审/告警重新着色，快速发现阻塞节点和 QC 结论；阶段色仍用于分组标题与进度。

### 2.3 节点抽屉

- **内容**：Markdown 安全渲染预览；原文按行号展示，可拖选连续行用于生成 `@node:<id>#L<start>-L<end>` 引用（行号与 sha256 由服务端校验）；原始编辑区可保存正文。
- **产出图**：自动收集 front matter `outputs` 与正文 Markdown 图片；缩略图懒加载、点击灯箱看原图、置顶（决定封面）、移除、两张图左右并排对比；支持按图生成 `@node:<id>#img:<output_id>` 引用。**`.svg` 产出物**在缩略图列表、灯箱与卡片封面角标上都提供「编辑 SVG」入口，打开交互式 SVG 图件工作台。
- **协作交接（原地可编辑）**：抽屉顶部固定显示「协作交接」卡片，可直接修改 **状态**（7 状态）、**负责人**（未分配或会话列表）、`blocker_reason`（卡点原因，柔和 danger 底）与 `next_action`（下一步 / 期望动作，柔和 info 底），支持「保存交接 / 还原」。冻结节点在卡片顶部标注 **「已冻结 · 仅人类可改」**，全部字段仍可由人类编辑（冻结只约束会话侧修改；人类可在画布解锁）。保存只把实际变化的字段组成单条标准 `update_node` patch 落盘，进入撤销历史并经 SSE 同步；清空文本发送 `null`，负责人清空表示未分配。与卡片原因条、Agent `canvas_read(view="briefing")` 保持同一份结构化语义。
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

- **快捷指令预设**：分配面板指令框上方提供 4 个芯片——「执行并回填 / 质检评审 / 拆分子步骤 / 诊断阻塞」；点击默认指令或空指令时替换，非空自定义指令时追加（段落分隔），可连续点击组合。
- **发送到会话**：Host 通过 `sessionController.prompt` 把带 Ticket 的任务消息发进目标会话，Agent 用 `canvas_patch(ticket_id=...)` 修改；
- **仅插入到当前输入框**：生成消息文本插入当前会话输入框（或复制到剪贴板兜底）；
- **插入到当前对话**：把引用文本/摘要插入当前会话 composer，由人类继续编辑；
- **跳转到负责会话**：打开节点 `owner_session` 所在会话（`uiWorkspace.openSession`）。

### 2.4.1 外部 / AI 变更的「上次查看以来」标记

离开画布再回来时，人类需要一眼看出 `ops.jsonl` 里哪些是 AI 或别的会话改的：

- 面板对比前后快照，**只有不是自己这次 patch / 撤销产生的 rev** 才计入「未读」——同一会话自己的改动不会反过来提醒自己；原有 1.5 秒卡片脉冲保留，未读标记叠加在脉冲之上。
- 未读节点在卡片右上角显示一个低噪音小圆点（`title` 给出「谁 · 多久之前 · 改了什么」，如 `设计会话 · 2 分钟前 · 状态改为 进行中`），绝对定位、不引起卡片高度跳变；**远景 LOD（zoom < 56%）自动隐藏**，全局扫描时不受干扰。
- 打开节点抽屉即视为看过该节点并清除标记；`⋯` → 「最近变动」分组显示整板未读数，提供「聚焦最近变动」（复用现有淡化管线，只留未读节点与关联边）与「标记已读」（清空整板并 toast 提示）。未读 ledger 按画板持久化到 `localStorage`，重开面板/刷新后仍在。
- 这与 `canvas_read(view="proposals")` 的 `recent_decisions`、`recent_activity` 一起构成双向回声：人类看见 AI 的改动，AI 也能看见人类的处置。

### 2.5 提议、预览、告警

- **提议（Proposal）**：Agent 调用 `canvas_propose(reason, ops)` 提交待审批变更；也可由越界操作自动生成。人类可 **同意一次**、**同意并授权该范围**（自动把推导出的 scope/capability 写入 `acl.yaml` 的 `auto_grants`，后续同类修改免打扰）、**拒绝**。
- **拒绝原因回声**：点「拒绝」不再走通用确认框，而是弹出轻量原因输入框（`拒绝原因（可选）`，≤200 字，留空即无原因）。原因会写入 `proposal.decision_reason`，并连同提议 ID、结果一起通过 `notifySession` 通知发起 AI 会话；已拒绝的提议在列表里保留一行「拒绝原因 …」，方便人类回看，也让 AI 用 `canvas_read(view="proposals").recent_decisions` 读到原因、不再重复试错。
- **结构化变更清单**：每条提议可展开「变更清单」，逐条列出新增 / 删除 / 修改的节点、连线、分组、便签、产出物、正文/指令与自动化配置及关键字段的旧值 → 新值（覆盖全部 26 种 op；旧提议未记录 `ops` 时回退显示摘要提示）。快照中的 `ProposalSummary.ops` 携带原始操作，供人类审批前审阅。
- **在画布中预览提议**：点击提议卡片「在画布中预览」会在画布上高亮受影响的既有节点/连线，并用与 Ghost Preview 相同的紫色虚线幽灵标出拟新增的节点/连线/分组/便签；顶部显示预览横幅与变更计数，可一键「查看提议」或「退出预览」。预览为纯前端模拟（不校验冻结/权限/冲突，也不落盘）；存在待确认 Preview 时两者互斥。
- **预览（Preview）**：`preview_then_accept` 票据下，`canvas_patch` 不落盘，只返回文件级 before/after diff 与幽灵预览（节点/连线在画布上以虚线半透明显示）。人类点「接受并写入」才会真正写盘；拒绝则磁盘完全不变。接受前若文件或画板 rev 已变化，会返回 `PREVIEW_CONFLICT`。
- **驳回回流闭环**：审批门的「驳回」不再只是把门置为 `blocked`——卡片快捷操作、多选工具条、清单快捷操作与抽屉共用同一个**驳回弹窗**：可填写简短驳回原因（留空使用默认说明），并提示「驳回后将重新激活回退节点「X」」（来自该门的 `loop_back` 出边，可取消勾选）；确认后 `gate_decision(reject)` 把原因写入门的 `blocker_reason` 与指令区，并把**未冻结、可正常解析、非外链**的 `loop_back` 目标节点重新置为 `ready`、以驳回原因覆盖 `next_action`、追加一条带原因的返工指令，同时通过 `notifySession` 通知目标节点的负责会话（多目标去重通知，`effects.reopened_loop_back` 返回被重激活的节点）。默认 `reopen_loop_back: true`，传 `false` 只记录驳回。
- **告警**：冻结节点文件被外部进程修改时产生 `FROZEN_EXTERNAL_MODIFY` 告警，可一键「回滚文件」或忽略；`layout.json` 损坏会备份并自动重建，同时产生 `LAYOUT_CORRUPT` 告警。

### 2.6 交互式 SVG 图件工作台

节点产出物包含 `.svg` 时，可从三处进入工作台：节点卡片封面右上角的 ✎ 角标（封面是 SVG 时出现）、节点抽屉「产出图」列表里的「编辑 SVG」按钮、图片灯箱顶部的「编辑 SVG」按钮。工作台是全屏浮层（`.cc-svg-editor`，z-index 90，位于画布之上、分配弹窗/Toast 之下），直接**内联挂载解析后的 SVG DOM**（不是 `<img>` 截图）：

- **加载与安全**：`GET /asset/svg` 读取原始文本及 `hash / mtime / size`；客户端用 `DOMParser` 解析后移除 `<script>`、`<foreignObject>`、所有 `on*` 事件属性和 `javascript:` 链接再挂载；解析失败显示错误卡片与重试。源码模式保存前会再次校验并拒绝包含脚本/事件属性的内容。
- **画布**：滚轮以光标为中心缩放（15%–800%），`Space`+拖拽或鼠标中键平移，点击「适应」回正；背景可在白底 / 透明棋盘格 / 暗底间切换。
- **直接编辑**：点击任意图元（`text / tspan / rect / circle / ellipse / line / polyline / polygon / path / g`）显示高亮包围盒与属性；拖拽图元移动（`getScreenCTM().inverse()` 把屏幕位移换算为用户单位，以 `translate(...)` 增量更新 `transform`，保留原有 `scale/rotate/matrix`）；方向键 1px / `Shift+方向键` 10px 微调；`Delete`/`Backspace` 删除；双击 `<text>`/`<tspan>` 原地编辑（Enter 或失焦提交，Esc 取消）。
- **属性检查器**：文字内容、`font-size`、`font-family`、`font-weight`、`fill`、`stroke`、`stroke-width`、`opacity`、显示/隐藏、删除元素；提供颜色选择器与文本输入，留空会移除对应属性（`display` 除外）。
- **图层树**：按 SVG DOM 树展示 `g` 与图形节点（跳过 `defs/style/title/desc`），支持折叠展开、点击选中与眼睛按钮快速显隐。
- **撤销 / 重做**：工具栏按钮与 `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z`（`Ctrl+Y`），快照上限 100 步，覆盖拖拽、属性、文字、删除、源码应用等操作。
- **源码模式**：切换查看/编辑 XML；「应用到画布」前校验 XML 并清理脚本/事件属性，解析失败时停留在源码模式并显示错误，不破坏当前画布。
- **保存与并发**：点击「保存到工作区」或 `Ctrl/Cmd+S`，以读取/上次保存的 `hash` 作为 `expected_hash` 调用 `POST /asset/svg`；成功后更新哈希、清除未保存标记并触发画布刷新。若磁盘已被其他会话/进程修改，返回 `SVG_CONFLICT` 并显示冲突横幅：可「重新加载最新版本」（丢弃当前未保存修改）或「用当前内容覆盖保存」（旧版本先备份到 `.dsh-canvas/trash/svg-backups/`）；不会静默覆盖。「另存为新版本...」先探测目标是否存在，再在对话框里确认新路径（建议 `name-v2.svg` 递增），不会误覆盖已有文件。有未保存修改时关闭会弹出确认。
- **交给 AI 改**：选中图元后点「交给 AI 改」，把文件路径、CSS 路径（如 `svg > g#layer-services > text#heading`）、元素 id、≤1200 字符 SVG 片段、文字内容、节点/产出 ID 作为引用上下文（`@node:<id>#img:<output_id>`）打开分配面板，将修改请求发给目标会话；工作台保持打开，分配面板显示在其上方。
- **保存后刷新**：Host 写回后广播 SSE `invalidate`，并按 `board_id/node_id` 重新解析节点 Markdown 以更新 `outputs[].mtime`；画布封面 URL 的 `t=` 变化后自动加载新图。

接口：`GET /asset/svg?workspace=&path=&sessionId=` 返回 `{ ok, workspace, path, content, size, mtime, hash }`；`POST /asset/svg` 接收 `{ workspace, path, content, expected_hash?, board_id?, node_id?, sessionId? }`，返回 `{ ok, workspace, path, hash, size, mtime, backup? }`。错误码：`SVG_INVALID`(400)、`SVG_CONFLICT`(409)、`ASSET_FORBIDDEN`(403)、`ASSET_NOT_FOUND`(404)。

### 2.7 协作设置（权限与自动化）

顶栏 `⋯` 菜单 →「协作设置 · 权限与自动化」打开弹窗，无需手改 YAML：

- **协作权限模式**：三张单选卡片即时切换 `open`（开放协作：会话可直接写入）/ `role_based`（角色管控：按会话角色与自动授权判定）/ `strict`（严格模式：写入前需人工审批或一次性票据），当前模式高亮展示。
- **会话授权**：列出当前/近期工作区会话（标记当前与运行中会话），展示显式角色与自动授权能力；可为会话选择 `roles.yaml` 中的角色一键「授予 / 添加角色」（保留已有角色并集），或「撤销角色」（同时移除该会话绑定与匹配的自动授权）。
- **未分配节点认领策略**：开关 `allow_claim_unassigned`（`role_based` 默认开启；可显式设为 `true/false`）。开启后，普通工作区会话可对 **状态为 `ready`、`owner_session` 为空、未冻结、可正常解析** 的节点执行认领式 `update_node`：仅允许设置 `owner_session` 为自己、`status: "running"` 以及 `summary` / `next_action`（不可夹带其他字段）。认领后，**未在 `acl.yaml` 配置角色的普通会话**对 `owner_session` 为自己的未冻结节点隐式拥有 `owner:self` 范围内的 `runtime.report` 与 `content.write`：可更新正文、摘要、产出物并标记 `done` / `blocked`（填写 `blocker_reason`），无需额外配置角色；对不属于自己的节点仍然无权修改。节点或所属分组冻结仍优先返回 `FROZEN_BY_HUMAN`，`allow_claim_unassigned: false` 时认领与隐式 owner 授权同时关闭。节点非 ready/已分配/降级、或试图夹带其他字段都会按原权限规则拒绝。
- **自动授权（auto_grants）**：查看每条自动授权的会话、能力、范围、原因/时间；支持一键「清除全部自动授权」。
- **自动化规则（可视化增删）**：开关 `automation.auto_advance`（自动推进 `pending → ready / waiting_review`）；逐条查看规则表达式与通知会话并开关每条规则的 `enabled`；新增规则既可一键套用 3 个预设模板——「节点失败或被阻塞」（核心求值器只支持 `&&`，因此保存为 `status == 'failed'` 与 `status == 'blocked'` 两条）、「节点进入就绪」（`status == 'ready'`）、「审批门待审核」（`status == 'waiting_review'`）——也可选择「自定义表达式」（实时解析提示、拒绝未知状态名与自相矛盾的表达式），并从工作区会话多选中选择通知目标（默认启用、去重、上限 10 条）；每条规则支持两步确认删除。所有增删都通过 `set_automation` 写入 `BOARD.md` 的 workflow-graph 并进入 SSE/撤销链路。空规则时给出配置提示。
- 弹窗在窄侧边栏内自适应（顶层遮罩限制在插件面板内，不再溢出面板），浅/深色主题均使用统一 token；Esc / 点击遮罩 / 关闭按钮退出。

### 2.8 工作区自动简报（`BRIEFING.md`）

每次画板写入或状态变化后，宿主自动以原子写方式刷新 `<workspace>/.dsh-canvas/BRIEFING.md`（≤ ~100 行，失败不影响主操作、不触发外部修改告警）：

- 当前活跃画板（`default_board` → 首个未归档 → 首个画板）标题、ID、路径与暂停状态；
- 总进度（`done/total` 与各状态计数）、待审批提议数量，以及**各分组/阶段一行完成度**（如 `阶段进度：准备 2/2 · 开发 1/4 · 验收 0/1`，未分组节点另计）；
- **进行中** 分区：`running` 节点的标题/ID、负责会话、摘要、来源路径与可选 `next_action`，用于多会话并发时避免重复认领或撞车；
- **待人工审批 / 待评审**：收录**所有** `waiting_review` 节点（不只是审批门）——审批门标注 `审批门：<gate_mode>`，普通 `step / artifact` 等节点标注 `节点待评审（<kind>）`，并带源文件路径与 `next_action / blocker_reason / 摘要`；该集合与头部计数、`canvas_read(view="briefing").waiting_review`、顶栏「需我处理」完全一致，普通节点不会在简报里隐身；
- **阻塞与失败节点**：`blocked / failed` 节点的卡点原因、下一步与对应 `.md` 文件路径；
- **可执行下一步**：`ready` 节点的 `next_action`、负责会话与路径；
- **画布便签（人类约束）**：画布上的便签（≤5 条，正文截断 160 字）——人类贴在画布上的全局约束因此对 AI 可见，不必再靠口头转述；
- **自动流转**：`自动推进：开启/关闭 · 生效规则：N 条` + 最多 5 条启用规则（`on → 通知：…`），AI 能预判自动化会替它做什么、哪些状态会触发通知；
- **子画板联动**：`board_link` 指向的子画板中**需要关注**的条目（缺失 / 有阻塞 / 有待审批），一行 `进度：done/total · N 个阻塞 · M 个待审批`，让 AI 在父画板就能发现下游卡点；
- 其他未归档画板的一行进度摘要；
- 末尾 **AI 协作约定**（2–3 行）：先读 `canvas_read(view="briefing")` / BRIEFING.md、认领未分配 ready 节点、完成或受阻时填写 `next_action` / `blocker_reason`，无权限的结构改动改用 `canvas_propose`。

`canvas_read(view="briefing")` 返回与 `BRIEFING.md` 对齐的 `running` 数组（结构同 `ready`，含 `id / title / owner_session / summary / next_action` 等）和 `groups` 阶段进度摘要（`id / label / done / total`，按 `layout.groups` 顺序；有未分组节点时末尾附带 `id: ""`、`label: "未分组"` 一项）。

**AI 也能看见人类反馈与增量变化**：

- `recent_notes`：最近 5 条人类批注 / 评审结论（`{ ts, node_id, node_ids, author, note_kind, verdict, text }`，正文截断 ~300 字），`recent_activity` 同样合并 notes（不再 `include_notes: false`）；
- `since_rev`（可选整数参数）：传入后返回 `changes_since_rev = { since_rev, current_rev, ops_summary（rev > since_rev 的变更，最新在前，最多 50）, node_ids（涉及节点去重）, notes（该版本之后新增批注，最多 20） }`，长会话 AI 不必重读整份简报即可同步人机变更；`since_rev` 大于当前 rev 或没有变化时返回空结构而不报错，非 `briefing` 视图忽略该参数。
- `sticky_notes`（人类便签，≤10 条：`id / text / color?`，超出以 `sticky_notes_truncated` 计数）、`automation`（`auto_advance / active_rules_count / rules[{on, notify}]`，仅生效规则）与 `board_links`（仅 `missing` 或 `blocked>0` 或 `waiting_review>0` 的子画板，≤10 条，带 `done / total / paused / blocked / waiting_review`）——与 `BRIEFING.md` 的新分区一一对应。
- 邻居上下文：`node_detail` 的 `upstream` 额外带 `owner_session / blocker_reason / next_action`，`downstream` 额外带 `owner_session / gate_mode / next_action`，一次读取即可知道上下游「谁在做、卡在哪、下一步」。
- `proposals` 视图除 `pending_proposals` 外返回 `recent_decisions`（最近 10 条已决提议：`status / decision / decided_at / decided_by / decision_reason / applied_rev / session_id / reason / summary`，最新在前，跳过 pending / superseded）与 `decisions_hint`；被拒后按 `decision_reason` 修正再提交，已批准可用 `applied_rev` 作为下次 `base_rev`。

新启动的 AI 会话只需读取该文件即可发现当前活跃画板与需要人工介入的节点，无需人工提醒。


### 2.9 深色模式（低眩光分层）

深色主题按 Linear / Obsidian Dark 的思路重建为**五阶表面阶梯**，全部走同一份 `light-dark()` token（`app.css` 顶部），浮层永远不会比卡片更暗：

| 层级 | 用途 | 深色值 |
|---|---|---|
| L0 | 画布底 + 点阵 | `#0c1017` / 点阵 `#222a38` |
| L1 | 面板 / 侧栏 / 顶栏 | `#10151e`，导轨 `#141a24` |
| L2 | 节点卡片 | `#181f2c`，边框 `rgba(255,255,255,0.105)`（悬停 `0.19`），顶部 1px 微高光 |
| L3 | 抽屉 / 弹窗 / 菜单 / 连线标签 | `rgba(27,34,48,0.88)` → `rgba(30,38,53,0.96)`，`1px rgba(255,255,255,0.13)` 轮廓 |

- **对比度**：次要文字 `--cc-text-3` 深色提升到 `#8a97ae`（卡片上 5.6:1，满足 AA）；危险实心按钮改用 `--cc-danger-solid`（深色 `#cc3d48`，白字 4.85:1）与 `--cc-on-danger`，悬停不再叠加黑色；类型徽章 `--cc-kind-*` 全部接入 `light-dark()`，深色更通透；宿主顶栏按钮的回退值也改为主题 token。
- **便签**：四色由 `light-dark()` 直接表达，深色是「深色着染纸 + 柔和亮字 + 微亮描边」（暖黄 `#2b2414/#f2df9b`、薄荷 `#132920/#b7e7ce`、浅粉 `#2e1822/#f3c5d4`、浅蓝 `#15243a/#c2d8f8`），不再有刺眼白底；小地图便签代表色同步为 `#c9a45e`。
- **大图可读性**：分组泳道深色着染 7%、边框混合 28%；连线标签默认用 92% 的 L3 浮层底 + `--cc-text-2`，悬停提亮到 `--cc-text`；筛选淡化深色 0.32、依赖链 0.34、边 0.26、标签 0.34，非焦点节点不「黑成一片」。
- **透明图件保护**：深色下卡片封面与画廊缩略图垫一层 `#e9edf4` 中性浅底 + 1px 内描边，黑线透明 SVG 不再隐身；图片整体 `brightness(0.94)`，悬停恢复 `1`。
- 浅色模式保持原有观感；非颜色类暗色参数（淡化透明度、图片亮度）集中在暗色激活块里以 CSS 变量覆盖。

### 2.10 渲染性能与高频跟手

这一轮的优化都做在“热路径”上，协议与 Markdown 完全没有变化：

- **单击不再重建整张图**：`flow.ts` 只负责“基础图元”（图结构、筛选、缩略图），选中高亮 / 依赖链暗化 / SSE 脉冲改由 `flow-decorate.ts` 的装饰器按 id 浅更新——没变的 `CardNode` / `GroupNode` / `StickyNode` / `CanvasEdge` 保持引用稳定，`React.memo` 不被击穿（引用稳定性由 `tests/web-ui/stage10-canvas-perf.test.ts` 锁定）。100 节点 / 150 边实测：点击到绘制完成 P95 **51.8ms → 28.0ms（−46%）**，拖拽帧间隔 P95 **33.3ms → 16.8ms（−50%）**，缩放/平移 P95 **33.3ms → 16.8ms（−50%）**、FPS 稳定 59.9。
- **按需渲染只在真正的大图上开**：`onlyRenderVisibleElements` 阈值设为 **150 节点**。100 节点的画板保持全量挂载，平移/拖拽帧间隔稳定在 16.7ms 中位；超过 150 节点才启用窗口化，避免大图 DOM 爆炸。
- **拖拽每帧 O(N)**：起手时一次性构建 `Map<rfId, node>`、父组与分组成员包围盒索引；对齐辅助线搬到独立 `CanvasGuides` 渲染层（`GuidesStore` + `useSyncExternalStore`），拖动时不再触发画板整体重渲染。
- **微调防抖合并**：方向键移动在本地立即生效，250ms 内的连续按键合并成 **1 个 rev / 1 条 Undo**（一次长按不再刷出十几条历史）。
- **乐观更新 + 失败回滚**：状态、标题、负责人、阻止原因、分组收起、拖拽落位等单步编辑先在本地快照生效，服务端冲突或报错时自动回滚并提示，消除 60–150ms 的“点了没反应”感。
- **边端点可重连**：拖已有连线端点到新节点即改接，保留原 `label` / `edge_type` / `condition`，走普通 patch，`Ctrl/Cmd+Z` 可撤销。
- **触控板模式**：底坞 `[data-pan-mode]` 按钮一键切换「滚轮缩放 / 触控板（双指平移 + 捏合或 Ctrl+滚轮缩放）」，偏好保存在 `localStorage['dsh.weaveflow.panMode']`，480px 窄侧栏同样可用。

完整基线/重构后对比见 [`docs/e2e-report.md`](docs/e2e-report.md) §14（含点击→绘制 P95、拖拽帧间隔 P95、缩放/平移 FPS、DOM 变更数与功能断言）。

### 2.11 协同回看：待办条与命令面板

- **「协同待办 / 回放条」**：当前画板存在未读 AI 变更、待决提议、待审批门或阻塞/异常时，画布上方出现一条可折叠的低噪音引导条（条目 ≤3 时默认展开；超过 3 条首次默认折叠成一行 34px，只保留计数与「上一处 / 下一处」，避免在 480px 侧栏里吃掉画布；展开/收起按画板记忆）。汇总计数形如 `🔔 4 处待回看 · 未读 1 · 提议 1 · 预览 1 · 待审 1`，支持 `‹ 上一处 / 下一处 ›` 逐条定位；定位到节点后可就地：
  - 未读：标为已读并聚焦；
  - 提议：打开提议面板审阅；
  - 预览（`preview_then_accept` 待接受）：直接打开预览审阅面板，接受后才写盘；
  - 审批门：直接「通过 / 驳回」，驳回原因走同一个 `GateRejectModal` 与 `gate_decision` op，因此 `BRIEFING.md`、`canvas_read(view="briefing")` 和负责会话的通知完全一致；
  - 异常：跳到节点看 `blocker_reason` 与下一步。
  全部处理完可点「全部已读」。操作按钮都有稳定 data 属性（`[data-cc-catchup]`、`.cc-catchup-row[data-kind]`、`[data-catchup-nav]`、`[data-catchup-gate]`），方便自动化验收。
- **命令面板（⌘/Ctrl+K）**：模糊搜索节点 / 便签（标题、标签、ID、负责人），并直接执行画板切换、视角切换（前沿 / 阻塞 / 待审批 / 未读变更 / AI 运行中）、画布↔清单、新建节点、自动整理、导出 JSON Canvas；`Esc` 关闭、`↑/↓` 选择、`Enter` 执行。原 `/` 快速定位与「⋯ 菜单 → 快速定位」保留。
- **AI 侧口径不变**：人类在回放条上做的通过/驳回、批注、状态流转仍然只通过标准 `canvas_patch` / `canvas_note_append` 落盘，因此 `BOARD.md`、`ops.jsonl`、`BRIEFING.md` 与 AI 工具读取结果一致，不存在“只存在浏览器里的状态”。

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
│  ├─ BRIEFING.md             # 自动生成的工作区简报（活跃画板/进度/待审批/阻塞与路径）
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
blocker_reason: ""           # 可选：卡点原因（blocked/failed/waiting_review 时优先呈现）
next_action: ""              # 可选：下一步 / 期望人工决策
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

- `blocker_reason` / `next_action` 为可选结构化交接字段：可通过 `canvas_patch` 的 `add_node` / `update_node` 写入或置空（null），并在卡片原因条、`NodeDrawer` 协作交接区、`canvas_read(view="briefing")` 与 `BRIEFING.md` 中统一呈现；空值序列化为 YAML `null` 且语义等价于缺失。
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
| `canvas_read` | 分层读取：`briefing`（态势简报：进度、`groups` 阶段进度摘要 `id/label/done/total`、`sticky_notes` 人类便签（≤10 条，id/text/color）、`automation` 自动流转（auto_advance / active_rules_count / rules 的 on+notify）、`board_links` 需关注的子画板（missing 或 blocked>0 或 waiting_review>0）、可执行 ready 节点及 owner_session、`running` 进行中节点（结构同 ready，含 owner_session/summary/next_action）、阻塞/失败原因、`blocker_reason` / `next_action` 结构化交接字段、待审批门与待评审节点（`waiting_review` 全部节点，gate 带 `gate_mode`、其它节点带 `kind`）、待处理提议/预览计数、最近 10 条动态与最近 5 条人类/AI 批注 `recent_notes`；可选 `since_rev` 返回 `changes_since_rev`（增量 ops 摘要、涉及节点、新批注））、`summary`（拓扑+节点摘要+分组完成度+便签正文）、`subgraph`（节点邻域）、`node_detail`（正文/front matter/批注/产出元数据 + 默认附带 `upstream` / `downstream` 直接上下游精简上下文）、`layout`（坐标/分组/便签），`proposals`（待审提议与预览 + `recent_decisions` 最近已决提议与 `decisions_hint`） | `view`（必填）、`board_id`、`node_id`、`depth`、`include_neighbors`（仅 node_detail；默认 `true`，显式 `false` 可精简输出）、`include_notes`（仅 briefing；默认 `true`）、`since_rev`（仅 briefing；返回该 rev 之后的增量，窗口滚过锚点时带 `truncated=true` 与 `hint`） |
| `canvas_create_board` | 创建项目工作流画板：`template=pipeline` 或直接传 `groups / nodes / edges` 一次建板并默认分组复合排版；工作区尚无画板时任何会话可直接创建，已有画板时需 `topology.write`（否则提示改用 `canvas_propose` 或请人类创建） | `title`、`id`、`template`、`groups`、`nodes`、`edges`、`auto_layout` |
| `canvas_patch` | 声明式修改（节点/正文/边/布局/状态/产出/审批门/分组/便签/自动化）。`ops` 暴露**紧凑 schema**：`op` 的 22 项枚举 + 一段按 op 列出的必填字段速查（与 `canvas_propose` 共用同一份对象，序列化体积从 22.7 KB 降到 4.2 KB、约 −82%），完整字段校验在服务端 `op-specs.ts` 中执行，结构不合法仍返回 `INVALID_OP` 与 `op_index / expected_fields / field_hints / hint`；`gate_decision` 支持 `comment` 与 `reopen_loop_back`；支持 `auto_layout=true` 在同一提交内自动排版（带 `ticket_id` 时不可用）。若因缺少写入权限被拒（`FORBIDDEN` 且涉及 write 能力），返回保留原错误并附带 `hint` 与 `fallback: { tool: "canvas_propose", arguments: { board_id, reason, ops, base_rev? } }`，可直接将 `arguments` 传给 `canvas_propose`；冻结/仅 admin/仅人类操作/非权限错误不附加。返回 `PatchResult`；带 `base_rev` 的写入遇到 `CONFLICT` 时保留原 `error`，并附 `changes_since_rev`（冲突期间的新增变更摘要）与 `hint`（当前 rev / 传入 base_rev / 变更条数，提示可直接以新 `base_rev` 重试或先 `canvas_read(view="briefing")` 复核），可一次自纠 | `ops`（必填）、`board_id`、`base_rev`、`ticket_id`、`auto_layout` |
| `canvas_auto_layout` | 对整板执行分组复合 ELK 排版（组内布局 → 分组包围盒 → 组间排列），返回 `PatchResult` 与 `layout_check`（重叠/越界/交叉边/悬空边） | `board_id`、`direction`（RIGHT/DOWN）、`base_rev` |
| `canvas_propose` | 提交待人类审批的提议（任意只读会话可用）；同样校验 `ops` 结构与字段提示 | `reason`、`ops`（必填）、`board_id`、`requested_scope`、`base_rev` |
| `canvas_note_append` | 追加侧车批注/评审结论（`review.write` 权限用于 review/qc 或带 verdict） | `node_id`、`text`（必填）、`board_id`、`kind`、`verdict`、`data` |
| `canvas_layout_check` | 纯计算几何体检：重叠节点对、越出分组、交叉边、悬空边、建议坐标 | `board_id`、`include_suggestions` |

### 4.1 `CanvasOp` 一览

- **节点**：`add_node`、`remove_node`（内部节点默认删除文件；外部文件仅解除关联）、`update_node`（title/status/summary/tags/owner_session/owner_role/blocker_reason/next_action/kind/source/gate_mode/target_board）、`update_node_body`、`replace_node_lines`、`relink_source`
- **连线**：`add_edge`、`update_edge`、`remove_edge`
- **画板**：`set_board_title`、`set_paused`、`set_automation`
- **布局**：`set_node_layout`、`set_layout`（节点/分组/便签/视口批量）、`add_group`、`update_group`、`remove_group`、`add_sticky`、`update_sticky`、`remove_sticky`、`set_frozen`
- **内容**：`attach_artifact`、`detach_artifact`、`pin_artifact`、`append_directive`、`gate_decision`

`ops` 串行应用、整体校验；任一操作失败则整批不落盘。权限不足、冻结、恶意路径、行号越界等都会返回明确错误码（见 §7）。`set_frozen` 为人类专用，已从 Agent 工具 schema 中移除，Agent 传入会收到明确禁止提示；`canvas_patch` / `canvas_propose` 的 `ops` 共享同一个紧凑 schema 对象（`op` 枚举 + 字段速查），完整校验、`expected_fields` 与 `INVALID_OP` 自纠提示由 `packages/host/src/op-specs.ts` 在服务端执行。

标准协作闭环：`canvas_list_boards` → `canvas_read(view="briefing" | "summary")` 看态势/拓扑（briefing 含进行中节点与分组进度）→ 改动前 `node_detail` 一次读齐目标+上下游（默认 `include_neighbors: true`：upstream 含前置产出/最新评审结论/入边条件，downstream 含后继类型/状态/出边条件）→ `canvas_patch` 更新状态/摘要/产出（或 `canvas_note_append` 追加评审结论）→ 批量结构改动后可 `canvas_auto_layout` 整理 → `canvas_layout_check` 复核；无权改动结构时用 `canvas_propose` 提交待审提议（`FORBIDDEN` 的 `fallback.arguments` 可直接复用）；工作区尚无画板用 `canvas_create_board` 起步。

**认领未分配节点**：`role_based` 默认允许（可由 `allow_claim_unassigned` 显式开关）。会话对 `ready` 且 `owner_session` 为空、未冻结、未降级的节点提交 `canvas_patch([{ op: "update_node", node_id, patch: { owner_session: "<自己>", status: "running", summary?: "…", next_action?: "…" } }])` 即可认领；仅限这些字段，成功后按 `owner:self` 继续推进。

### 4.2 权限映射（摘要）

| 操作 | 能力 | 说明 |
|---|---|---|
| `add_node` / `remove_node` / 边操作 / `set_board_title` / `set_automation` / `relink_source` / `canvas_create_board` | `topology.write` | 结构变更（工作区尚无画板时建板免授权；已有画板时需 `topology.write`） |
| `canvas_auto_layout` / `canvas_patch(auto_layout=true)` | `layout.write` | 自动排版整板；带 Ticket 时不可用 |
| 正文、标题、摘要、标签、负责人、产出挂载/置顶/移除、指令 | `content.write` | 节点内容 |
| `status` 更新 | `runtime.write` 或 `runtime.report` | `runtime.report` 只对 `owner:self` 节点生效 |
| 认领未分配 ready 节点 | 策略 `allow_claim_unassigned` | 仅 `update_node`，字段限于 `owner_session=自己`、`status=running`、`summary`、`next_action`；冻结/已分配/非 ready/降级节点拒绝；`role_based` 默认允许 |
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
- **驳回回流**：`gate_decision(decision="reject")` 会把驳回原因写入审批门的 `blocker_reason`（`comment` 为空时用默认文案），并把所有 `loop_back` 目标（未冻结、可解析、非外部 `.md`）重新置为 `ready`、原因同步进 `next_action` 与指令块，随后向各目标负责人发送一次通知，`PatchResult.effects.reopened_loop_back` 返回被重新激活的节点 id；`reopen_loop_back: false` 可只记录驳回、不回流。通过（`approve`）不触发回流。
- **回程闭环**：被驳回的审批门保持 `blocked`；当它的所有 `loop_back` 目标重新变为 `done`（且普通入边仍满足、门未冻结）时，自动推进会在下一次变更后把门改回 `waiting_review`、清空旧的 `blocker_reason`（历史留在指令块）并重新通知审批人；返工尚未完成（目标仍为 `ready` / `running`）或门没有任何 `loop_back` 边时不会误触发。`paused: true` 可暂停该行为。
- **规则**：`automation.rules[].on` 支持 `status == 'failed'`、`status != 'done'`，可用 `&&` 组合；命中且状态新进入时向 `notify` 里的会话发送消息（同一状态不重复轰炸，状态变化后可再次触发）。规则可设 `enabled: false` 暂停（不参与匹配、不保留通知状态，重新启用后会重新评估）；`automation.auto_advance` 与规则均可在「协作设置」弹窗或通过 `set_automation` 修改。每次写入/状态变更后自动刷新 `.dsh-canvas/BRIEFING.md` 工作区简报。
- **认领**：`allow_claim_unassigned` 允许普通会话认领未分配的 `ready` 节点（见 §2.7 / §4）；认领本身是一次受权限校验的 `update_node`，不会绕过冻结、`base_rev` 或格式校验。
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
| `INVALID_REQUEST` / `INVALID_OP` / `INVALID_OPS` / `INVALID_PATH` | 参数/操作/路径非法；`INVALID_OP` 的 `error.details` 含 `op_index / expected_fields / field_hints` 供 Agent 自纠 |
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
- **导出 JSON Canvas**：`WorkspaceStoreOptions.exportJsonCanvas`（默认 true；落盘导出到 `workflows/<id>/<id>.canvas`，便于外部工具读取）。人类还可随时在 `⋯` → 「导出 JSON Canvas (.canvas)」按需下载（`GET /board/export?format=jsoncanvas`，只读、不提升 rev，文件名 `<标题>-<id>.canvas`），流程成果可直接导入 Obsidian / JSON Canvas 兼容工具。
- **角色模板**：首次加载工作区时若 `.dsh-canvas/roles.yaml` 不存在，会写入内置的 5 个角色（pipeline_controller / layout_artist / qc_reviewer / worker / observer）；之后完全以文件为准。

---

## 10. 安全与健壮性

- **路径/资产代理**：`GET /api/plugins/dsh-weaveflow/asset?workspace=<key>&path=<rel>&t=<mtime>` 只接受已知工作区，`realpath` 后必须位于工作区内（或配置的只读根）；拒绝 `..`、绝对路径、符号链接逃逸；扩展名白名单 `png/jpg/jpeg/webp/gif/svg`；SVG 额外返回 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`；不返回目录或非图片文件。所有修改类路径同样做工作区内校验，内部文件（`.dsh-canvas/`）不能通过 `ops` 写入。
- **SVG 工作台读写**：`GET/POST /api/plugins/dsh-weaveflow/asset/svg` 仅接受工作区真实根内的相对 `.svg` 路径（拒绝绝对路径、`..`、反斜杠、符号链接逃逸与工作区外只读素材根）；POST 在写盘前做内容校验（基本 XML 良构、单一 `<svg>` 根、禁止 `<script>`、内联 `on*` 事件属性、`javascript:` 链接、`<!ENTITY>` 实体声明，上限 3 MiB），校验失败返回 `SVG_INVALID` 且不落盘。`expected_hash` 不匹配返回 `409 SVG_CONFLICT`（附当前 hash/size/mtime），不覆盖也不备份；有 hash 校验的旧文件先快照到 `.dsh-canvas/trash/svg-backups/` 再以同目录临时文件 + fsync + rename 原子写回；写回后广播 SSE `invalidate` 并刷新节点产出 `mtime`。
- **动态流读取**：`GET /activity?workspace=&board=&sessionId=&limit=` 只读，复用工作区解析与权限校验，合并 `ops.jsonl` 与 `notes.jsonl` 的最新摘要（仅节点 id/标题/变更摘要/actor/ts，不返回 `before/after` 文件内容或完整正文），limit 默认 30、限制 1..100；仅富化同一工作区内会话的标题。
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
- **SVG 工作台边界**：支持直接编辑常见图元（`text/tspan/rect/circle/ellipse/line/polyline/polygon/path/g`）的文本、位置（`translate` 增量，保留既有旋转/缩放/矩阵）、字体/颜色/描边/透明度/显隐，以及图层树、撤销/重做、源码模式、另存新版本与保存冲突处理；不提供图形化缩放手柄、`<defs>`/滤镜/渐变节点编辑器或嵌入图片替换。SVG 文件作为 `@node:<id>#img:<output_id>` 引用发给 AI 时，因视觉输入仅支持 `png/jpg/webp/gif`，实际随消息附带的图片会被跳过，但文件路径、CSS 选择器和 SVG 片段会以指令文本完整下发。

---

## 12. 开发与测试

```bash
pnpm test:core             # 核心纯模块测试（md-codec、schema、permissions、tickets、layout、layout-check、store）
pnpm test:integration      # Host 路由/工具/监听器/资产与 SVG 接口的假 ctx 集成测试
pnpm test                  # 全部 vitest（当前 46 个文件 / 729 个测试）
pnpm exec tsc -p tsconfig.json --noEmit   # TypeScript 类型检查
pnpm build                 # scripts/build.mjs：打包 Host ESM 与 Client bundle
node scripts/build-styles.mjs # 由 XYFlow 基础样式 + app.css + styles/*.css 模块生成 packages/web-ui/src/styles.ts
pnpm test:coverage         # 核心行覆盖率（v8）
node scripts/e2e.mjs       # 真实 DSH Web E2E（需要已安装插件、运行中的 3080 服务与 Chrome；见脚本头部说明）
```

目录结构：

```
packages/core/   纯 TypeScript 核心（无 DSH/React/DOM 依赖）：协议类型、Markdown 编解码、权限、Ticket、布局、
                 自动化引擎（automation.ts：规则评估 / 就绪推进 / 审批门路由 / 通知去重，planAutomation 纯函数）、WorkspaceStore
packages/host/   DSH Host 插件：Cordis 入口、DSH API 适配层、HTTP RPC/SSE/资产代理、Agent 工具、
                 工具 op 规格与精简 schema（op-specs.ts）、strict pre-execute 拦截、文件监听
packages/web-ui/ 浏览器 Client：React Flow 画布、节点/连线、分组路由与排布、抽屉、分配面板、提议/预览/告警、
                 交互式 SVG 工作台（SvgEditorModal / svg-edit）、当前前沿筛选与清单内联操作（list-actions）、
                 审批门驳回回流弹层（gate-reject）、AI 建板提示词（board-ai）、自动化规则编辑器
                 （AutomationRulesEditor / automation-presets）、DSH 槽位注册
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
2. 用底部悬浮工具坞切换选择(V)/抓手(H)（`Space` 临时平移）；双击或右键空白处新建节点，`N`/`G`/`S` 快速新建步骤/分组/便签，或通过右键菜单「链接已有 .md」把文档挂进来；拖拽卡片进出分组、从四向连接桩拖到节点或空白处连线；选中后底坞「整理」按分组做 ELK 复合排版；双击卡片看详情，双击标题/连线标签/便签正文原地编辑。
3. 选中一个节点 → 工具条点「@引用让 AI 改」→ 选目标会话、写指令 → 选择「先预览再写入」→ 发送。
4. 目标会话收到带 Ticket 的任务后调用 `canvas_patch`；画布出现待确认预览（幽灵节点 + 文件 diff）。
5. 在「预览」面板点「接受并写入」——节点 `.md`、`BOARD.md`、`layout.json` 一起原子落盘，所有打开该工作区的会话在 1 秒内看到更新。
6. 试试把节点设为「冻结」，再让 Agent 修改它：会收到 `FROZEN_BY_HUMAN`；试试把 `acl.yaml` 的 `mode` 改成 `strict`，Agent 直接编辑冻结 `.md` 会被 `tools/pre-execute` 拒绝。

---

## 14. 许可与贡献

- 许可证：[MIT](LICENSE)。
- 问题与建议：[GitHub Issues](https://github.com/alei37/dsh-weaveflow/issues)。
- 欢迎提交 Pull Request；改动前请先读 [`docs/dsh_03_api_probe.md`](docs/dsh_03_api_probe.md) 与 [`docs/INTERNAL_API.md`](docs/INTERNAL_API.md)，并确保 `pnpm check` 与 `pnpm verify` 通过。涉及 Host/Client 接口的修改请同步更新文档与测试。
