# dsh-weaveflow 端到端验收报告（DSH 0.3.0-rc.1）

- 验收日期：2026-12-16（Asia/Shanghai，含 2026-12-15 首发验收后的画布 UX 改版复验）
- 被测插件：`dsh-weaveflow`（织流）
- DSH 版本：`0.3.0-rc.1`（Linux，Node 26，pnpm 12；安装路径见 `docs/dsh_03_api_probe.md` 占位符说明）
- 运行环境：`dsh web --host 127.0.0.1 --port 3080 --no-open`（Web Profile）
- 浏览器：headless Chrome（raw CDP，1680×1040），由 `tests/e2e/lib/cdp.mjs` 驱动
- 测试工作区：`<repo>/test-workspace`（专用临时工作区）
- 测试会话：`session-e2e-weaveflow-0001`（A）、`session-e2e-weaveflow-0002`（B），测试结束归档（不删除）
- 机器结果：`tests/e2e/last-run.json`（本地生成，不提交仓库）
- 单测/集成/Web UI：`pnpm test` → **284 通过 / 284**（14 个测试文件，约 3s）
- core 行覆盖率：**85.43%**（3479/4072）；语句 80.35%、分支 70%、函数 88.88%（`pnpm test:coverage`，仅 `packages/core/src/**`）
- 打包校验：`pnpm verify` → **46 项全部通过**

> 结论：在真实运行的 DSH Web 进程上，插件加载、右侧栏引导与画布页签、画板/节点/边/抽屉、跨客户端 SSE 同步、分配→Ticket→目标会话 prompt、资源代理安全（真实穿越/符号链接/绝对路径/非图片均 403，字面 `..` 路径段一律 403）、布局持久化、撤销/重做、CAS 冲突、冻结、批注、错误映射与 watcher 防回声全部通过；仅 opt-in 的真实模型回合未在本次自动运行中执行（见 §4）。

---

## 1. 构建基线

| 项 | 值 |
| --- | --- |
| 构建命令 | `pnpm install && pnpm build`（`prepare` 也会自动构建） |
| Host bundle | `dist/host/index.js` 约 3.89 MiB（4,079,642 B，SHA-256 前缀 `3c7a6320086d4063`） |
| Client bundle | `dist/client/client.js` 约 4.26 MiB（4,464,442 B，SHA-256 前缀 `f683928674d0086f`）；含画布 UX 改版 |
| 客户端 boot rev | `bfe506f7a517`（`window.__DSH_BOOT__` 中 `dsh-weaveflow` 条目，`inject = [locale, ui-sidebar-right, …]`） |
| 安装方式 | Profile `dependencies["dsh-weaveflow"] = "link:<repo>"`，`dsh.profile.bundles` 含 `dsh-weaveflow`；`node_modules/dsh-weaveflow` 为符号链接 |
| Client 外部依赖 | 仅 `react` / `react/jsx-runtime` / `react-dom`；`@xyflow/react`、`elkjs`、`yaml` 已随包打捆 |
| Host 外部依赖 | 不导入任何 `@deepseek-ai/*` 包；仅通过 Cordis `ctx` 访问 DSH 服务 |

构建产物不提交仓库，可按 §7 在本机复现。上面的哈希是本次验收所用构建。

---

## 2. 验收计数

| 套件 | 结果 | 说明 |
| --- | --- | --- |
| `pnpm test`（vitest） | **284 / 284 通过**（14 文件） | core 235（store 34、permissions 54、tickets 43、codec 34、schema 19、layout 10、layout-check 19、canvas-export 14、layout-fallback 2、protocol 6）＋ integration 25（host-rpc 12、host-tools 13）＋ web-ui 24（ui-logic 21、markdown 3） |
| `pnpm test:coverage` | 行 **85.43%** | v8；core 235 项测试 |
| `pnpm verify` | **46 / 46 通过** | 清单/入口/Client 包装器/基线依赖/无 DSH 导入/无裸 crypto/Docs |
| E2E `smoke` | **12 / 12 通过** | 服务鉴权、启动令牌换 Cookie、profile 安装、构建产物、Bundle 包装器、boot graph、插件路由存活 |
| E2E `api` | **24 通过 / 0 失败 / 1 跳过** | 跳过项 = opt-in `--agent-flow`（真实模型回合） |
| E2E `ui` | **14 / 14 通过**（另 2 项归档清理） | 引导卡片、建板、节点、提示/帮助、单击选中、双击抽屉、SSE 同步、撤销/重做、+ 新建菜单、点击连线、平移/右键菜单、会话 B 头部按钮、0 异常 |
| 合计（`last-run.json`） | **52 通过 / 0 失败 / 1 跳过** | 见 `tests/e2e/last-run.json`（本地生成） |

---

## 3. 实测证据

### 3.1 HTTP / 工具 / 文件协议（API 阶段）

| 验收点 | 实测证据 |
| --- | --- |
| 鉴权 | 无 Cookie `GET /` → 401，`GET /api/plugins/dsh-weaveflow/context` → 401；启动令牌 303 换 Cookie 后 200 |
| 工作区解析 | `/context?sessionId=…` → `workspaceKey=<repo>/test-workspace`，画板列表与 session 列表正常 |
| 建板 | `POST /board` → 目录/`BOARD.md`/`layout.json` 落盘，rev=0 |
| 节点与连线 | `POST /patch` 批量 `add_node`×2 + `add_edge` → rev 0→2，磁盘 `BOARD.md` + `layout.json` 更新 |
| 布局零污染 | 仅布局补丁不改变节点 `.md` 字节（layout.json 变化，节点文件 byte-identical） |
| 节点详情 | `GET /node` 返回 parsed/raw/body/notes/directives/outputs 等结构 |
| 撤销/重做 | `POST /undo` 使节点 x 80→40→80 |
| CAS 冲突 | 过期 `base_rev` → `CONFLICT` + `current_rev`；新 rev 重试成功 |
| 冻结 | 人工 `set_frozen` 在快照与 `layout.json` 持久化 |
| SSE | `/events` 先 `hello`，patch 后收到 `change` 事件（workspace、board_id、rev、reason） |
| 资产代理 | PNG 精确字节 200 `image/png`；SVG 200 + `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff` |
| 资产防穿越 | `/etc/passwd`、符号链接逃逸、相对穿越、绝对路径、非图片 → 403；工作区内缺失 → 404；不泄露文件内容 |
| 字面 `..` 拒绝 | `../../etc/passwd`、`e2e-assets/../e2e-assets/sample.png`、`..%2F..%2Fetc%2Fpasswd`（线上一级编码）全部 403 |
| 未知工作区 | 资产代理对未知工作区 → 403 |
| 分配 draft | `POST /assign` draft 只发 Ticket + 引用令牌返回消息，不投递（ticket `tkt_0001`） |
| 分配 send | 目标会话收到真实 prompt（running/blank 状态变化，消息含指令） |
| Ticket 吊销 | `POST /ticket/revoke` 生效 |
| ACL | 设置模式后快照反映 `acl_mode`、`my_roles`、`my_capabilities` |
| 文件列表 | `GET /files` 返回工作区 Markdown 清单 |
| 批注 | `POST /note` 写 sidecar jsonl 并出现在节点详情 |
| 错误映射 | 未知 proposal/preview/alert id 返回结构化 `PROPOSAL_NOT_FOUND` / `PREVIEW_NOT_FOUND` / `ALERT_NOT_FOUND`，不崩溃 |
| 文件监听 | 外部修改上游节点标签后 rev 经由 watcher 推进且无回声 |

### 3.2 浏览器 UI（UI 阶段）

| 验收点 | 实测证据 |
| --- | --- |
| 页面启动 & 插件挂载 | boot graph 含 `dsh-weaveflow`（rev `bfe506f7a517`）；`style[data-dsh-weaveflow]` 存在；未捕获异常 0 |
| 空白会话入口 | 右侧栏引导卡片打开页签，页签标题 `织流画布`；连接状态「实时同步」 |
| 建板 | UI 模态「新建画板 → 新建协作画板 → 创建画板」成功，活动页签刷新 |
| 新建步骤 | 空状态「新建步骤」生成 `.cc-card`、1 个 React Flow 节点，并写入 `workflows/<id>/nodes/新步骤.md` |
| 单击选中 | 单击卡片只选中（`.react-flow__node.selected`=1），底部出现 `.cc-selection-bar`（含「让 AI 改 / 连线 / 详情 / 插入对话 / 冻结 / 删除」），不弹出抽屉 |
| 双击抽屉 | 双击卡片主体打开 `aside.cc-drawer[role=dialog]`，`aria-label="节点详情：新步骤"`；页签 `[内容, 产出图, 批注, 提议, 问题, 渲染, 原文, 编辑]`，可正常关闭 |
| 首次提示/帮助 | 新浏览器 profile 显示 `.cc-canvas-hintbar`；点 `?` 打开 `.cc-canvas-hints`（含左键拖动/平移、Shift 框选说明）；「知道了」关闭后 `localStorage['dsh-weaveflow:canvas-hint']='1'`，提示条不再出现 |
| + 新建菜单 | 点击 `.cc-create-btn` 显示「新建步骤节点 / 新建审批门 / 新建便签 / 链接已有 .md」；创建审批门得到 `新审批门`（kind=gate）并落盘 |
| 点击连线 | 选中节点 → 工具条「连线」→ 点目标节点，生成 `e_新步骤_新审批门`（新步骤→新审批门），连线提示自动退出 |
| 手动平移/右键 | 左键拖动空白处后 `.react-flow__viewport` 由 `translate(15px, 48px)` 变到 `translate(111px, 100px)`；右键空白弹出「在画布此处新建…」菜单，Esc 关闭 |
| 跨客户端同步 | 另一客户端 `POST /patch` 新增节点，SSE → 浏览器渲染约 **517ms**，`.cc-conn-online` |
| UI 撤销/重做 | 撤销移除 API 节点（rev 5），重做恢复 |
| 非空会话头部 | 会话 B 头部 `.cc-header-btn`（`aria-label="打开协作画布"`，文本「画布」，高 62px）点击打开画布页签；B 能看到 A 创建的画板，`sidebarOpen=true` |
| 稳定性 | UI 全流程 0 未捕获异常、0 插件 console error；结束归档两个测试会话 |

### 3.3 截图

E2E 运行会在 `tests/e2e/screenshots/` 生成五张截图（选中态、抽屉、节点同步、右键菜单、会话 B 头部按钮；本地另有节点同步页）。截图包含本地界面信息，**不提交仓库**。

---

## 4. 跳过项与边界

1. **真实模型回合（opt-in）**：`canvas_*` 工具与真实 Agent 的端到端 turn 通过 `--agent-flow` 触发（需要模型调用与等待）。该流程的磁盘行为（Ticket 创建、preview 生成、proposal 落盘）与 Host 单 store 的 `preview/decide`、`proposal/decide` 已由 `tests/integration/host-tools.test.ts` / `host-rpc.test.ts` 覆盖；自动 E2E 默认跳过以避免真实模型回合带来的耗时与不确定性。复现：`node scripts/e2e.mjs --phase=api --agent-flow --keep-data`。
2. **浏览器端大规模渲染/自动布局基准**：150 节点 / 220 边 / 40 产出图的耗时在 core 与真实 HTTP/SSE 层实测（§5），未单独测浏览器帧率或 elkjs 自动整理耗时。
3. **DSH 0.3.0-rc.1 热重载限制**：长驻 `dsh web` 进程不会卸载旧插件的 HTTP 路由（对照组 `dsh-lectero` 同样复现）。从旧包名/旧 Host 构建升级时，建议重启一次 `dsh web` 再运行验收；本报告使用全新建的 `dsh-weaveflow` API 前缀在真实服务上验证通过。
4. **同一进程多 store 分裂**：多次热重载尝试后，旧路由与新工具实例可能指向不同 store；这是 DSH 热重载限制的下游表现，不影响全新进程/正常安装。验收与集成测试均在单 store 语义下完成。

---

## 5. 性能实测（开发机，2026-12-15）

### 5.1 大规模 core 基准（vitest，150 节点 / 220 边 / 40 产出图）

| 操作 | 耗时 |
| --- | --- |
| 新增 150 个节点（含写 150 个 `.md`） | 1140 ms（一次性批量） |
| 新增 220 条边（2 批，每批 ≤200 op） | 120 ms |
| 附加 40 个产出图到 front matter | 182 ms |
| `getSnapshot` | 5.7 ms |
| `checkLayout` | 2.8 ms（overlaps=0，out_of_bounds=0） |

### 5.2 真实 HTTP / SSE 基准（`tests/e2e/perf-bench.mjs`，同一数据规模）

| 指标 | 实测 |
| --- | --- |
| 准备阶段（建板 + 150 节点 + 220 边 + 40 图） | 约 1.20 s |
| `GET /board` 快照（25 次，60ms 间隔） | min 126.7 ms / **median 146.5 ms** / p95 238.2 ms / max 276.7 ms；响应 568,016 B |
| `GET /node` 单节点详情 | median 5.8 ms |
| `set_node_layout`（单节点布局补丁） | median 51.7 ms |
| `set_layout`（150 节点整板布局） | median 58.8 ms |
| patch → SSE `change` 事件 | median 46.8 ms（min 3.9 / max 50.9） |
| 外部 Markdown 修改 → SSE | median 154 ms |

> 说明：均为无竞态的本机 Linux 开发环境测量，仅表示量级；未测浏览器帧率。

---

## 6. 收尾与清理

- 测试画板全部删除（`workflows/<id>` 不存在；`.dsh-canvas/trash/` 为空）。
- 测试产物 `e2e-assets/`、`perf-assets/` 删除；`test-workspace/` 清空（仅保留 `.gitkeep`）。
- 测试会话 `session-e2e-weaveflow-0001/0002` 归档（不删除）。
- `tests/e2e/screenshots/` 与 `tests/e2e/last-run.json` 为本地验收产物，已写入 `.gitignore`。

---

## 7. 复现

```bash
# 1) 构建 + 单测
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm verify

# 2) 安装到 DSH Web Profile（在补丁后的 profile 中，建议重启 dsh web）
dsh plugin --profile web add link:$(pwd)
# 或通过 DSH plugin_manager install_bundle 指向仓库绝对路径

# 3) 真实 DSH Web 验收（需要运行中的 dsh web 与 Chrome；按环境设置 DSH_E2E_*）
node scripts/e2e.mjs --phase=all --report=tests/e2e/last-run.json

# 4) 可选：真实模型回合（ticket preview / proposal）
node scripts/e2e.mjs --phase=api --agent-flow --keep-data

# 5) 性能复测（已构建并由 DSH 加载插件后）
node tests/e2e/perf-bench.mjs
```

---

## 8. 已知缺口与后续建议

1. **真实模型 `--agent-flow` 自动回归**：可按需要接入有模型额度的 CI 环境，验证 ticket → preview/decide、proposal/decide 完整 agent 链路。
2. **浏览器端性能基准**：如产品规模继续增长，可补充 150 节点浏览器渲染与 elkjs 整理布局耗时基准（当前 README 已注明未测项）。
3. **DSH 版本升级**：`engines.dsh` 限定 `>=0.3.0-rc.1 <0.4.0`；升级前按 `docs/dsh_03_api_probe.md` 核对 Host/Client 接口。

---

## 9. v0.2.0 UI/UX 现代化与 SVG 工作台验收

> 环境：dsh 0.3.0-rc.1（临时启动独立 `dsh web --port 3099` 加载本次新构建的 Host，避免长驻 3080 进程不卸载旧路由的热重载限制）；Chrome headless + CDP 真实指针/键盘事件；测试画板 `p1-visual` 与 `p3-svg`。

### 9.1 构建与单测

| 检查 | 结果 |
|---|---|
| `pnpm exec tsc -p tsconfig.json --noEmit` | 通过 |
| `pnpm test` | **19 个文件 / 372 个测试通过**（新增 `tests/integration/svg-asset.test.ts` 10 个、`tests/web-ui/svg-edit.test.ts` 19 个、`tests/web-ui/arrange.test.ts` 4 个、`tests/web-ui/grouping.test.ts` 39 个、`tests/web-ui/routing.test.ts` 16 个等；原有 tests 全部保持绿色） |
| `pnpm build` | 通过：Host 3.92 MiB、Client 4.44 MiB、`styles.ts` 183 KiB |
| `pnpm verify` | **46/46 checks passed** |

### 9.2 Phase 1/2 浏览器验收

- 画布：`@xyflow/react` 保留；顶部单条 `cc-topbar` 实测 **44px**（要求 ≤44px）；底部 Dock 380/693px 宽无溢出；旧常驻提示条已移除，`?` 帮助浮层不遮挡节点。
- 分组：`.react-flow__node-group` 实测 `border: 0px; padding: 0px; background: transparent`，仅内部 `.cc-group` 单层 1px 圆角边界，无双层黑框。
- 卡片：标题 2 行排版（`scrollHeight === clientHeight`，无溢出/孤字溢出），封面/Pencil 入口正常；便签暖黄/薄荷/浅粉/浅蓝实色可读。
- 连接与路由：每张卡片 4 个连接桩（top/right/bottom/left，24 桩）；`loop_back` 生成圆角正交绕行路径 `M1415 136 L1415 126 Q1415 112 1401 112 L259 112 Q245 112 245 126 L245 306`；悬停显示连接桩；桩→桩连线与桩→空白新建节点 + 自动连线通过。
- 交互（Phase 2 最终回归 19/20；唯一失败项为脚本在拖拽中点采样 `.cc-group-drop-target` 时指针尚未进入分组，属采样时机问题；分组高亮、松手归组、自动撑大均在专项检查中验证）：四向端口、空格临时平移、H 平移模式、V 框选、双击空白建节点、Ctrl+D 复制、方向键 1px/Shift+方向键 10px、Delete 删除与冻结保护、拖出分组 `group_id=null`、拖入分组自动归组（组宽 720→734 自动撑大）、一键整理保持分组结构（`grp_brief:804,208,702×380` 与 `grp_build:40,198,692×410` 无重叠、子节点带 padding）。
- 顺带修复：队列中的连续 patch 改为执行时读取最新 `base_rev`，避免快速连续方向键微调/编辑偶发 `CONFLICT`；SVG 工作台指针捕获延后到移动超过阈值，修复原生双击无法命中 `<text>`（指针捕获会把 dblclick 重定向到 viewport）；`Space` 平移在宿主全局 `preventDefault` 后仍能生效。

### 9.3 Phase 3 SVG 工作台端到端（Chrome CDP，23/23 + 11/11 通过）

测试夹具 `test-workspace/p3-assets/architecture.svg`（720×460，含 `<defs>` 渐变、`g#layer-services`、`g#layer-flow`、文本/矩形/圆/线/路径），通过节点 `n_svg` 的 `outputs` 登记为封面，另建 `n_doc` 与连线。

| 验收项 | 结果 |
|---|---|
| 入口：卡片封面 `.cc-cover-svg-btn`、NodeDrawer 画廊「编辑 SVG」、Lightbox「编辑 SVG」 | 全部可打开全屏 `.cc-svg-editor`（工作台宽 = 视口宽，1440/760） |
| 安全加载 | 解析后内联挂载净化 SVG DOM（无 `<img>`），移除 script/foreignObject/事件属性/javascript: 链接；源码模式非法 XML 停留源码并报错、不破坏画布 |
| 选择与拖拽 | 点击 `#svc-api` 显示 `.cc-svg-selbox` 与属性；拖拽后 `transform="translate(46 34)"`；方向键 `translate(1 10)` |
| 文本编辑 | 原生双击 `#heading` 打开 `.cc-svg-text-input`（修复后通过），Enter 提交；属性面板文本域同样可改 |
| 属性检查器 | `fill` 改为 `#0ea5e9` 立即生效；文本/字体/字号/描边/线宽/透明度/显示切换/删除字段齐全 |
| 图层树 | 16 个图层节点（跳过 defs）；点击 `g#layer-services` 选中并高亮；眼睛按钮切换 `display="none"` 后恢复 |
| 删除/撤销/重做 | Delete 删除 `#svc-queue`，Ctrl+Z 恢复，Ctrl+Shift+Z 重做删除；拖拽后 Ctrl+Z 还原 transform |
| 画布操作 | 滚轮缩放（`scale(1)`→`scale(1.19722)`）、Space+拖拽平移（`translate(429,223.5)`→`translate(349,287.5)`）、中键平移、白/透明棋盘格/暗底背景切换 |
| 保存与备份 | 保存后磁盘 SVG 包含修改（hash 变更），`.dsh-canvas/trash/svg-backups/` 生成旧版本备份；快照 `cover.mtime` 更新，封面 `<img src>` 的 `t=` 随 mtime 变化自动刷新 |
| 冲突处理 | 外部改写磁盘后保存返回 `SVG_CONFLICT`，不覆盖磁盘、显示冲突横幅；「重新加载最新版本」载入外部版本并标记干净；覆盖保存入口保留备份 |
| 另存为新版本 | 建议路径 `p3-assets/architecture-v2.svg`，确认后新文件写入，不覆盖已有文件（保存前 GET 探测存在性） |
| 脏关闭 | 有未保存修改关闭时显示确认；取消保留、放弃关闭不落盘 |
| AI 协作 | 选中 `#heading` 点「交给 AI 改」→ 打开分配面板（z-index 100 位于工作台之上），引用 `@node:n_svg#img:svg_main`，指令包含文件路径、`svg > text#heading`、id、SVG 片段与文字；Esc 只关闭分配面板，工作台保持打开 |
| 窄屏 / 暗色 | 760px：图层 150 / 属性 172 / 画布 438，折叠两侧面板后画布 760，无横向溢出；1440px：图层 220 / 属性 250 / 画布 970；1960px：图层 220 / 属性 250 / 画布 1490；暗色 token 背景实测 `#0f1218`、浅色 `#f7f8fb`，均无 console error |

### 9.4 截图（本地证据，未纳入 Git）

位于 `/home/ljl/dsh/forfun/weaveflow-previews/`：

- 主画布：`p3-final-board-{light,dark}-{760,1440,1960}.png`
- SVG 工作台：`p3-final-editor-{light,dark}-{760,1440,1960}.png`、`p3-final-editor-{light,dark}-760-focus.png`（折叠两侧面板）
- 关键交互：`p3-editor-conflict.png`、`p3-ai-handoff.png`、`p3-editor-from-drawer.png`、`p1-p2-light-1960.png`、`p2-final.png`

### 9.5 已知限制

- 运行中的旧 `dsh web` 进程不会卸载旧 Host 路由（0.3.0-rc.1 实测），升级到本版本后需重启一次 `dsh web` 才能使用 `/asset/svg`；Client bundle 与样式随文件刷新即可。
- SVG 工作台不提供 `<defs>`/滤镜/渐变/嵌入图片的图形化编辑与缩放手柄；移动通过 `translate` 增量叠加，保留其他 transform。SVG 图片不随分配消息作为视觉图片附带（仅路径、CSS 选择器、片段与文字以指令下发）。


## 10. v0.2.1 人机闭环 / AI 自描述 / 前端前沿验收（Stage 1–4）

> 环境：dsh 0.3.0-rc.1（长驻 `dsh web --port 3081` 进程未重启，因此本轮浏览器验收对插件 HTTP 做 CDP 拦截：`GET /board` 注入旧 Host 尚未包含的 `next_action` / `blocker_reason`，`POST /patch` 记录请求体，用于验证新 Client 的请求契约）；Chrome headless + CDP 真实指针/键盘事件；测试画板 `wf5`。

### 10.1 构建与单测

| 检查 | 结果 |
|---|---|
| `tsc -p tsconfig.json --noEmit` | 通过 |
| `pnpm test` | **46 个文件 / 729 个测试通过**（新增 core `stage5-gate-reject` 7、`stage5-automation` 11；integration `stage4-tools` 6、`stage4-briefing` 5、`stage5-review-consistency` 3；web-ui `stage5-frontier` 14、`stage5-list` 17、`stage5-gate-reject-ui` 11、`stage5-automation` 49） |
| `pnpm build` | 通过：Host 4.05 MiB、Client 4.82 MiB（5,056,242 B）、`styles.ts` 278 KiB（10 个 CSS 模块） |
| `scripts/verify.mjs` | **46/46 checks passed** |

### 10.2 浏览器验收（480 / 760 / 1440px × 浅/深色，各 35/35 断言通过）

同一套 35 条断言在 4 种组合下全部通过：480·浅、480·深、760·深、1440·深（宽屏与浅色另用于卡片/浮层几何核对）；
以下为其中要点，覆盖窄栏单行顶栏、浮层/弹层不越界、清单行内操作与建板提示词的可读性。

- 当前前沿：⋯ 菜单「筛选」出现 `当前前沿`（计数 4）；激活后 done 节点与 `accept→impl` 回退边变暗，ready/running/待评审/阻塞节点及其直接上游边保持高亮；「需我处理」浮层第三个动作「聚焦当前前沿」可一键切换并关闭浮层。
- 待评审口径：浮层同时列出 `审批门：人工审批`（gate）与 `节点待评审（结果图）`（非 gate 的 `waiting_review`），与 `BRIEFING.md`、`canvas_read(briefing)` 一致。
- 卡片下一步：running 卡片底部单行显示 `补充回归测试`（`title` 全文，远景 LOD 隐藏）。
- 驳回回流：卡片「驳回」打开弹层，提示「驳回后将重新激活回退节点…」，输入原因后请求体为 `{"op":"gate_decision","decision":"reject","comment":"缺少回归测试，请补充后重提"}`（默认回流），完成后门显示阻塞原因、回退节点显示 ready + 下一步。
- 清单视图：44px 顶栏单行不溢出；行内「+ 新建节点」回车创建并落入所选分组（落盘验证 `group_id`）；行内负责人切换发送单条 `update_node { owner_session }`。
- 自动化规则：协作设置内「快捷添加」三个预设（失败+阻塞为两条规则）、表达式与会话选择器在 480px 内不溢出；保存后 `BOARD.md` 规则落盘，两步删除后规则数减少。
- 建板：第四个磁贴「让 AI 生成初始工作流」展示 `canvas_create_board` 说明与阶段徽章，插入后产出含 `canvas_create_board` 的提示词（本环境插入到会话不可用，自动降级为可复制 textarea）。
- 控制台：0 console error / page exception。

### 10.3 截图（本地证据，未纳入 Git）

`/home/ljl/dsh/forfun/weaveflow-previews/stage5-{cards,frontier,attention,gate-reject,list,automation,ai-board}-{480,760,1440}-{light,dark}.png`
（如 `stage5-cards-1440-light.png`、`stage5-frontier-480-dark.png`、`stage5-list-480-dark.png`）。

### 10.4 已知限制

- 长驻旧 Host 进程不会卸载旧路由/旧工具 schema，需重启一次 `dsh web` 才能让 Stage 2/5 的 Host 侧协议（`recent_notes`、`since_rev`、`gate_decision` 回流、精简 schema）在真实进程中生效；本轮以单测 + 请求契约拦截验证。
- 自动化规则「失败或阻塞」预设保存为两条规则（核心评估器不支持 `||`），UI 会在表单内提示。

## 11. 拖拽抖动修复（auto-pan 边缘带）

- 现象：在 400–650px 侧栏中抓取画布顶部的分组框，整块画布会平移/抖动一下。
- 根因：React Flow 在拖拽节点 / 框选 / 连线时，只要指针进入画布内侧 40px 边缘带就会自动平移；分组框标题通常距画布顶部 20–35px，指针一按下即落在带内，视口在尚未移动鼠标时就开始平移（实测 `translate(-36px,-49px)` → `-43.375px`，约 5.6px 的抖动）。
- 修复：`packages/web-ui/src/flow-props.ts` 统一关闭 `autoPanOnNodeDrag` / `autoPanOnSelection` / `autoPanOnConnect`，保留 `Space`+拖拽、中键平移、缩略图与底坞平移。
- 验证：`tests/e2e/drag-stability.mjs`（CDP）把分组框对齐到距画布顶部 13px 后按住/拖动，断言视口 transform 不变、框仍跟随指针；把 `autoPanOnNodeDrag` 临时改回 `true` 时该检查失败（视口 y 漂移 13px），证明回归有效。`tests/web-ui/stage6-flow-props.test.ts` 守卫 props 接线。

## 12. Stage A/B/C：AI 双向反馈闭环与低噪音协同

### 12.1 构建与单测

| 检查 | 结果 |
|---|---|
| `tsc -p tsconfig.json --noEmit` | 通过 |
| `pnpm test` | **52 个文件 / 807 个测试通过**（新增 core `stage7-core` 11；integration `stage7-host-tools` 12、`stage7-export` 3；web-ui `stage7-recent-changes` 21、`stage7-proposals-export` 19、`stage6-flow-props` 2、`collab` +2） |
| `pnpm build` | 通过：Host 4.07 MiB、Client 4.86 MiB（5,091,300 B）、`styles.ts` 288 KiB（12 个 CSS 模块） |
| `scripts/verify.mjs` | **46/46 checks passed** |

### 12.2 浏览器验收（新 Host 进程，15/15 断言）

因长驻进程不会卸载旧路由/旧工具 schema，本轮在隔离的 `DSH_HOME` + 同版本 `dsh web`（独立端口、同一 profile 链接）上验证 Stage A 的 Host 侧协议；结果：

- 外部会话 patch 后卡片出现 `.cc-card-unread-dot`，`title` 为 `外部变更 · 刚刚 · 状态改为 待审核`；缩放 <56%（`cc-flow-lod-far`）时圆点 `display:none`，拉回后恢复。
- `⋯ → 最近变动` 显示 `未读 1`；「聚焦最近变动」后其余 3 个节点/边淡化、被改节点保持高亮（`aria-pressed=true`、`.cc-menu-recent-on`）；「标记已读」清空圆点并 toast。
- 提议拒绝弹窗：`textarea[aria-label="拒绝原因（可选）"]` 计数 `12/200`，提交后列表出现「拒绝原因 请补充验收标准与回滚方案」，`proposals.json` 落盘 `status=rejected / decision_reason=… / decided_by=human`，并在隔离 Host 日志中完成对发起会话的通知。
- `⋯ → 导出 JSON Canvas (.canvas)` 下载 `Stage-7-main.canvas`，toast `已导出 …`；`GET /board/export` 只读、不改 rev（integration 断言）。
- 顶栏在 480 / 760 / 1440px × 浅/深色六种组合下均 `height=44px`、`scrollWidth-clientWidth=0`、页面无横向溢出；深色（`body[data-ds-dark-theme]`）下未读点为 8px 高对比圆点（白 2px 描边 + 蓝色微光），卡片布局无位移。
- 全程 0 console error。

### 12.3 截图（本地证据，未纳入 Git）

`/tmp/s7verify/shots/canvas-480-light.png`、`canvas-480-dark-true.png`、`menu-focus.png`、`topbar-{480,760,1440}-{light,dark}.png`。

### 12.4 已知限制

- 已在真实 profile 中确认插件条目仍为 enabled；但**不改动用户正在使用的 `dsh web` 进程**，Stage A 的 Host 侧新路由/工具 schema 需下次重启 `dsh web` 后在该进程生效（本轮用隔离实例验证，避免中断用户会话）。
- 「未读」ledger 按面板实例保存并写同一 `localStorage`；同一会话同时挂载侧栏 tab 与 session header 时，两者实时联动要等重挂载。

## 13. 深色模式专项（低眩光分层）

- **构建**：`node scripts/build-styles.mjs` → `styles.ts` 289.8 KB / 12 模块；`tsc` 通过；`pnpm test` **53 文件 / 818 测试**；`pnpm build` Host 4.07 MiB、Client 4.86 MiB；`scripts/verify.mjs` 46/46。
- **单测**：`tests/web-ui/stage8-dark-theme.test.ts`（11）锁定五阶亮度递增、`text-3` ≥5.5:1、白字/危险实心 ≥4.8:1、四色便签深色对比度 ≥9:1、旧深色便签覆盖已删除、连线标签/分组/淡化/封面/类型色 token 与宿主按钮回退。
- **浏览器（CDP，真实侧栏 480/760/1440 × 浅/深，13/13）**：
  - 实测亮度阶梯 `L0 0.0051 < L2 0.0136 < L3 0.0186`；
  - 深色便签解析为 `rgb(43,36,20) / (19,41,32) / (46,24,34) / (21,36,58)`，字色为对应的柔和亮色；
  - 危险按钮为 `rgb(204,61,72)` + 白字；连线标签使用 `rgba(255,255,255,0.13)` 轮廓与 L3 底；
  - 分组着染 `0.07`（浅色 `0.04`）、边框混合 28%；筛选淡化实测 `0.32`（9 节点 / 1 边）；
  - 透明 SVG 封面在深色下垫 `rgb(233,237,244)` 浅底并 `brightness(0.94)`，浅色保持 `rgb(241,243,247)`；
  - 三种宽度顶栏均 44px 单行、0 横向溢出，菜单层清晰可辨；全程 0 console error。
- **截图**：`/home/ljl/dsh/forfun/weaveflow-previews/stage8-dark-{480,760,1440}-{light,dark}.png`、`stage8-dark-stickies-1440.png`、`stage8-dark-focus-1440.png`。

---

## 14. 画布性能基准

可复跑的画布性能基准（`tests/e2e/perf-canvas.mjs`，零依赖 CDP harness）。用于 Stage 9 画布渲染重构的前后对比；数值为 headless Chrome 单机实测，性能项仅供参考，功能断言决定退出码。

### 14.1 口径

- **点击 → 绘制**：CDP `Input.dispatchMouseEvent` 按下/抬起卡片，页面内从真实 `pointerup` 到双 `requestAnimationFrame`（含 2 个帧周期）的耗时；30 张不同卡片（跨 6 个分组）。
- **点击首帧**：同一事件到首个 `requestAnimationFrame` 的耗时（不含双帧等待）。
- **单次点击 DOM 变更**：`.react-flow__viewport` 上的 `MutationObserver`（childList + attributes + characterData）在点击窗口内记录的 mutation 条数，近似表示选择态重渲染规模。
- **拖拽帧间隔**：卡片拖 40px / 8 步（16ms 间隔），页面内常驻 rAF 采样器记录帧时间戳；4 次拖拽合并统计，并记录拖拽期间视口 `transform` 的帧间最大跳变。
- **缩放/平移 FPS**：60 次滚轮（缩出 30 → 缩入 30，deltaY=±18）与 40 次中键拖拽移动（两轮），`FPS = 1000 / 中位帧间隔`。
- 固定面板 480×860（真实侧栏宽度），画布字体/缩放策略与生产一致；夹具每次运行删除重建，节点 id/坐标/状态/边完全确定。
- 点击前会先点空白画布取消选中（该构建的单选会触发「依赖链聚焦」，是否已有选中会显著影响 mutation 条数，因此以中位/P95 同时报告；该指标为参考量，不作为通过条件）。

> 解读：全量渲染（≤150 节点）时，选中任意节点会让「依赖链暗化」作用于其余全部卡片/连线，DOM 变更计数与「当时是否已有选中」高度相关，不能单独当作重渲染次数；React 层稳定性以 `tests/web-ui/stage10-canvas-perf.test.ts` 的对象引用断言为准。真正反映体感的是点击→绘制 P95 与拖拽/缩放/平移帧 P95（见 14.3 表）。

### 14.2 基线（重构前，`label=before`，2026-12-19 00:44:22）

- 环境：commit `4c9e687` · 共享 dist/client `5,163,106 B` @ `2026-12-19 00:39:55` · Chrome Chrome/158.0.8127.88 · DSH `http://127.0.0.1:3081` · 面板 480×860 · 实际客户端 bundle 为 `/tmp/wf-pre/dist/client/client.js`（5,094,594 B，sha256 71ed7cbe573d6fcc…）
- 说明：基线通过 `--client-bundle=` 经 CDP `Fetch` 仅替换 `dsh-weaveflow/client.js` 返回体（同一旧提交构建）；Host、其他插件与页面壳均未替换。
- 夹具：100 节点 / 150 边（40 条带标签）/ 6 分组 / 10 便签；工作区 `/tmp/weaveflow-perf-ws`；画板 `e2e-perf-canvas`；夹具构建 2595 ms
- 渲染规模：`.cc-rf-card-node` = 100，`.react-flow__node` = 116，`.react-flow__edge` = 150

| 指标 | 样本 | 中位 | P95 | 最大 | 口径 |
| --- | --- | --- | --- | --- | --- |
| 点击 → 绘制（ms） | 30 | 21.1 | 51.8 | 81.6 |  pointerup → 双 rAF（含 2 帧） |
| 点击首帧（ms） | 30 | 4 | 20.2 | 31.6 |  pointerup → 首个 rAF |
| 单次点击视图 DOM 变更（条） | 30 | 89 | 375 | 383 |  MutationObserver：childList+attributes+characterData |
| 拖拽帧间隔（ms） | 74 | 16.7 | 33.3 | 50.1 |  40px / 8 步 × 4 次 |
| 拖拽期间视口 transform 跳变（px） | — | — | — | 0 |  应保持 0（auto-pan 关闭） |
| 滚轮缩放帧间隔（ms） | 559 | 16.7 | 33.3 | 216.6 |  60 事件，FPS 59.9 |
| 中键平移帧间隔（ms） | 146 | 16.7 | 33.4 | 83.3 |  40 移动 × 2 轮，FPS 59.9 |
| 渲染卡片数（DOM） | — | 100 / 116 | — | — |  卡片 / 全部 React Flow 节点 |

### 14.3 重构后（`label=after`，2026-12-19 01:02:31）

- 环境：commit `4c9e687` · 共享 dist/client `5,162,797 B` @ `2026-12-19 00:55:35` · Chrome Chrome/158.0.8127.88 · DSH `http://127.0.0.1:3081` · 面板 480×860
- 夹具：100 节点 / 150 边（40 条带标签）/ 6 分组 / 10 便签；工作区 `/tmp/weaveflow-perf-ws`；画板 `e2e-perf-canvas`；夹具构建 528 ms
- 渲染规模：`.cc-rf-card-node` = 100，`.react-flow__node` = 116（按需渲染后 DOM 节点数会小于夹具规模）

| 指标 | 样本 | 中位 | P95 | 最大 | 口径 | 对比基线 |
| --- | --- | --- | --- | --- | --- | --- |
| 点击 → 绘制（ms） | 30 | 24.9 | 28 | 28.2 |  pointerup → 双 rAF（含 2 帧） | 相对基线：+18.0% / P95 -45.9% |
| 点击首帧（ms） | 30 | 8.3 | 11.4 | 11.7 |  pointerup → 首个 rAF | 相对基线：+107.5% / P95 -43.6% |
| 单次点击视图 DOM 变更（条） | 30 | 304 | 305 | 305 |  MutationObserver：childList+attributes+characterData | 相对基线：+241.6% / P95 -18.7% |
| 拖拽帧间隔（ms） | 78 | 16.7 | 16.8 | 33.3 |  40px / 8 步 × 4 次 | 相对基线：0.0% / P95 -49.5% |
| 拖拽期间视口 transform 跳变（px） | — | — | — | 0 |  应保持 0（auto-pan 关闭） | 相对基线：— / P95 — |
| 滚轮缩放帧间隔（ms） | 530 | 16.7 | 16.8 | 116.7 |  60 事件，FPS 59.9 | 相对基线：0.0% / P95 -49.5% |
| 中键平移帧间隔（ms） | 158 | 16.7 | 16.7 | 50 |  40 移动 × 2 轮，FPS 59.9 | 相对基线：0.0% / P95 -50.0% |
| 渲染卡片数（DOM） | — | 100 / 116 | — | — |  卡片 / 全部 React Flow 节点 | 相对基线：— / P95 — |

### 14.4 功能断言（决定退出码）

**`label=before` · 2026-12-19 00:44:22 · PASS**

- ✅ 画布已渲染节点（非空白）
- ✅ 卡片渲染数量 > 0
- ✅ 100 张卡片全部渲染（当前 onlyRenderVisibleElements=false）
- ✅ 拖拽卡片时视口 transform 不变（auto-pan 仍关闭）
- ✅ 拖拽后卡片仍跟随指针移动
- ✅ 30 次卡片点击均命中并完成绘制
- ✅ 中键拖拽仍能平移画布
- ✅ 滚轮仍能缩放画布
- ✅ 无 console error / 未捕获异常

**`label=after` · 2026-12-19 01:02:31 · PASS**

- ✅ 画布已渲染节点（非空白）
- ✅ 卡片渲染数量 > 0
- ✅ 100 张卡片全部渲染（当前 onlyRenderVisibleElements=false）
- ✅ 拖拽卡片时视口 transform 不变（auto-pan 仍关闭）
- ✅ 拖拽后卡片仍跟随指针移动
- ✅ 30 次卡片点击均命中并完成绘制
- ✅ 中键拖拽仍能平移画布
- ✅ 滚轮仍能缩放画布
- ✅ 无 console error / 未捕获异常

### 14.5 截图（本地证据，不纳入 Git）

- `tests/e2e/screenshots/stage9-perf-click.png`：点击选中态
- `tests/e2e/screenshots/stage9-perf-pan.png`：缩放/平移后

### 14.6 复现

```bash
# 前置：dsh web 已运行 + 插件已安装/构建（pnpm build）
node tests/e2e/perf-canvas.mjs                    # 基线（label=before）
node tests/e2e/perf-canvas.mjs --label=after      # 重构后，自动对比基线
node tests/e2e/perf-canvas.mjs --url=http://127.0.0.1:3080 --no-report --json

# 共享工作树已被重构重构建时，仍可复测重构前基线（示例：4c9e687）
git archive 4c9e687 | tar -x -C /tmp/wf-pre && ln -s "$PWD/node_modules" /tmp/wf-pre/node_modules
ln -s "$PWD/packages/core/node_modules" /tmp/wf-pre/packages/core/node_modules
ln -s "$PWD/packages/web-ui/node_modules" /tmp/wf-pre/packages/web-ui/node_modules
(cd /tmp/wf-pre && node scripts/build.mjs)
node tests/e2e/perf-canvas.mjs --label=before --client-bundle=/tmp/wf-pre/dist/client/client.js
```

可选环境变量：`DSH_E2E_URL`、`DSH_E2E_TOKEN`、`DSH_E2E_CHROME`、`DSH_E2E_WORKSPACE`、`DSH_E2E_SESSION`、`DSH_E2E_PERF_BOARD`。夹具默认建在 `/tmp/weaveflow-perf-ws`，只操作该工作区的 `e2e-perf-canvas` 画板。

`--client-bundle=<path>` 仅通过 CDP `Fetch` 拦截 `dsh-weaveflow/client.js` 请求并用指定构建替换返回体（Host、其他插件与页面壳不变），用于在共享工作树被并发重构重构建后仍可对比同一提交的旧客户端。

- 注意：本项目画布依赖真实 `dsh web` 会话；headless Chrome 通过启动令牌换 Cookie 登录，不改动用户会话与画板。
- 注意：单机 headless 数值受 CPU 调度与后台负载影响，比较「同一构建内基线与重构后」时应使用同一台机器、同一 Chrome 版本；建议各跑 2 次取中位。

<!-- perf-json:start -->
```json
{
  "updatedAt": "2026-12-19 01:02:31",
  "runs": {
    "before": {
      "label": "before",
      "at": "2026-12-19 00:44:22",
      "commit": "4c9e687",
      "server": "http://127.0.0.1:3081",
      "chrome": "Chrome/158.0.8127.88",
      "node": "v26.15.0",
      "platform": "linux x64",
      "panel": {
        "width": 480,
        "height": 860
      },
      "workspace": "/tmp/weaveflow-perf-ws",
      "boardId": "e2e-perf-canvas",
      "sessionId": "session-e2e-perf-0001",
      "clientBytes": 5163106,
      "clientMtime": "2026-12-19 00:39:55",
      "clientBundle": {
        "path": "/tmp/wf-pre/dist/client/client.js",
        "bytes": 5094594,
        "sha256Prefix": "71ed7cbe573d6fcc"
      },
      "fixture": {
        "nodes": 100,
        "edges": 150,
        "groups": 6,
        "stickies": 10,
        "labeledEdges": 40,
        "setupMs": 2595
      },
      "rendered": {
        "cards": 100,
        "nodes": 116,
        "edges": 150,
        "stickies": 10,
        "groups": 6
      },
      "renderedAfter": {
        "cards": 100,
        "nodes": 116,
        "edges": 150,
        "stickies": 10,
        "groups": 6
      },
      "click": {
        "samples": 30,
        "paintMs": {
          "n": 30,
          "min": 16.6,
          "median": 21.1,
          "p95": 51.8,
          "max": 81.6,
          "mean": 25.2
        },
        "firstFrameMs": {
          "n": 30,
          "min": -13.1,
          "median": 4,
          "p95": 20.2,
          "max": 31.6,
          "mean": 4.7
        },
        "mutations": {
          "n": 30,
          "min": 15,
          "median": 89,
          "p95": 375,
          "max": 383,
          "mean": 144.8
        },
        "samplesDetail": [
          {
            "id": "perf_012",
            "hit": "cc-card-summary",
            "paintMs": 21.4,
            "firstFrameMs": 4.9,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_018",
            "hit": "cc-card-reason-text",
            "paintMs": 20.3,
            "firstFrameMs": 3.7,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_078",
            "hit": "cc-card-summary",
            "paintMs": 23.2,
            "firstFrameMs": 6.6,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_084",
            "hit": "cc-card-summary",
            "paintMs": 21.3,
            "firstFrameMs": 4.7,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_090",
            "hit": "cc-card-reason-text",
            "paintMs": 19.8,
            "firstFrameMs": 3.2,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_096",
            "hit": "cc-card-summary",
            "paintMs": 24.1,
            "firstFrameMs": 7.4,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_025",
            "hit": "cc-card-main",
            "paintMs": 20.5,
            "firstFrameMs": 3.9,
            "mutations": 93,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_031",
            "hit": "cc-card-reason-text",
            "paintMs": 21.9,
            "firstFrameMs": 5.3,
            "mutations": 89,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_037",
            "hit": "cc-card-summary",
            "paintMs": 21.1,
            "firstFrameMs": 4.6,
            "mutations": 89,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_043",
            "hit": "cc-card-summary",
            "paintMs": 20,
            "firstFrameMs": 3.4,
            "mutations": 89,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_050",
            "hit": "cc-card-summary",
            "paintMs": 22,
            "firstFrameMs": 5.5,
            "mutations": 239,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_056",
            "hit": "cc-card-summary",
            "paintMs": 16.6,
            "firstFrameMs": 0,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_062",
            "hit": "cc-card-main",
            "paintMs": 18.3,
            "firstFrameMs": 1.8,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_068",
            "hit": "cc-card-summary",
            "paintMs": 22.2,
            "firstFrameMs": 5.6,
            "mutations": 231,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_003",
            "hit": "cc-card-main",
            "paintMs": 21.9,
            "firstFrameMs": 5.3,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_009",
            "hit": "cc-card-summary",
            "paintMs": 36.9,
            "firstFrameMs": 20.2,
            "mutations": 239,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_015",
            "hit": "cc-card-summary",
            "paintMs": 81.6,
            "firstFrameMs": 31.6,
            "mutations": 383,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_021",
            "hit": "cc-card-summary",
            "paintMs": 20.1,
            "firstFrameMs": 3.4,
            "mutations": 93,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_075",
            "hit": "cc-card-summary",
            "paintMs": 20.8,
            "firstFrameMs": 4.1,
            "mutations": 15,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_081",
            "hit": "cc-card-main",
            "paintMs": 20.1,
            "firstFrameMs": 3.5,
            "mutations": 17,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_087",
            "hit": "cc-card-main",
            "paintMs": 18.7,
            "firstFrameMs": 2.1,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_093",
            "hit": "cc-card-summary",
            "paintMs": 20.1,
            "firstFrameMs": -13.1,
            "mutations": 229,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_028",
            "hit": "cc-card-summary",
            "paintMs": 20.4,
            "firstFrameMs": 3.8,
            "mutations": 89,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_034",
            "hit": "cc-card-main",
            "paintMs": 39.7,
            "firstFrameMs": 6.4,
            "mutations": 375,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_040",
            "hit": "cc-card-summary",
            "paintMs": 29.9,
            "firstFrameMs": -3.4,
            "mutations": 85,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_046",
            "hit": "cc-card-reason-text",
            "paintMs": 17.1,
            "firstFrameMs": 0.5,
            "mutations": 78,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_053",
            "hit": "cc-card-main",
            "paintMs": 51.8,
            "firstFrameMs": 1.8,
            "mutations": 231,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_059",
            "hit": "cc-card-main",
            "paintMs": 21.7,
            "firstFrameMs": 5.1,
            "mutations": 239,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_065",
            "hit": "cc-card-summary",
            "paintMs": 20.6,
            "firstFrameMs": 4,
            "mutations": 27,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          },
          {
            "id": "perf_071",
            "hit": "cc-card-summary",
            "paintMs": 21.6,
            "firstFrameMs": 5,
            "mutations": 28,
            "cleared": false,
            "selectedBefore": 1,
            "selectedAfter": 1
          }
        ]
      },
      "drag": {
        "runs": 4,
        "frames": {
          "n": 74,
          "min": 16.5,
          "median": 16.7,
          "p95": 33.3,
          "max": 50.1,
          "mean": 19.1
        },
        "viewportJumpMaxPx": 0,
        "viewportMoved": false,
        "screenDx": [
          35,
          35,
          35,
          35
        ]
      },
      "zoom": {
        "events": 60,
        "intervals": {
          "n": 559,
          "min": 16.5,
          "median": 16.7,
          "p95": 33.3,
          "max": 216.6,
          "mean": 18.9
        },
        "fps": 59.9,
        "droppedFrames": 38,
        "zoomChanged": true,
        "zoomSpan": [
          0.453,
          0.453
        ],
        "zoomRange": [
          {
            "from": 0.86,
            "to": 0.86
          },
          {
            "from": 0.86,
            "to": 0.86
          }
        ],
        "longTasks": {
          "n": 5,
          "min": 69,
          "median": 165,
          "p95": 227,
          "max": 227,
          "mean": 160.2
        }
      },
      "pan": {
        "moves": 80,
        "intervals": {
          "n": 146,
          "min": 16.6,
          "median": 16.7,
          "p95": 33.4,
          "max": 83.3,
          "mean": 20.3
        },
        "fps": 59.9,
        "droppedFrames": 23,
        "panned": true,
        "movePx": [
          58,
          58
        ],
        "longTasks": {
          "n": 4,
          "min": 74,
          "median": 75,
          "p95": 85,
          "max": 85,
          "mean": 78
        }
      },
      "longTasks": {
        "zoom": {
          "n": 5,
          "min": 69,
          "median": 165,
          "p95": 227,
          "max": 227,
          "mean": 160.2
        },
        "pan": {
          "n": 4,
          "min": 74,
          "median": 75,
          "p95": 85,
          "max": 85,
          "mean": 78
        }
      },
      "checks": [
        {
          "label": "画布已渲染节点（非空白）",
          "pass": true,
          "detail": {
            "cards": 100,
            "nodes": 116
          }
        },
        {
          "label": "卡片渲染数量 > 0",
          "pass": true,
          "detail": {
            "cards": 100
          }
        },
        {
          "label": "100 张卡片全部渲染（当前 onlyRenderVisibleElements=false）",
          "pass": true,
          "detail": {
            "cards": 100
          }
        },
        {
          "label": "拖拽卡片时视口 transform 不变（auto-pan 仍关闭）",
          "pass": true,
          "detail": {
            "moved": false,
            "jumpPx": 0
          }
        },
        {
          "label": "拖拽后卡片仍跟随指针移动",
          "pass": true,
          "detail": {
            "screenDx": [
              35,
              35,
              35,
              35
            ]
          }
        },
        {
          "label": "30 次卡片点击均命中并完成绘制",
          "pass": true,
          "detail": {
            "samples": 30
          }
        },
        {
          "label": "中键拖拽仍能平移画布",
          "pass": true
        },
        {
          "label": "滚轮仍能缩放画布",
          "pass": true,
          "detail": {
            "zoomRange": [
              {
                "from": 0.86,
                "to": 0.86
              },
              {
                "from": 0.86,
                "to": 0.86
              }
            ]
          }
        },
        {
          "label": "无 console error / 未捕获异常",
          "pass": true,
          "detail": {
            "errors": [],
            "exceptions": []
          }
        }
      ],
      "pass": true,
      "elapsedMs": 114346,
      "notes": []
    },
    "after": {
      "label": "after",
      "at": "2026-12-19 01:02:31",
      "commit": "4c9e687",
      "server": "http://127.0.0.1:3081",
      "chrome": "Chrome/158.0.8127.88",
      "node": "v26.15.0",
      "platform": "linux x64",
      "panel": {
        "width": 480,
        "height": 860
      },
      "workspace": "/tmp/weaveflow-perf-ws",
      "boardId": "e2e-perf-canvas",
      "sessionId": "session-e2e-perf-0001",
      "clientBytes": 5162797,
      "clientMtime": "2026-12-19 00:55:35",
      "clientBundle": null,
      "fixture": {
        "nodes": 100,
        "edges": 150,
        "groups": 6,
        "stickies": 10,
        "labeledEdges": 40,
        "setupMs": 528
      },
      "rendered": {
        "cards": 100,
        "nodes": 116,
        "edges": 150,
        "stickies": 10,
        "groups": 6
      },
      "renderedAfter": {
        "cards": 100,
        "nodes": 116,
        "edges": 150,
        "stickies": 10,
        "groups": 6
      },
      "click": {
        "samples": 30,
        "paintMs": {
          "n": 30,
          "min": 14.7,
          "median": 24.9,
          "p95": 28,
          "max": 28.2,
          "mean": 24.1
        },
        "firstFrameMs": {
          "n": 30,
          "min": 0,
          "median": 8.3,
          "p95": 11.4,
          "max": 11.7,
          "mean": 7.6
        },
        "mutations": {
          "n": 30,
          "min": 13,
          "median": 304,
          "p95": 305,
          "max": 305,
          "mean": 236.3
        },
        "samplesDetail": [
          {
            "id": "perf_012",
            "hit": "cc-card-summary",
            "paintMs": 28,
            "firstFrameMs": 11.4,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_018",
            "hit": "cc-card-main",
            "paintMs": 28.2,
            "firstFrameMs": 11.7,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_078",
            "hit": "cc-card-summary",
            "paintMs": 26.7,
            "firstFrameMs": 10.1,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_084",
            "hit": "cc-card-summary",
            "paintMs": 23,
            "firstFrameMs": 6.4,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_090",
            "hit": "cc-card-main",
            "paintMs": 25.3,
            "firstFrameMs": 8.7,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_096",
            "hit": "cc-card-summary",
            "paintMs": 14.7,
            "firstFrameMs": 0,
            "mutations": 15,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_025",
            "hit": "cc-card-main",
            "paintMs": 27.4,
            "firstFrameMs": 10.8,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_031",
            "hit": "cc-card-main",
            "paintMs": 23.4,
            "firstFrameMs": 6.8,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_037",
            "hit": "cc-card-summary",
            "paintMs": 27.4,
            "firstFrameMs": 10.8,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_043",
            "hit": "cc-card-summary",
            "paintMs": 24.3,
            "firstFrameMs": 7.7,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_050",
            "hit": "cc-card-summary",
            "paintMs": 20.1,
            "firstFrameMs": 3.5,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_056",
            "hit": "cc-card-summary",
            "paintMs": 19.6,
            "firstFrameMs": 3.1,
            "mutations": 14,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_062",
            "hit": "cc-card-main",
            "paintMs": 27.1,
            "firstFrameMs": 10.5,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_068",
            "hit": "cc-card-summary",
            "paintMs": 17.8,
            "firstFrameMs": 1.3,
            "mutations": 14,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_003",
            "hit": "cc-card-main",
            "paintMs": 25.4,
            "firstFrameMs": 8.8,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_009",
            "hit": "cc-card-summary",
            "paintMs": 14.8,
            "firstFrameMs": 0,
            "mutations": 14,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_015",
            "hit": "cc-card-summary",
            "paintMs": 27.1,
            "firstFrameMs": 10.5,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_021",
            "hit": "cc-card-summary",
            "paintMs": 21.6,
            "firstFrameMs": 5.1,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_075",
            "hit": "cc-card-summary",
            "paintMs": 26.1,
            "firstFrameMs": 9.5,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_081",
            "hit": "cc-card-main",
            "paintMs": 23.6,
            "firstFrameMs": 7.1,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_087",
            "hit": "cc-card-main",
            "paintMs": 21.3,
            "firstFrameMs": 4.7,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_093",
            "hit": "cc-card-summary",
            "paintMs": 26.9,
            "firstFrameMs": 10.2,
            "mutations": 14,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_028",
            "hit": "cc-card-summary",
            "paintMs": 26.9,
            "firstFrameMs": 10.3,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_034",
            "hit": "cc-card-main",
            "paintMs": 26.9,
            "firstFrameMs": 10.3,
            "mutations": 13,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_040",
            "hit": "cc-card-summary",
            "paintMs": 25.9,
            "firstFrameMs": 9.3,
            "mutations": 305,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_046",
            "hit": "cc-card-main",
            "paintMs": 24.8,
            "firstFrameMs": 8.1,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_053",
            "hit": "cc-card-main",
            "paintMs": 24.7,
            "firstFrameMs": 8.1,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_059",
            "hit": "cc-card-main",
            "paintMs": 25.8,
            "firstFrameMs": 9.2,
            "mutations": 14,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_065",
            "hit": "cc-card-summary",
            "paintMs": 22.4,
            "firstFrameMs": 5.7,
            "mutations": 303,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          },
          {
            "id": "perf_071",
            "hit": "cc-card-summary",
            "paintMs": 24.9,
            "firstFrameMs": 8.3,
            "mutations": 304,
            "cleared": true,
            "selectedBefore": 0,
            "selectedAfter": 1
          }
        ]
      },
      "drag": {
        "runs": 4,
        "frames": {
          "n": 78,
          "min": 16.5,
          "median": 16.7,
          "p95": 16.8,
          "max": 33.3,
          "mean": 16.9
        },
        "viewportJumpMaxPx": 0,
        "viewportMoved": false,
        "screenDx": [
          35.3,
          35.3,
          35.3,
          35.3
        ]
      },
      "zoom": {
        "events": 60,
        "intervals": {
          "n": 530,
          "min": 16.5,
          "median": 16.7,
          "p95": 16.8,
          "max": 116.7,
          "mean": 17.6
        },
        "fps": 59.9,
        "droppedFrames": 12,
        "zoomChanged": true,
        "zoomSpan": [
          0.453,
          0.453
        ],
        "zoomRange": [
          {
            "from": 0.86,
            "to": 0.86
          },
          {
            "from": 0.86,
            "to": 0.86
          }
        ],
        "longTasks": {
          "n": 4,
          "min": 102,
          "median": 106,
          "p95": 122,
          "max": 122,
          "mean": 112
        }
      },
      "pan": {
        "moves": 80,
        "intervals": {
          "n": 158,
          "min": 16.6,
          "median": 16.7,
          "p95": 16.7,
          "max": 50,
          "mean": 17.1
        },
        "fps": 59.9,
        "droppedFrames": 3,
        "panned": true,
        "movePx": [
          58,
          58
        ],
        "longTasks": {
          "n": 1,
          "min": 52,
          "median": 52,
          "p95": 52,
          "max": 52,
          "mean": 52
        }
      },
      "longTasks": {
        "zoom": {
          "n": 4,
          "min": 102,
          "median": 106,
          "p95": 122,
          "max": 122,
          "mean": 112
        },
        "pan": {
          "n": 1,
          "min": 52,
          "median": 52,
          "p95": 52,
          "max": 52,
          "mean": 52
        }
      },
      "checks": [
        {
          "label": "画布已渲染节点（非空白）",
          "pass": true,
          "detail": {
            "cards": 100,
            "nodes": 116
          }
        },
        {
          "label": "卡片渲染数量 > 0",
          "pass": true,
          "detail": {
            "cards": 100
          }
        },
        {
          "label": "100 张卡片全部渲染（当前 onlyRenderVisibleElements=false）",
          "pass": true,
          "detail": {
            "cards": 100
          }
        },
        {
          "label": "拖拽卡片时视口 transform 不变（auto-pan 仍关闭）",
          "pass": true,
          "detail": {
            "moved": false,
            "jumpPx": 0
          }
        },
        {
          "label": "拖拽后卡片仍跟随指针移动",
          "pass": true,
          "detail": {
            "screenDx": [
              35.3,
              35.3,
              35.3,
              35.3
            ]
          }
        },
        {
          "label": "30 次卡片点击均命中并完成绘制",
          "pass": true,
          "detail": {
            "samples": 30
          }
        },
        {
          "label": "中键拖拽仍能平移画布",
          "pass": true
        },
        {
          "label": "滚轮仍能缩放画布",
          "pass": true,
          "detail": {
            "zoomRange": [
              {
                "from": 0.86,
                "to": 0.86
              },
              {
                "from": 0.86,
                "to": 0.86
              }
            ]
          }
        },
        {
          "label": "无 console error / 未捕获异常",
          "pass": true,
          "detail": {
            "errors": [],
            "exceptions": []
          }
        }
      ],
      "pass": true,
      "elapsedMs": 66011,
      "notes": []
    }
  }
}
```
<!-- perf-json:end -->

## 15. 画布跟手度与回看闭环验收（2026-12-19）

在 `bab1d49` 构建（`dist/client` 5,162,797 B）上执行，全部通过：

| 用例 | 结果 | 关键数据 |
| --- | --- | --- |
| 拖拽落位 + 对齐辅助线 | 8/8 | 卡片拖 40px 落位 `x 320→411`；拖动中出现 3 条 `.cc-helper-line`，松手清零 |
| 方向键微调合并 | 8/8 | 连续 5 次方向键：`rev 3→4`（恰 1 个 rev），节点位移 5px |
| 触控板模式 | 8/8 | 底坞 `[data-pan-mode]` 切换后 `localStorage['dsh.weaveflow.panMode']='trackpad'`，`aria-pressed=true` |
| 单击重绘预算 | 8/8 | 小画板单击 30 条 viewport DOM 变更（全量重建基线 ~89） |
| 协同待办条 | 11/11 | `🔔 3 处待回看 · 提议 1 · 待审 1 · 异常 1`；上一处/下一处 `proposal → gate`；就地驳回后节点 `status=blocked` |
| 命令面板 | 11/11 | 未输入时分组为 board/view/action；输入「节点 7」筛出 `node:n17…` |
| 按需渲染策略 | 11/11 | 100 节点全量渲染 100；160 节点画板仅挂载 54 个卡片（阈值 150） |
| 响应式 × 主题 | 13/13 | 480 / 760 / 1440 × 浅/深：顶栏 44px、无横向溢出、待办条与命令面板均不溢出、命令面板宽 458→549px |
| 拖拽稳定性 | PASS | `drag-stability.mjs`：拖分组边框时视口 `transform` 完全不动 |

> 说明：`gate_decision` 驳回写入 `blocker_reason` 在源码与 core 测试（`tests/core/stage12-gate-reject-reason.test.ts`）中已覆盖；本机正在运行的 DSH Host 进程启动于 2026-12-17，加载的是旧版插件模块，因此“就地驳回后面板上直接看到原因”需重启 Host（`dsh web`）后生效，属于运行时缓存，不是代码缺陷。
