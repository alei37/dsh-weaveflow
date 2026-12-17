/** Custom edge: normal arrow, conditional pill, loop-back dashed curve, ghost. */
import React, { memo, useEffect, useRef, useState } from 'react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
  type EdgeTypes,
} from '@xyflow/react'
import type { EdgeNodeData } from './flow'
import { IconPencil, IconTrash } from './icons'
import { EDGE_TYPE_LABELS, EDGE_TYPE_ORDER } from './refs'
import { buildLoopPath } from './routing'
import { cn } from './util'

/** Window event used by the canvas context menu / selection dock to start label editing. */
export const EDIT_EDGE_EVENT = 'dsh-weaveflow:edit-edge'

export function requestEdgeEdit(edgeId: string): void {
  try {
    window.dispatchEvent(new CustomEvent(EDIT_EDGE_EVENT, { detail: { edgeId } }))
  } catch {
    /* ignore */
  }
}

function nextEdgeType(type: 'normal' | 'conditional' | 'loop_back'): 'normal' | 'conditional' | 'loop_back' {
  const index = EDGE_TYPE_ORDER.indexOf(type)
  return EDGE_TYPE_ORDER[(index + 1) % EDGE_TYPE_ORDER.length]!
}

export const CanvasEdge = memo(function CanvasEdge(props: EdgeProps) {
  const data = props.data as unknown as EdgeNodeData | undefined
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data?.label ?? '')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!editing) setDraft(data?.label ?? '')
  }, [data?.label, editing])
  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  const listenerEdgeId = data?.edgeId
  const listenerLabel = data?.label
  useEffect(() => {
    if (!listenerEdgeId) return
    const onEdit = (event: Event) => {
      const detail = (event as CustomEvent<{ edgeId?: string } | undefined>).detail
      if (!detail || detail.edgeId !== listenerEdgeId) return
      setDraft(listenerLabel ?? '')
      setEditing(true)
    }
    window.addEventListener(EDIT_EDGE_EVENT, onEdit)
    return () => window.removeEventListener(EDIT_EDGE_EVENT, onEdit)
  }, [listenerEdgeId, listenerLabel])

  if (!data) return null
  const { edgeId, edgeType, broken, ghost, actions } = data
  const loopSide = data.loopSide
  const loopLaneY = data.loopLaneY
  let path: string
  let labelX: number
  let labelY: number
  if (
    (loopSide === 'top' || loopSide === 'bottom') &&
    typeof loopLaneY === 'number' &&
    Number.isFinite(loopLaneY)
  ) {
    const loop = buildLoopPath(props.sourceX, props.sourceY, props.targetX, props.targetY, loopLaneY, loopSide)
    path = loop.path
    labelX = loop.labelX
    labelY = loop.labelY
  } else {
    const curvature = edgeType === 'loop_back' ? 0.58 : edgeType === 'conditional' ? 0.34 : 0.28
    const [bezierPath, bezierLabelX, bezierLabelY] = getBezierPath({
      sourceX: props.sourceX,
      sourceY: props.sourceY,
      sourcePosition: props.sourcePosition,
      targetX: props.targetX,
      targetY: props.targetY,
      targetPosition: props.targetPosition,
      curvature,
    })
    path = bezierPath
    labelX = bezierLabelX
    labelY = bezierLabelY
  }
  const markerId = ghost ? 'cc-arrow-ghost' : broken ? 'cc-arrow-broken' : `cc-arrow-${edgeType}`
  const showLabel = Boolean(data.label || data.condition || edgeType === 'conditional')
  const labelText = data.label || (edgeType === 'conditional' ? data.condition || '条件' : '')
  const interactive = !ghost && Boolean(actions)

  const commit = () => {
    setEditing(false)
    const next = draft.trim()
    if (next !== data.label) actions?.updateEdgeLabel(edgeId, next)
  }
  const cancel = () => {
    setEditing(false)
    setDraft(data.label ?? '')
  }

  return (
    <>
      <BaseEdge
        id={props.id}
        path={path}
        markerEnd={`url(#${markerId})`}
        className={cn(
          'cc-edge-path',
          `cc-edge-path-${edgeType}`,
          broken && 'cc-edge-path-broken',
          ghost && 'cc-edge-path-ghost',
          data.done && 'cc-edge-path-done',
          data.depState === 'hot' && 'cc-edge-path-dep-hot',
          data.depState === 'dim' && 'cc-edge-path-dep-dim',
          props.selected && 'cc-edge-path-selected',
        )}
        style={{
          strokeDasharray: ghost ? '7 5' : edgeType === 'loop_back' ? '8 5' : broken ? '5 4' : undefined,
        }}
        interactionWidth={ghost ? 0 : 22}
      />
      {showLabel || editing || props.selected ? (
        <EdgeLabelRenderer>
          <div
            className={cn(
              'cc-edge-label-wrap',
              ghost && 'cc-edge-label-wrap-ghost',
              data.done && 'cc-edge-label-wrap-done',
              data.depState === 'hot' && 'cc-edge-label-wrap-hot',
              data.depState === 'dim' && 'cc-edge-label-wrap-dim',
              props.selected && 'cc-edge-label-wrap-selected',
            )}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {editing ? (
                <input
                  ref={inputRef}
                  className="cc-edge-label-input nodrag nopan"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onBlur={commit}
                  onMouseDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commit()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      cancel()
                    }
                  }}
                  placeholder="边标签"
                  aria-label="边标签"
                />
            ) : showLabel ? (
              <div
                className={cn('cc-edge-label', `cc-edge-label-${edgeType}`, broken && 'cc-edge-label-broken')}
                onDoubleClick={(event) => {
                  if (!interactive) return
                  event.stopPropagation()
                  event.preventDefault()
                  setDraft(data.label ?? '')
                  setEditing(true)
                }}
                title={interactive ? `${labelText}（双击编辑标签）` : labelText}
              >
                {labelText}
              </div>
            ) : null}
            {props.selected && interactive ? (
              <div className="cc-edge-toolbar nodrag nopan" onMouseDown={(event) => event.stopPropagation()}>
                <button
                  type="button"
                  className="cc-edge-toolbtn"
                  title="编辑标签"
                  onClick={(event) => {
                    event.stopPropagation()
                    setDraft(data.label ?? '')
                    setEditing(true)
                  }}
                >
                  <IconPencil size={12} />
                </button>
                <button
                  type="button"
                  className="cc-edge-toolbtn cc-edge-toolbtn-type"
                  title={`切换边类型（当前：${EDGE_TYPE_LABELS[edgeType]}）`}
                  onClick={(event) => {
                    event.stopPropagation()
                    actions?.setEdgeType(edgeId, nextEdgeType(edgeType))
                  }}
                >
                  {EDGE_TYPE_LABELS[edgeType]}
                </button>
                <button
                  type="button"
                  className="cc-edge-toolbtn cc-edge-toolbtn-danger"
                  title="删除连线"
                  onClick={(event) => {
                    event.stopPropagation()
                    actions?.deleteEdge(edgeId)
                  }}
                >
                  <IconTrash size={12} />
                </button>
              </div>
            ) : null}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
})

export const EDGE_TYPES_MAP = { canvas: CanvasEdge } as unknown as EdgeTypes
