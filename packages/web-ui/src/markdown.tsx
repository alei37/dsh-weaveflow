/**
 * Safe lightweight Markdown renderer: builds React elements only (never
 * `dangerouslySetInnerHTML`). Supports headings, lists, task lists, fenced
 * code, inline code, emphasis, links, images (through the asset proxy),
 * tables, blockquotes and horizontal rules.
 */
import React from 'react'
import { SafeImage } from './ui'
import { resolveRelativePath } from './util'

export interface MarkdownProps {
  source: string
  workspaceKey?: string | null
  /** Workspace-relative path of the markdown file (for relative image paths). */
  baseFile?: string | null
  onImageClick?: (resolvedPath: string, alt: string) => void
  /** Resolve a workspace-relative path to a displayable URL. */
  resolveAssetUrl?: (workspaceRelPath: string) => string
}

const INLINE_PATTERN_SOURCE = '`([^`\\n]+)`|!\\[([^\\]]*)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)|\\[([^\\]]+)\\]\\(([^)\\s]+)\\)|\\*\\*([^*]+)\\*\\*|__([^_]+)__|~~([^~]+)~~|\\*([^*\\n]+)\\*|_([^_\\n]+)_'

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed) return false
  if (/^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i.test(trimmed)) return true
  if (trimmed.startsWith('/api/')) return true
  // Relative paths without a scheme.
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed)
}

function renderInline(text: string, props: MarkdownProps, depth = 0): React.ReactNode[] {
  if (depth > 6) return [text]
  const nodes: React.ReactNode[] = []
  let last = 0
  let key = 0
  // A per-call regex: recursive calls (bold/italic/link labels) must not reset
  // the outer loop's lastIndex (that re-matched the same token forever).
  const pattern = new RegExp(INLINE_PATTERN_SOURCE, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    last = match.index + match[0].length
    const push = (node: React.ReactNode) => nodes.push(<React.Fragment key={`i${key++}`}>{node}</React.Fragment>)
    if (match[1] !== undefined) {
      push(<code className="cc-md-inline-code">{match[1]}</code>)
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const alt = match[2]
      const src = match[3]
      const resolved = resolveRelativePath(props.baseFile, src)
      const external = /^https?:\/\//i.test(src)
      const resolveAsset = props.resolveAssetUrl
      const onImageClick = props.onImageClick
      const url = external ? src : resolveAsset && props.workspaceKey ? resolveAsset(resolved) : null
      if (url) {
        push(
          <span className="cc-md-image-wrap">
            <SafeImage
              src={url}
              alt={alt || resolved}
              className="cc-md-image"
              fallbackLabel={alt || resolved}
              onClick={onImageClick ? () => onImageClick(resolved, alt) : undefined}
            />
          </span>,
        )
      } else {
        push(<span className="cc-md-image-missing">[图片: {alt || src}]</span>)
      }
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4]
      const href = match[5]
      if (isSafeUrl(href)) {
        push(
          <a className="cc-md-link" href={href} target="_blank" rel="noopener noreferrer" title={href}>
            {renderInline(label, props, depth + 1)}
          </a>,
        )
      } else {
        push(label)
      }
    } else if (match[6] !== undefined || match[7] !== undefined) {
      push(<strong>{renderInline(match[6] ?? match[7] ?? '', props, depth + 1)}</strong>)
    } else if (match[8] !== undefined) {
      push(<del>{renderInline(match[8], props, depth + 1)}</del>)
    } else if (match[9] !== undefined || match[10] !== undefined) {
      push(<em>{renderInline(match[9] ?? match[10] ?? '', props, depth + 1)}</em>)
    }
  }
  if (last < text.length) nodes.push(text.slice(last))
  if (nodes.length === 0) return [text]
  return nodes
}

function withBreaks(text: string): string {
  return text
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('-') || !trimmed.includes('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))
}

function renderBlocks(source: string, props: MarkdownProps, depth = 0): React.ReactNode[] {
  const lines = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let key = 0
  const nextKey = () => `b${key++}`

  while (i < lines.length) {
    const line = lines[i]!

    // Blank line.
    if (/^\s*$/.test(line)) {
      i++
      continue
    }

    // Fenced code block.
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(line)
    if (fence) {
      const marker = fence[1]!
      const lang = fence[2] ?? ''
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i]!.trim().startsWith(marker)) {
        body.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        <pre className="cc-md-code" key={nextKey()} data-lang={lang || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      )
      continue
    }

    // Horizontal rule.
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr className="cc-md-hr" key={nextKey()} />)
      i++
      continue
    }

    // Heading.
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const level = Math.min(6, heading[1]!.length)
      const content = renderInline(heading[2] ?? '', props)
      const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      blocks.push(
        <Tag className={`cc-md-h cc-md-h${level}`} key={nextKey()}>
          {content}
        </Tag>,
      )
      i++
      continue
    }

    // Blockquote.
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote className="cc-md-quote" key={nextKey()}>
          {depth < 3 ? renderBlocks(quoteLines.join('\n'), props, depth + 1) : <p>{quoteLines.join(' ')}</p>}
        </blockquote>,
      )
      continue
    }

    // Table.
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headerCells = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.includes('|') && !/^\s*$/.test(lines[i]!)) {
        rows.push(splitTableRow(lines[i]!))
        i++
      }
      blocks.push(
        <div className="cc-md-table-wrap" key={nextKey()}>
          <table className="cc-md-table">
            <thead>
              <tr>
                {headerCells.map((cell, ci) => (
                  <th key={ci}>{renderInline(cell, props)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headerCells.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? '', props)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    // Lists (ordered / unordered, with simple nesting by indentation).
    const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (listItem) {
      const baseIndent = listItem[1]!.length
      const ordered = /\d/.test(listItem[2]!)
      interface ListEntry {
        indent: number
        ordered: boolean
        text: string
        children: ListEntry[]
      }
      const roots: ListEntry[] = []
      const stack: ListEntry[] = []
      let startNumber: number | null = null
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]!)
        if (!m) break
        const indent = m[1]!.length
        const isOrdered = /\d/.test(m[2]!)
        if (startNumber === null && isOrdered) startNumber = parseInt(m[2]!, 10)
        const entry: ListEntry = { indent, ordered: isOrdered, text: m[3]!, children: [] }
        while (stack.length > 0 && entry.indent <= stack[stack.length - 1]!.indent) stack.pop()
        if (stack.length === 0) {
          if (entry.indent > baseIndent + 1 && roots.length > 0) {
            // Continuation indented past its parent, still attach to last root.
            roots[roots.length - 1]!.children.push(entry)
            stack.push(entry)
          } else {
            roots.push(entry)
            stack.push(entry)
          }
        } else {
          stack[stack.length - 1]!.children.push(entry)
          stack.push(entry)
        }
        i++
      }
      const renderList = (entries: ListEntry[], isOrdered: boolean, start?: number | null): React.ReactNode => (
        <ul className={isOrdered ? 'cc-md-list cc-md-ol' : 'cc-md-list cc-md-ul'} data-ordered={isOrdered ? 'true' : undefined}>
          {entries.map((entry, ei) => {
            const task = /^\[([ xX])\]\s+(.*)$/.exec(entry.text)
            const body = task ? task[2]! : entry.text
            return (
              <li key={ei} className={task ? 'cc-md-li cc-md-task' : 'cc-md-li'}>
                {task ? (
                  <span className={task[1] === ' ' ? 'cc-md-checkbox' : 'cc-md-checkbox cc-md-checkbox-on'} aria-hidden="true">
                    {task[1] === ' ' ? '☐' : '☑'}
                  </span>
                ) : null}
                {renderInline(body, props)}
                {entry.children.length > 0 ? (
                  <div className="cc-md-sublist-wrap">{renderList(entry.children, entry.children[0]!.ordered, null)}</div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )
      blocks.push(
        <div className="cc-md-list-wrap" key={nextKey()}>
          {renderList(roots, ordered, startNumber)}
        </div>,
      )
      continue
    }

    // Paragraph: gather until a blank line or another block start.
    const paraLines: string[] = []
    while (i < lines.length) {
      const current = lines[i]!
      if (/^\s*$/.test(current)) break
      if (/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.test(current)) break
      if (/^(#{1,6})\s+/.test(current)) break
      if (/^\s*>\s?/.test(current)) break
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(current)) break
      if (/^(\s*)([-*+]|\d+[.)])\s+/.test(current)) break
      if (current.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) break
      paraLines.push(current)
      i++
    }
    if (paraLines.length === 0) {
      // Safety valve: never spin on a line that broke the paragraph loop without
      // being consumed by a block handler (e.g. a malformed fence opening).
      paraLines.push(lines[i]!)
      i++
    }
    if (paraLines.length > 0) {
      const content: React.ReactNode[] = []
      paraLines.forEach((p, pi) => {
        if (pi > 0) content.push(<br key={`br${pi}`} />)
        content.push(<React.Fragment key={`p${pi}`}>{renderInline(withBreaks(p), props)}</React.Fragment>)
      })
      blocks.push(
        <p className="cc-md-p" key={nextKey()}>
          {content}
        </p>,
      )
    }
  }
  return blocks
}

export function Markdown(props: MarkdownProps) {
  const { source } = props
  if (!source || !source.trim()) {
    return <div className="cc-md-empty">（暂无正文）</div>
  }
  return <div className="cc-md">{renderBlocks(source, props, 0)}</div>
}
