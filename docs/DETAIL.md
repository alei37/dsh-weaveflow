# 织流 WeaveFlow（dsh-weaveflow）

**多会话协作工作流画布**：把工作区里的 Markdown 流程实时映射成一张可拖拽、可审批、可让 AI 精准改局部的多画板画布。多个会话像经纬线一样，在同一张画布上被织成一条可追踪的工作流。


## 亮点

- **画板即工作区文件**：拓扑/状态写在 `BOARD.md` 与节点 `.md`，几何只存在 `layout.json`，图片不内嵌 base64；所有内容可 Git 管理，多个独立会话天然共享同一份事实。
- **多画板 + 子画板**：一个工作区可有任意画板；`board_link` 节点聚合子画板 `done/total` 进度，一键切换。
- **FigJam 风格白板体验**：紧凑顶栏（≤44px）收纳画板切换、总进度、阶段胶囊、状态/告警筛选、快速定位（Ctrl/Cmd+K 或 /）、动态流、视角与待办入口，底部悬浮工具坞统一选择/抓手/新建/整理/缩放；卡片只留类型、标题、状态与封面，次要信息收进悬停浮层；便签使用柔和实色底。四向连接桩 + 回退边绕行、拖入/拖出分组与分组自动撑大、ELK 分组复合排版、V/H/空格平移、Delete/方向键/Ctrl+D、双击空白建节点，接近现代白板的手感。
- **交互式 SVG 图件工作台**：`.svg` 产出物可从卡片封面角标、抽屉画廊或灯箱一键打开工作台，在页面内直接点选/拖拽图元、编辑文字与样式、管理图层、撤销重做、切换源码、另存新版本，并在保存时做乐观并发校验与自动备份；可把选中的图元（id、CSS 路径、SVG 片段）连同文件与节点信息交给 AI 修改。
- **人机协同临场感**：顶栏「动态」浮层合并展示人类 / AI 会话 / 自动化的最近变更与批注，点击定位并脉冲；运行中节点呼吸状态点、SSE 外部更新脉冲描边；卡片状态胶囊原地切换 7 状态、审批门卡片快捷通过/驳回、负责人/产出/告警极简微徽章（远景 LOD 自动隐藏）；分配面板提供 4 个快捷指令预设。审批门驳回可填写简短原因并选择是否重新激活回退节点：驳回写入 `blocker_reason`，`loop_back` 目标自动回到 ready、原因同步为 `next_action` 并通知负责人，卡片底部直接显示「下一步」一行提示。
- **一眼锁定当前前沿**：⋯ 菜单与「需我处理」浮层都可一键切到「当前前沿」筛选，只高亮 ready / 进行中 / 待评审 / 阻塞失败节点及其直接上游连线，已完成与远期待开始节点平滑变暗；待人工审批与待评审节点在 BRIEFING.md、`canvas_read(view="briefing")` 与顶栏角标三处口径一致。
- **窄屏减噪与一眼读流程**：≤44px 顶栏常驻仅 4 项（画板切换+进度、画布/清单、需我处理聚合角标、⋯ 菜单）；视角透镜、筛选、阶段跳转、撤销/重做、快捷定位、动态与连接状态收进「⋯」弹出菜单，在 DSH 400–650px 右侧边栏（480px 实测）单行不溢出；分组标题带 01/02 阶段序号与 2px 进度条；选中节点显示依赖链聚焦提示条（如「聚焦依赖链：1 上游 · 3 下游 · Esc 退出」）。
- **大规模也跟手**：图结构构建与「选中/依赖高亮/脉冲」瞬时态解耦，单击一个节点不再重建整张图，未变节点保持引用稳定（`React.memo` 不击穿）；拖拽热路径在起手时一次性建索引，每帧 O(N)；对齐辅助线移到独立渲染层，拖动时不再整板重渲染；方向键微调本地立即跟手、250ms 合并成 1 个 rev；状态/标题/分组/落位等高频编辑先本地乐观更新，失败自动回滚。100 节点 / 150 边实测：点击→绘制 P95 51.8ms → 28.0ms（−46%），拖拽/缩放/平移帧间隔 P95 33.3ms → 16.8ms（−50%）、FPS 59.9；超过 150 节点才启用按需渲染，避免 100 节点画板在平移时出现挂载尖峰。
- **离开几轮，10 秒验收完 AI 产出**：统一的「协同待办 / 回放条」把未读 AI 变更、待决提议、**待接受预览**、待审批门与阻塞异常汇总成一条可折叠引导条，支持「上一处 / 下一处」逐条定位，并可就地通过/驳回（驳回原因走同一 `gate_decision`，回写到 `BRIEFING.md`、`canvas_read` 与会话通知；待接受预览直接打开审阅面板，与简报里的「待接受预览：N 条」同源）；`⌘/Ctrl+K` 命令面板可模糊跳节点、切画板、切「前沿 / 阻塞 / 待审批 / 未读变更 / AI 运行中」视角、切换画布/清单、新建节点或一键整理。
- **视觉与现代白板手感**：统一浅/深色设计 token；卡片正面直接展示摘要与 1 行语义卡点/待审原因，`step / gate / artifact / board_link` 四类形态分化，审批门快捷操作固定在底部操作槽，产出物为全宽封面作品卡；纯悬停延迟浮层不遮挡操作；选中节点高亮上下游依赖链并淡化无关节点/连线；分组轻色染 + 阶段胶囊头；顶栏支持「画布 / 清单」双视图（共享筛选与搜索）与窄容器筛选 Popover。
- **权限与自动化可视化**：顶栏菜单「协作设置」弹窗直接切换 `open / role_based / strict`、为近期会话授予/撤销角色、查看/清除 `auto_grants`、开关 `auto_advance`；自动化规则支持「快捷添加」预设（节点失败、节点被阻塞、节点就绪、审批门待审核）、自定义 `status == 'x'` 表达式（`&&` 组合、实时解析提示）、指定通知会话与逐条启停/删除，无需手改 YAML；修改即时落盘并通过 SSE 同步。
- **结构化交接与工作区简报**：节点 front matter 支持 `blocker_reason` / `next_action`，在卡片、抽屉（可直接原地编辑状态/负责人/卡点/下一步）、Agent briefing 与 `.dsh-canvas/BRIEFING.md` 中统一呈现；briefing 含各分组阶段进度（`groups: id/label/done/total`）、进行中任务（`running` 数组）与 `BRIEFING.md` 的「进行中」分区对齐、待人工审批、阻塞/失败节点与 AI 协作约定，`node_detail` 默认一次返回上下游精简上下文（前置产出/最新评审结论/边条件）；`allow_claim_unassigned` 让普通会话低摩擦认领未分配 ready 节点，未在 `acl.yaml` 配置角色的会话在认领后对自有未冻结节点隐式获得 `owner:self` 的 `runtime.report` / `content.write`（可更新正文、产出并标记 done/blocked，仍不能改他人节点，冻结优先，`allow_claim_unassigned: false` 时关闭），权限不足的 patch 返回可复用的 `canvas_propose` fallback；冻结节点在人类交接卡中仍可编辑，并在顶部标注「已冻结 · 仅人类可改」。
- **透明审批**：提议卡片可展开逐条人类可读的结构化变更清单（覆盖全部 op 与字段旧→新），并可在画布中一键预览——高亮受影响既有节点/连线，紫色虚线幽灵标出新增节点/连线/分组/便签。
- **给 AI 的精确手术刀**：节点、行范围、区域/分组、连线、产出图 5 种引用粒度，选中后「让 AI 改」签发一次性 Ticket，越界修改自动转成待审批提议；`preview_then_accept` 模式下先看文件 diff 和幽灵预览，再接受写入。
- **人类控制权最高**：冻结节点/分组对 Agent 永远不可改；人工审批门只能人类放行；`strict` 模式还能在 Agent 直接 `write/edit/apply_patch` 冻结 `.md` 时拦截。
- **容错不白屏**：坏 YAML 只降级单节点并标出行号；坏图块保留上一份有效画布；坏布局自动备份重排；缺文件/缺图片有明确占位；冻结文件被外部改动有告警与一键回滚。
- **纯 HTTP 局域网可用**：不依赖 `crypto.randomUUID`/`crypto.subtle`；SSE 实时同步，多会话同一画板 1 秒内可见。
- **Agent 工具齐备**：8 个 `canvas_*` 工具——`canvas_list_boards`、`canvas_read(briefing/summary/...)`、`canvas_create_board`、`canvas_patch`、`canvas_auto_layout`、`canvas_propose`、`canvas_note_append`、`canvas_layout_check`；22 种高频 ops 采用紧凑 schema（`op` 枚举 + 一行字段速查 + 按 op 的 `expected_fields`/`field_hints` 自纠提示，`canvas_patch`/`canvas_propose` 共享同一对象，参数字符数比逐 op `oneOf` 下降约 82%），briefing 节点暴露 `blocker_reason` / `next_action`，输出紧凑 JSON，不灌整篇 Markdown 或 base64。

## 怎么用

1. 在任意工作区打开会话 → 顶部工具栏点「画布」→ 新建画板（空白 / 演示流水线 / 链接已有 `.md` / 让 AI 生成初始工作流；AI 模式会把结构化提示词插入当前会话，由会话调用 `canvas_create_board` 一次建板并自动排版；链接已有 `.md` 时原文件不会被改写）。空白新会话没有会话头部工具区，此时点右侧栏的「织流 · 协作画布」引导卡片即可打开同一个画布标签页。
2. 用底部悬浮工具坞切换选择(V)/抓手(H)，`Space` 临时平移；拖拽卡片进出分组、从四向连接桩拖到另一节点或空白处连线；双击或右键空白处新建节点，`N`/`G`/`S` 快速新建；单击选中，双击卡片看详情，双击标题/连线标签/便签正文原地编辑；底坞「整理」执行分组复合 ELK 排布。
3. 选中节点/行/区域/连线/图片 → 「@引用让 AI 改」→ 选目标会话、写指令 → 选择直接写入或先预览再写入 → 发送。
4. 目标会话用 `canvas_patch(ticket_id=...)` 按范围修改；你在画布上审批提议/预览，或对冻结文件进行保护。
5. 给节点设置 `owner_session` + 在 `.dsh-canvas/acl.yaml` 分配角色（默认 `worker` 可改自己的节点），或把 `mode` 设为 `open` 在信任环境放开协作。

## 典型场景

- **多 Agent 流水线**：规划会话 → 执行会话 → QC 会话，各自负责自己的节点；人类只在画布上拖拽、审批、看进展。
- **研究/写作流程**：把 `docs/` 里已有的方案、提纲、草稿直接挂成节点；QC 会话追加评审批注；冻结定稿节点防止误改。
- **带视觉产出的流程**：节点正文或 front matter 声明图片，画布自动抓取为画廊，支持灯箱与左右对比；让视觉模型改图时可按 `@node:id#img:output` 精确引用。

## 数据在哪里

```
<workspace>/.dsh-canvas/{index.yaml,roles.yaml,tickets.json,proposals.json,alerts.json,trash/}
<workspace>/workflows/<board_id>/{BOARD.md,layout.json,acl.yaml,ops.jsonl,<id>.canvas,nodes/*.md,nodes/*.notes.jsonl}
```

- 卸载插件不会删除这些数据；重新安装后所有画板、票据、提议、告警、撤销历史原样恢复。
- 默认自动导出 JSON Canvas 1.0 到 `workflows/<id>/<id>.canvas`，方便其他工具复用。

## 权限速查

| 能力 | 典型角色 | 说明 |
|---|---|---|
| `read` / `propose` | 所有会话 | 读画布、提交待审批提议 |
| `topology.write` | `pipeline_controller` | 增删节点/边、改标题、自动化 |
| `content.write` | `worker`（`owner:self`）、`pipeline_controller` | 改摘要/正文/标签/负责人/产出 |
| `layout.write` | `layout_artist`、`worker`（`owner:self`） | 拖拽、缩放、分组、便签 |
| `runtime.report` | `worker`（`owner:self`） | 只更新自己负责节点的状态 |
| `runtime.write` | `pipeline_controller` | 改任意状态、暂停/恢复、自动化 |
| `review.write` | `qc_reviewer` | 追加评审结论；放行非人工审批门 |
| `admin` | 仅人类 | 冻结/解冻；Agent 永远不可获得 |
| Ticket | 由人类分配面板签发 | 一次性、范围锁定、可预览、可过期/撤销 |

`acl.yaml` 里的 `auto_grants` 可由「同意并授权」提议自动追加；`roles.yaml` 可在工作区内自由增删角色，无需改代码。

## 安全与边界

- 资产代理只读取已知工作区内的图片（realpath containment + 扩展名白名单）；SVG 带 `CSP: sandbox` 与 `nosniff`。
- 写入走每工作区串行队列 + 原子写 + `base_rev` CAS；冲突返回 `CONFLICT`/`PREVIEW_CONFLICT`，不静默覆盖。
- SVG 工作台通过 `/asset/svg` 读写：限制工作区内 `.svg` 路径，拒绝 `<script>`、`on*` 事件属性、`javascript:` 与实体声明；保存前校验 `expected_hash`，冲突返回 `SVG_CONFLICT`，旧文件自动备份到 `.dsh-canvas/trash/svg-backups/` 后原子写回并广播 SSE 刷新封面。
- 预览接受要求期间画板未被别人改动，保守但安全。
- `strict` 拦截覆盖 `write`/`edit`/`apply_patch`，不覆盖任意 `bash` 命令；需要更强隔离请用沙箱策略。
- 外部链接 `.md` 不会被自动化改写；需要修改时由人类显式编辑或通过 Ticket 授权。

## 更多

完整使用说明、磁盘协议、Agent 工具参数、错误码与开发指南见仓库 `README.md`；DSH 0.3.0-rc.1 接口实测见 `docs/dsh_03_api_probe.md`。
