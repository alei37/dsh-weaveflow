/** Board creation, rename, and markdown file picker modals. */
import React, { useEffect, useMemo, useState } from 'react'
import type { BoardListing, BoardMeta } from '@dsh-weaveflow/core/protocol'
import { Modal, Spinner } from './ui'
import { IconAlert, IconAt, IconFile, IconPlus, IconSearch, IconX } from './icons'
import { cn, copyText } from './util'
import { AI_WORKFLOW_STAGES, buildAiWorkflowPrompt } from './board-ai'
import { insertIntoComposer } from './dsh'
import { pushToast } from './toast'
import type { CanvasStore } from './store'

/* ---------------------------- File picker ------------------------------ */

export interface PickedFile {
  path: string
  title?: string
  size?: number
  mtime?: number
}

export interface FilePickerModalProps {
  title?: string
  subtitle?: string
  files: PickedFile[]
  loading: boolean
  error?: string | null
  multiple?: boolean
  confirmLabel?: string
  busy?: boolean
  onRetry?: () => void
  onClose: () => void
  onPick: (paths: string[]) => void | Promise<void>
}

export function FilePickerModal({
  title = '选择工作区里的 Markdown 文件',
  subtitle = '只会列出工作区内的 .md 文件；相对路径以工作区根目录为准。',
  files,
  loading,
  error,
  multiple = true,
  confirmLabel,
  busy = false,
  onRetry,
  onClose,
  onPick,
}: FilePickerModalProps) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string[]>([])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return files
    return files.filter((file) => file.path.toLowerCase().includes(needle) || (file.title ?? '').toLowerCase().includes(needle))
  }, [files, query])

  useEffect(() => {
    // Drop selections that disappeared after a reload.
    setSelected((prev) => prev.filter((path) => files.some((file) => file.path === path)))
  }, [files])

  const toggle = (path: string) => {
    setSelected((prev) => {
      if (multiple) return prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]
      return prev.includes(path) ? [] : [path]
    })
  }

  const footer = (
    <div className="cc-modal-actions">
      <span className="cc-modal-foot-info">已选 {selected.length} 个文件</span>
      <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={busy}>
        取消
      </button>
      <button
        type="button"
        className="cc-btn cc-btn-primary"
        disabled={selected.length === 0 || busy}
        onClick={() => void onPick(selected)}
      >
        {busy ? <Spinner size={13} /> : <IconPlus size={14} />}
        {confirmLabel ?? (multiple ? `选择 ${selected.length} 个文件` : '选择该文件')}
      </button>
    </div>
  )

  return (
    <Modal title={title} subtitle={subtitle} icon={<IconFile size={18} />} onClose={onClose} width={600} className="cc-filepicker-modal" footer={footer}>
      <div className="cc-filepicker">
        <div className="cc-search-box">
          <IconSearch size={14} />
          <input
            className="cc-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="按路径或标题筛选…"
            aria-label="筛选 Markdown 文件"
          />
          {query ? (
            <button type="button" className="cc-search-clear" onClick={() => setQuery('')} aria-label="清空筛选">
              <IconX size={12} />
            </button>
          ) : null}
        </div>

        {loading ? (
          <div className="cc-filepicker-state">
            <Spinner size={16} /> 正在扫描工作区…
          </div>
        ) : error ? (
          <div className="cc-filepicker-state cc-filepicker-error">
            <IconAlert size={14} />
            <span>{error}</span>
            {onRetry ? (
              <button type="button" className="cc-btn cc-btn-sm" onClick={onRetry}>
                重试
              </button>
            ) : null}
          </div>
        ) : filtered.length === 0 ? (
          <div className="cc-filepicker-state">
            {files.length === 0 ? '工作区里没有找到 Markdown 文件。' : '没有匹配的文件，换个关键词试试。'}
          </div>
        ) : (
          <div className="cc-filepicker-list" role="listbox" aria-multiselectable={multiple}>
            {filtered.map((file) => {
              const checked = selected.includes(file.path)
              return (
                <button
                  type="button"
                  key={file.path}
                  role="option"
                  aria-selected={checked}
                  className={cn('cc-file-row', checked && 'cc-file-row-selected')}
                  onClick={() => toggle(file.path)}
                >
                  <span className={cn('cc-file-check', checked && 'cc-file-check-on')}>{checked ? '✓' : ''}</span>
                  <span className="cc-file-row-main">
                    <span className="cc-file-row-path">{file.path}</span>
                    {file.title ? <span className="cc-file-row-title">{file.title}</span> : null}
                  </span>
                  {typeof file.size === 'number' ? <span className="cc-file-row-size">{formatSize(file.size)}</span> : null}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/* --------------------------- Create board ------------------------------ */

export type CreateMode = 'blank' | 'pipeline' | 'files' | 'ai'

export interface CreateBoardModalProps {
  store: CanvasStore
  boards: BoardListing[]
  onClose: () => void
  onCreated: (board: BoardMeta) => void
  /** Initial tile (defaults to 空白); lets tests/deep links open 让 AI 生成. */
  initialMode?: CreateMode
}

export function CreateBoardModal({ store, boards, onClose, onCreated, initialMode = 'blank' }: CreateBoardModalProps) {
  const [title, setTitle] = useState('新画板')
  const [boardId, setBoardId] = useState('')
  const [mode, setMode] = useState<CreateMode>(initialMode)
  const [files, setFiles] = useState<PickedFile[] | null>(null)
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState<string | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [aiError, setAiError] = useState<string | null>(null)
  /** Prompt kept for the copy fallback when composer insertion fails. */
  const [aiPrompt, setAiPrompt] = useState<string | null>(null)

  const loadFiles = () => {
    setFilesLoading(true)
    setFilesError(null)
    store
      .scanFiles()
      .then((list) => setFiles(list))
      .catch((err) => setFilesError(err instanceof Error ? err.message : '扫描文件失败'))
      .finally(() => setFilesLoading(false))
  }

  useEffect(() => {
    if (mode === 'files' && files === null && !filesLoading && !filesError) loadFiles()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const idInvalid = boardId.trim().length > 0 && !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(boardId.trim())
  const titleMissing = title.trim().length === 0
  const filesMissing = mode === 'files' && picked.length === 0
  const canSubmit = !titleMissing && !idInvalid && !filesMissing && !submitting

  const submit = async () => {
    if (!canSubmit || mode === 'ai') return
    setSubmitting(true)
    setError(null)
    try {
      const result = await store.createBoard({
        title: title.trim(),
        id: boardId.trim() || undefined,
        ...(mode === 'files' ? { files: picked } : { template: mode === 'pipeline' ? 'pipeline' : 'blank' }),
      })
      if (result.ok && result.board) {
        onCreated(result.board)
        onClose()
      } else if (!result.ok) {
        setError(result.error?.message ?? '创建画板失败')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const insertAiPrompt = () => {
    const prompt = buildAiWorkflowPrompt({ title, boardId })
    setAiPrompt(prompt)
    const sessionId = store.getState?.().sessionId ?? null
    const outcome = insertIntoComposer(sessionId ?? undefined, prompt)
    if (outcome === 'inserted') {
      setAiError(null)
      pushToast('已把 AI 建板提示词插入当前会话', 'success')
      onClose()
      return
    }
    const message = sessionId
      ? '无法自动填入当前会话输入框，请复制下方提示词发送给 AI。'
      : '当前没有可用的会话输入框，请复制下方提示词发送给 AI。'
    setAiError(message)
    pushToast('插入提示词失败，已提供可复制文本', 'warning')
  }

  const footer = (
    <div className="cc-modal-actions">
      <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={submitting}>
        取消
      </button>
      {mode === 'ai' ? (
        <button
          type="button"
          className="cc-btn cc-btn-primary cc-create-ai-insert"
          data-action="insert-ai-prompt"
          onClick={insertAiPrompt}
        >
          <IconAt size={14} />
          插入提示词到当前会话
        </button>
      ) : (
        <button type="button" className="cc-btn cc-btn-primary" disabled={!canSubmit} onClick={() => void submit()}>
          {submitting ? <Spinner size={13} /> : <IconPlus size={14} />}
          创建画板
        </button>
      )}
    </div>
  )

  const existingIds = new Set((boards ?? []).map((board) => board.id))
  const idCollision = boardId.trim().length > 0 && existingIds.has(boardId.trim())

  return (
    <>
      <Modal
        title="新建协作画板"
        subtitle="画板保存在工作区的 .dsh-canvas/workflows/ 下，节点内容可以来自任意 Markdown 文件。"
        icon={<IconPlus size={18} />}
        onClose={onClose}
        width={560}
        className="cc-create-board-modal"
        footer={footer}
        closable={!submitting}
      >
        <div className="cc-form">
          <div className="cc-assign-grid">
            <label className="cc-field">
              <span className="cc-field-label">画板标题</span>
              <input
                className="cc-input"
                autoFocus
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="例如：数据清洗流水线"
              />
            </label>
            <label className="cc-field">
              <span className="cc-field-label">画板 ID（可选）</span>
              <input
                className="cc-input"
                value={boardId}
                onChange={(event) => setBoardId(event.target.value.toLowerCase())}
                placeholder="留空自动生成"
                spellCheck={false}
              />
            </label>
          </div>
          {idInvalid ? (
            <div className="cc-field-hint cc-field-hint-warn">
              <IconAlert size={11} /> ID 只能包含小写字母、数字、连字符和下划线，且以字母或数字开头。
            </div>
          ) : null}
          {idCollision ? (
            <div className="cc-field-hint cc-field-hint-warn">
              <IconAlert size={11} /> 已存在同 ID 的画板，换一个 ID 或留空自动生成。
            </div>
          ) : null}

          <div className="cc-field">
            <span className="cc-field-label">起始内容</span>
            <div className="cc-choice-row">
              <button
                type="button"
                className={cn('cc-choice', mode === 'blank' && 'cc-choice-active')}
                onClick={() => setMode('blank')}
                aria-pressed={mode === 'blank'}
              >
                <span className="cc-choice-title">空白画板</span>
                <span className="cc-choice-hint">从零开始，双击画布创建节点与便签。</span>
              </button>
              <button
                type="button"
                className={cn('cc-choice', mode === 'pipeline' && 'cc-choice-active')}
                onClick={() => setMode('pipeline')}
                aria-pressed={mode === 'pipeline'}
              >
                <span className="cc-choice-title">流水线模板</span>
                <span className="cc-choice-hint">预置「输入 → 处理 → 质检 → 审批」示例节点。</span>
              </button>
              <button
                type="button"
                className={cn('cc-choice', mode === 'files' && 'cc-choice-active')}
                onClick={() => setMode('files')}
                aria-pressed={mode === 'files'}
              >
                <span className="cc-choice-title">从已有 .md 创建</span>
                <span className="cc-choice-hint">扫描工作区 Markdown 文件并勾选为节点。</span>
              </button>
              <button
                type="button"
                className={cn('cc-choice', mode === 'ai' && 'cc-choice-active')}
                onClick={() => setMode('ai')}
                aria-pressed={mode === 'ai'}
              >
                <span className="cc-choice-title">让 AI 生成初始工作流</span>
                <span className="cc-choice-hint">生成提示词插入当前会话，由 AI 调用 canvas_create_board 建板。</span>
              </button>
            </div>
          </div>

          {mode === 'files' ? (
            <div className="cc-field">
              <span className="cc-field-label">已选文件（{picked.length}）</span>
              {filesLoading ? (
                <div className="cc-inline-loading">
                  <Spinner size={13} /> 正在扫描工作区…
                </div>
              ) : filesError ? (
                <div className="cc-inline-error">
                  <IconAlert size={12} />
                  {filesError}
                  <button type="button" className="cc-link-btn" onClick={loadFiles}>
                    重试
                  </button>
                </div>
              ) : picked.length === 0 ? (
                <div className="cc-muted-text">还没有选择文件。点击下方按钮扫描并勾选要放进画板的 .md。</div>
              ) : (
                <div className="cc-picked-list">
                  {picked.map((path) => (
                    <span className="cc-picked-chip" key={path}>
                      <IconFile size={12} />
                      <span className="cc-picked-path" title={path}>
                        {path}
                      </span>
                      <button
                        type="button"
                        className="cc-picked-remove"
                        onClick={() => setPicked((prev) => prev.filter((item) => item !== path))}
                        aria-label={`移除 ${path}`}
                      >
                        <IconX size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="cc-picked-actions">
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => {
                    if (files === null && !filesLoading) loadFiles()
                    setPickerOpen(true)
                  }}
                >
                  <IconSearch size={13} />
                  选择工作区文件…
                </button>
              </div>
            </div>
          ) : null}

          {mode === 'ai' ? (
            <div className="cc-field cc-create-ai">
              <span className="cc-field-label">让 AI 生成初始工作流</span>
              <div className="cc-create-ai-hint">
                与 <code>canvas_create_board</code> 工具配合：AI 会直接传入 groups / nodes / edges（或 template）一次建板。
              </div>
              <div className="cc-create-ai-hint">
                插入后请在本会话发送提示词；AI 创建完成后会调用 canvas_auto_layout 排版，并保持 BOARD.md / layout.json 语义。
              </div>
              <div className="cc-create-ai-stages" aria-label="建议阶段">
                {AI_WORKFLOW_STAGES.map((stage, index) => (
                  <span className="cc-create-ai-stage" key={stage}>
                    {index > 0 ? <span className="cc-create-ai-arrow" aria-hidden="true">→</span> : null}
                    {stage}
                  </span>
                ))}
              </div>
              {aiError ? (
                <div className="cc-inline-error" role="alert">
                  <IconAlert size={13} />
                  <span>{aiError}</span>
                </div>
              ) : null}
              {aiPrompt ? (
                <div className="cc-create-ai-fallback">
                  <textarea
                    className="cc-create-ai-textarea"
                    readOnly
                    value={aiPrompt}
                    aria-label="AI 建板提示词"
                    rows={6}
                    onFocus={(event) => event.target.select()}
                  />
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => {
                      void copyText(aiPrompt).then((copied) => {
                        pushToast(copied ? '提示词已复制' : '复制失败，请手动选择文本', copied ? 'success' : 'warning')
                      })
                    }}
                  >
                    复制提示词
                  </button>
                </div>
              ) : null}
              <div className="cc-field-hint">不会自动创建画板；创建动作由当前会话里的 AI 完成。</div>
            </div>
          ) : null}

          {error ? (
            <div className="cc-inline-error" role="alert">
              <IconAlert size={13} />
              {error}
            </div>
          ) : null}
        </div>
      </Modal>

      {pickerOpen ? (
        <FilePickerModal
          files={files ?? []}
          loading={filesLoading}
          error={filesError}
          multiple
          confirmLabel={picked.length > 0 ? `确认选择（已选 ${picked.length}）` : '确认选择'}
          onRetry={loadFiles}
          onClose={() => setPickerOpen(false)}
          onPick={(paths) => {
            setPicked(paths)
            setPickerOpen(false)
          }}
        />
      ) : null}
    </>
  )
}

/* ---------------------------- Rename board ----------------------------- */

export interface RenameBoardModalProps {
  store: CanvasStore
  board: BoardListing
  onClose: () => void
  onDone?: () => void
}

export function RenameBoardModal({ store, board, onClose, onDone }: RenameBoardModalProps) {
  const [title, setTitle] = useState(board.title || board.id)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    const next = title.trim()
    if (!next) {
      setError('标题不能为空')
      return
    }
    if (next === (board.title || board.id)) {
      onClose()
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await store.updateBoardMeta(board.id, { title: next })
      if (result.ok) {
        onDone?.()
        onClose()
      } else {
        setError(result.error?.message ?? '重命名失败')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="重命名画板"
      subtitle={`画板 ID：${board.id}（ID 不可修改）`}
      icon={<IconFile size={18} />}
      onClose={onClose}
      width={440}
      footer={
        <div className="cc-modal-actions">
          <button type="button" className="cc-btn cc-btn-ghost" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="cc-btn cc-btn-primary" onClick={() => void submit()} disabled={saving || !title.trim()}>
            {saving ? <Spinner size={13} /> : null}
            保存
          </button>
        </div>
      }
    >
      <div className="cc-form">
        <label className="cc-field">
          <span className="cc-field-label">画板标题</span>
          <input
            className="cc-input"
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submit()
              }
            }}
          />
        </label>
        {error ? (
          <div className="cc-inline-error" role="alert">
            <IconAlert size={13} />
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

