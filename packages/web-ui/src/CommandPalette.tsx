/**
 * Stage 3.2 — 画布快捷命令面板 (Cmd/Ctrl+K).
 *
 * One overlay for 节点/便签 (fuzzy, via `searchBoard`), 画板 switching, 视角
 * filters and 视图/操作 commands. The component is a thin shell over the pure
 * `command-palette.ts` model: it renders the grouped list, keeps the keyboard
 * cursor (`reducePaletteKey`) and dispatches the selected `PaletteAction`
 * through `onRun`. `/` keeps the lightweight quick-locate popover.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BoardListing, BoardSnapshot } from '@dsh-weaveflow/core/protocol'
import { cn } from './util'
import {
  PALETTE_FOOTER_HINT,
  PALETTE_PLACEHOLDER,
  buildPaletteCommands,
  flattenPaletteCommands,
  groupPaletteCommands,
  normalizePaletteIndex,
  paletteEmptyText,
  reducePaletteKey,
  type PaletteCommand,
} from './command-palette'
import { IconSearch } from './icons'

export interface CommandPaletteProps {
  open: boolean
  snapshot: BoardSnapshot | null
  boards?: readonly BoardListing[]
  activeBoardId?: string | null
  viewMode?: 'canvas' | 'list'
  unreadCount?: number
  runningCount?: number
  onClose(): void
  /** Dispatch the command (the panel owns closing + the actual store call). */
  onRun(command: PaletteCommand): void
}

export function CommandPalette({
  open,
  snapshot,
  boards,
  activeBoardId,
  viewMode = 'canvas',
  unreadCount = 0,
  runningCount = 0,
  onClose,
  onRun,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const groups = useMemo(
    () =>
      groupPaletteCommands(
        buildPaletteCommands({
          snapshot,
          boards,
          activeBoardId,
          viewMode,
          query,
          unreadCount,
          runningCount,
        }),
      ),
    [snapshot, boards, activeBoardId, viewMode, query, unreadCount, runningCount],
  )
  const commands = useMemo(() => flattenPaletteCommands(groups), [groups])
  const activeIndex = normalizePaletteIndex(index, commands.length)
  const activeCommand = commands.length > 0 ? commands[activeIndex] ?? null : null

  // Fresh query + focused input every time the palette opens.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setIndex(0)
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open])

  const run = useCallback(
    (command: PaletteCommand | null | undefined) => {
      if (!command || command.disabled) return
      onRun(command)
    },
    [onRun],
  )

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      // Never swallow Enter while an IME composition is open (Chinese input).
      if (event.nativeEvent.isComposing) return
      const outcome = reducePaletteKey({ key: event.key, index: activeIndex, count: commands.length })
      switch (outcome.type) {
        case 'move':
          event.preventDefault()
          setIndex(outcome.index)
          break
        case 'run':
          event.preventDefault()
          run(commands[outcome.index] ?? null)
          break
        case 'close':
          event.preventDefault()
          event.stopPropagation()
          onClose()
          break
        default:
          break
      }
    },
    [activeIndex, commands, onClose, run],
  )

  if (!open) return null

  const activeId =
    activeCommand && commands.length > 0 ? `cc-command-${commands.indexOf(activeCommand)}` : undefined

  return (
    <div className="cc-command-backdrop" data-cc-command-backdrop onMouseDown={() => onClose()}>
      <div
        className="cc-command"
        data-cc-command
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="cc-command-box">
          <IconSearch size={14} className="cc-command-icon" />
          <input
            ref={inputRef}
            className="cc-command-input"
            type="text"
            value={query}
            placeholder={PALETTE_PLACEHOLDER}
            aria-label="命令面板搜索"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="cc-command-list"
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value)
              setIndex(0)
            }}
          />
          <kbd className="cc-command-kbd">⌘K</kbd>
        </div>

        <div className="cc-command-list" id="cc-command-list" role="listbox" aria-label="命令列表">
          {commands.length === 0 ? (
            <div className="cc-command-empty">{paletteEmptyText(query)}</div>
          ) : (
            groups.map((group) => (
              <div className="cc-command-group" key={group.id} data-command-group={group.id} role="group" aria-label={group.label}>
                <div className="cc-command-group-title">{group.label}</div>
                {group.items.map((command) => {
                  const at = commands.indexOf(command)
                  const selected = at === activeIndex
                  return (
                    <button
                      key={command.id}
                      id={`cc-command-${at}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={cn('cc-command-item', selected && 'cc-command-item-active')}
                      data-command-id={command.id}
                      data-command-group={group.id}
                      disabled={command.disabled}
                      title={command.detail || command.title}
                      onMouseEnter={() => setIndex(at)}
                      onClick={() => run(command)}
                    >
                      <span className="cc-command-item-title">{command.title}</span>
                      {command.detail ? <span className="cc-command-item-detail">{command.detail}</span> : null}
                      {command.shortcut ? <kbd className="cc-command-item-kbd">{command.shortcut}</kbd> : null}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="cc-command-foot">
          <span className="cc-command-foot-hint">{PALETTE_FOOTER_HINT}</span>
          <span className="cc-command-foot-count">{commands.length > 0 ? `${commands.length} 条命令` : ''}</span>
        </div>
      </div>
    </div>
  )
}
