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
