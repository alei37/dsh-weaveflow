/**
 * Alignment guides layer.
 *
 * Drag frames used to bump a `guides` state on `CanvasBoard`, re-rendering the
 * whole board several times per pointer move. The guides now live in a tiny
 * external store that only this component subscribes to, so moving the snap
 * lines re-renders two absolutely-positioned divs and nothing else.
 */
import React, { useSyncExternalStore } from 'react'
import { ViewportPortal } from '@xyflow/react'

export interface AlignmentGuides {
  vertical: number[]
  horizontal: number[]
}

export const EMPTY_GUIDES: AlignmentGuides = { vertical: [], horizontal: [] }

function sameList(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false
  return true
}

export class GuidesStore {
  private state: AlignmentGuides = EMPTY_GUIDES
  private listeners = new Set<() => void>()

  getState = (): AlignmentGuides => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(next: AlignmentGuides): void {
    const current = this.state
    if (sameList(current.vertical, next.vertical) && sameList(current.horizontal, next.horizontal)) return
    this.state = next.vertical.length === 0 && next.horizontal.length === 0 ? EMPTY_GUIDES : next
    for (const listener of this.listeners) listener()
  }

  clear(): void {
    this.set(EMPTY_GUIDES)
  }
}

export function CanvasGuides({ store, offset = 10000 }: { store: GuidesStore; offset?: number }) {
  const guides = useSyncExternalStore(store.subscribe, store.getState, store.getState)
  if (guides.vertical.length === 0 && guides.horizontal.length === 0) return null
  return (
    <ViewportPortal>
      {guides.vertical.map((x, index) => (
        <div
          key={`v-${index}-${x}`}
          className="cc-helper-line cc-helper-line-v"
          style={{ transform: `translate(${x}px, -${offset}px)`, height: offset * 2 }}
        />
      ))}
      {guides.horizontal.map((y, index) => (
        <div
          key={`h-${index}-${y}`}
          className="cc-helper-line cc-helper-line-h"
          style={{ transform: `translate(-${offset}px, ${y}px)`, width: offset * 2 }}
        />
      ))}
    </ViewportPortal>
  )
}
