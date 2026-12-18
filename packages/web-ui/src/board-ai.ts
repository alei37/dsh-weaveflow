/**
 * Pure prompt builder for the 「让 AI 生成初始工作流」 create-board mode
 * (Stage 3.3). The modal inserts this text into the current session composer;
 * the agent then calls `canvas_create_board` + `canvas_auto_layout` once.
 */

/** Suggested stage outline offered in the prompt (users/agents may rename). */
export const AI_WORKFLOW_STAGES: readonly string[] = ['规划', '执行', '验收']

export interface AiWorkflowPromptInput {
  /** Board title typed in the modal (may be empty). */
  title?: string | null
  /** Board id typed in the modal (may be empty → the agent picks one). */
  boardId?: string | null
}

function collapse(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * Structured, copy-pasteable prompt. Always mentions:
 *  - the workspace-relative board title / id when filled,
 *  - the stage outline (规划 → 执行 → 验收),
 *  - a single `canvas_create_board` call with groups/nodes/edges followed by
 *    `canvas_auto_layout`,
 *  - the BOARD.md / layout.json semantics.
 */
export function buildAiWorkflowPrompt(input: AiWorkflowPromptInput = {}): string {
  const title = collapse(input.title)
  const boardId = collapse(input.boardId)
  const stages = AI_WORKFLOW_STAGES.map((stage, index) => `${index + 1}. ${stage}`).join('\n')
  return [
    '请用 canvas_create_board 一次性创建一张协作工作流画板，并自动排布。',
    '',
    '## 画板',
    `- 标题：${title || '（未填写，请按目标自拟）'}`,
    `- 画板 ID：${boardId || '（未填写，请生成小写字母/数字/连字符的 id）'}`,
    `- 工作区相对位置：workflows/${boardId || '<board-id>'}/BOARD.md 与同目录 layout.json`,
    '',
    '## 建议阶段（可增删或改名）',
    stages,
    '',
    '## 操作要求',
    '1. 只调用一次 canvas_create_board，直接传入 groups / nodes / edges（或 template）完成初始工作流，不要先建空板再逐个 patch 补节点。',
    '2. 创建后立即调用 canvas_auto_layout 整理分组排版，保证节点在分组内且互不重叠。',
    '3. 保持插件语义：BOARD.md 是画板清单，layout.json 保存布局；节点正文可引用工作区里的 Markdown 文件，不要手写这两个文件。',
    '4. 完成后回报画板 id、节点数量与建议的下一步。',
  ].join('\n')
}