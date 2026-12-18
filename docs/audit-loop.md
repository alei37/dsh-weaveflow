# 自治审核与优化循环 · 台账

> 参数：MAX_ROUNDS = 4。每轮只做 1 个最高杠杆主题；门禁失败即回滚并停机。
> 基线：`03e2517`（2026-12-19），881 tests / 58 files，verify 46/46。

## Round 1 — 预览待接受的「回看 + AI 简报」盲区（P1，已修复）

**证据（修复前）**
- `packages/web-ui/src/catchup.ts:33` 只有 4 类待办：`unread | proposal | gate | issue`，**没有 pending preview**。
- 同一时刻顶栏「需我处理」已统计预览（`packages/web-ui/src/attention.ts` 的 `previews`），`canvas_read(view="briefing")` 也返回 `pending_previews`（`packages/host/src/tools.ts:754,794`）；但
  `BRIEFING.md` 的渲染（`packages/core/src/briefing.ts:135-140`）只有「待审批提议：N 条」，**没有预览行**。
- 结果：`preview_then_accept` 产生待接受预览后，AI 读文件看不到、人类回看条看不到，只有顶栏角标能看到——同一事实三种口径。

**修复**
- `packages/core/src/briefing.ts`：`BriefingBoardState.pending_previews?`，简报固定输出「待接受预览：N 条」。
- `packages/core/src/store.ts`：组装简报时按 `ticketStore.listPreviews(board).status === 'pending'` 计数。
- `packages/web-ui/src/catchup.ts`：新增 `preview` 类（顺序 `unread → proposal → preview → gate → issue`），默认读 `snapshot.previews`，按画板过滤、按 `created_at` 倒序，行文案「待接受 · N 个文件 · 相对时间」；`CatchUpCounts.preview`、`CATCHUP_KINDS`、`catchUpKindLabel('preview') = 预览`。
- `packages/web-ui/src/CanvasPanel.tsx`：`buildCatchUp({ previews })`；点预览行直接 `panelApi.openPreviewReview(id)` 打开预览审阅面板（接受/拒绝仍走原 `decidePreview`，不引入本地状态）。
- 测试：`tests/web-ui/stage9-catchup.test.ts` +4（排序/计数/SSR 行无审批按钮/无 pending 不出现）；`tests/core/stage3-briefing.test.ts` 断言简报行；`tests/core/store.test.ts` 断言预览创建后 BRIEFING「待接受预览：1 条」、接受后「0 条」。

**实测**
- 单测：885 passed / 58 files（+4），`tsc` 干净。
- CDP（真实 Host，`/tmp/weaveflow-preview-ws` 注入 pending preview）：回看条 `🔔 1 处待回看 · 预览 1`，行 `preview:pv_seed`；点击打开 `.cc-preview-sheet`（预览审阅）→ 3/3 PASS，0 console error。
- 多视口：480/760/1440 × 浅/深 13/13 PASS（无横向溢出）。
- 门禁：`vitest` 885、`build` 成功、`verify 46/46`。

**Backlog（后续轮次候选，按杠杆排序）**
1. P1：回看条在 480px 展开时占约 90px 画布顶部；建议条目 > 3 或容器 < 640px 时默认折叠，仅留单行汇总（有截图证据）。
2. P2：预览行目前只打开审阅面板，不聚焦其影响的节点；可在打开前 `focusNodeRef` 高亮 `visual.changed.node_ids`。
3. P2：`tests/e2e/perf-canvas.mjs` 的 DOM mutation 计数受「依赖链整体暗化」影响，不能直接当重渲染次数；考虑改为 React Profiler/装饰器引用命中的量化断言（`stage10` 已有引用稳定性单测）。
4. P2：`CanvasBoard.tsx`（2647 行）、`CanvasPanel.tsx`、`store.ts`、`app.css` 均偏大，只在顺手改动时做边界清晰的小拆分。
5. P2：窄侧栏下命令面板与回看条同时打开会互相遮挡，可让回看条在面板打开时自动收起。

## Round 2 — 跨画板微调串板（P0，已修复）

**证据（修复前）**
- `packages/web-ui/src/CanvasBoard.tsx:1555-1560`：`useNudgeQueue({ commit: (ops) => void store.patch(ops) })`——flush 时 `store.patch` 只带 ops，目标画板由 `packages/web-ui/src/store.ts:588` 在**调用时**取 `state.activeBoardId`。
- 方向键微调是「本地立即移动 + 250ms 后一次 patch」（`useCanvasKeyboard.ts:240-249`）。在这 250ms 内切换画板（实测 33–44ms 即可完成），flush 会把从**旧画板快照**算出的 `set_node_layout` 发到**新画板**；若两板存在同名 id（`a`/`n1` 很常见）就会静默移动新画板上的无关节点，无同名 id 则弹 `NOT_FOUND`——数据完整性问题（P0）。

**修复**
- `packages/web-ui/src/store.ts`：`PatchOptions.boardId?`，`patch()` 以 `options.boardId ?? activeBoardId` 为目标；`snapshot`/乐观更新/`scheduleRefresh` 仅在目标是当前画板时生效。
- `packages/web-ui/src/useCanvasKeyboard.ts`：微调批次在**第一次按键**时冻结 `{ boardId, snapshot, selection }`，flush 用冻结快照构建 ops、把 board id 一并交给 `commit`；新增纯函数 `resolveNudgeBoard(captured, current)`。`flush` 用 ref 保存 `commit`/自身以保持引用稳定（否则每次渲染都会重跑卸载清理，把一次长按拆成多次 patch——本轮回归时被 `stage10` 冒烟当场抓到并已修复）。
- `packages/web-ui/src/CanvasBoard.tsx`：渲染期维护 `nudgeBoardRef`，`commit: (ops, boardId) => store.patch(ops, boardId ? { boardId } : undefined)`。

**实测**
- CDP 真实 Host（两画板、节点同名 `a`）：选中 → ArrowRight → **33ms 内**切到「副画板」→ 900ms 后读盘：主画板 `x=101`、副画板 `x=100` 不变；抓到的 `/patch` 请求体 `board_id="main"`（5/5 PASS，0 console error）。
- 回归：`stage10` 交互冒烟 8/8（含「5 次连按=1 个 rev、位移 5px」）、`stage9` 响应式 13/13、`drag-stability` PASS。
- 门禁：888 tests / 59 files（+3）、`build` 成功、`verify 46/46`。

**Backlog（更新）**
1. P1：回看条在 480px 展开时约占 90px 画布顶部；建议条目 > 3 或容器 < 640px 时默认折叠。
2. P2：预览行只打开审阅面板，不聚焦其影响节点。
3. P2：性能基准的 DOM mutation 计数受依赖链暗化影响，不能当重渲染次数；考虑 Profiler 断言。
4. P2：`CanvasBoard.tsx`/`CanvasPanel.tsx`/`store.ts`/`app.css` 偏大，只在顺手时小拆。
5. P2：窄侧栏下命令面板与回看条同时打开会互相遮挡。
6. P2：`useNudgeQueue` 的「冻结快照」可在极端场景下用旧 rev 覆盖期间的外部改动；当前 CAS 会以 CONFLICT 拒绝（安全），可考虑改为 delta 语义。

## Round 3 — 「看一眼」不消未读（P1，已修复）

**证据（修复前）**
- 未读标记只在两处清除：打开抽屉（`CanvasPanel.tsx:395-399`）与点击回看条未读行（`:799-801`）；
  单击卡片只走 `handleSelectionChange`（`CanvasBoard.tsx:948-963`），**不通知面板**。
- CDP 实测（`/tmp/weaveflow-unread-ws`，外部 patch 产生未读后单击卡片）：`data-unread` 仍为 `1`、回看条继续显示「未读 1」；只有双击打开抽屉才清零。常见操作「点一下看看」无法消费未读，回看条会持续报噪音。

**修复**
- `packages/web-ui/src/flow.ts`：新增纯函数 `visitedNodeId(rfIds)`——只有「单个卡片」选中才算看过（多选/分组/便签/ghost 返回 null）。
- `packages/web-ui/src/CanvasBoard.tsx`：`handleSelectionChange` 命中单卡片时调用 `onNodeVisitedRef`（新增 `CanvasBoardProps.onNodeVisited`）。
- `packages/web-ui/src/CanvasPanel.tsx`：`markNodeVisited` → `markNodesRead(..., activeBoardKey, [nodeId])`，与打开抽屉同一台账。
- 测试：`tests/web-ui/stage11-interaction.test.ts` +1（单卡/分组/便签/多选/ghost/裸 id/空 → 仅单卡返回 id）。

**实测**
- CDP：外部 patch → unread 1 → 单击卡片 → `data-cc-catchup` 消失（未读清零），双击抽屉仍正常打开（4/4 PASS，0 console error）。
- 回归：`stage10` 8/8、`stage9` 响应式 13/13、`drag-stability` PASS、跨画板微调探针 5/5。
- 门禁：889 tests / 59 files（+1）、`build` 成功、`verify 46/46`。

**Backlog（更新，优先级不变）**
1. P1：回看条在 480px 展开约占 90px 画布顶部；建议条目 > 3 或容器 < 640px 时默认折叠。
2. P2：预览行只打开审阅面板，不聚焦其影响节点。
3. P2：性能基准 DOM mutation 计数受依赖链暗化影响，改用 Profiler/引用断言更可靠。
4. P2：`CanvasBoard.tsx`/`CanvasPanel.tsx`/`store.ts`/`app.css` 偏大，顺手再拆。
5. P2：窄侧栏下命令面板与回看条同时打开会互相遮挡。
6. P2：`useNudgeQueue` 冻结快照在极端并发下会以 CONFLICT 拒绝（安全），可考虑 delta 语义。
