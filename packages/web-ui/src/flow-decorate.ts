/**
 * Hot-path decoration for React Flow elements.
 *
 * Selection, dependency-chain focus and the 1.5s SSE pulse change on every
 * click / heartbeat. Folding them into `buildFlowElements` rebuilt every node
 * and edge object each time, piercing `React.memo` on every card. Instead the
 * base graph is built from the snapshot only, and this decorator returns the
 * *same object reference* for every element whose decoration did not change —
 * an unrelated `CardNode` keeps its identity (and skips re-render) when a
 * single node is clicked.
 */
import type { Edge, Node } from '@xyflow/react'
import type { DependencyChain } from './collab'
import { EDGE_PREFIX, GROUP_PREFIX, NODE_PREFIX, STICKY_PREFIX, unwrapId } from './flow'

export interface FlowDecoration {
  /** React Flow ids (`n:…`, `g:…`, `s:…`) currently selected. */
  selectedNodeIds: ReadonlySet<string>
  selectedEdgeIds: ReadonlySet<string>
  /** Bare node / sticky ids to flash (SSE updates, quick locate). */
  pulseNodeIds: ReadonlySet<string>
  /** Upstream/downstream closure of the single selected node. */
  dependency: DependencyChain | null
}

interface CachedNode {
  base: Node
  key: string
  out: Node
}
interface CachedEdge {
  base: Edge
  key: string
  out: Edge
}

export interface FlowDecorator {
  decorate(
    nodes: Node[],
    edges: Edge[],
    decoration: FlowDecoration,
  ): { nodes: Node[]; edges: Edge[] }
}

const EMPTY: FlowDecoration = {
  selectedNodeIds: new Set(),
  selectedEdgeIds: new Set(),
  pulseNodeIds: new Set(),
  dependency: null,
}

function classList(className: unknown): string {
  if (typeof className === 'string') return className.trim()
  return ''
}

function appendClasses(base: string, extras: string[]): string {
  if (extras.length === 0) return base
  return base === '' ? extras.join(' ') : `${base} ${extras.join(' ')}`
}

function depRole(rfId: string, dependency: DependencyChain | null): 'focus' | 'up' | 'down' | 'related' | 'dim' | null {
  if (!dependency) return null
  const unwrapped = unwrapId(rfId)
  if (!unwrapped || unwrapped.type !== 'node') return null
  if (unwrapped.id === dependency.focusId) return 'focus'
  if (!dependency.nodeIds.has(unwrapped.id)) return 'dim'
  if (dependency.upstream.has(unwrapped.id)) return 'up'
  if (dependency.downstream.has(unwrapped.id)) return 'down'
  return 'related'
}

const DEP_CLASSES: Record<Exclude<ReturnType<typeof depRole>, null>, string[]> = {
  focus: ['cc-node-focus', 'cc-node-dep-related'],
  up: ['cc-node-dep-related', 'cc-node-up'],
  down: ['cc-node-dep-related', 'cc-node-down'],
  related: ['cc-node-dep-related'],
  dim: ['cc-node-dep-dim'],
}

/** Pool of reusable decorators (one per mounted board is enough). */
export function createFlowDecorator(): FlowDecorator {
  const nodeCache = new Map<string, CachedNode>()
  const edgeCache = new Map<string, CachedEdge>()
  let lastNodes: Node[] = []
  let lastEdges: Edge[] = []

  const decorateNode = (base: Node, decoration: FlowDecoration): Node => {
    const unwrapped = unwrapId(base.id)
    const isCard = unwrapped?.type === 'node'
    const isGroup = unwrapped?.type === 'group'
    const isSticky = unwrapped?.type === 'sticky'
    const pulseId = unwrapped && (isCard || isSticky) ? unwrapped.id : ''
    const selected = decoration.selectedNodeIds.has(base.id)
    const pulse = pulseId !== '' && decoration.pulseNodeIds.has(pulseId)
    const dep = isCard ? depRole(base.id, decoration.dependency) : null
    const key = `${selected ? 1 : 0}|${pulse ? 1 : 0}|${dep ?? '-'}|${isGroup ? 'g' : ''}`
    const cached = nodeCache.get(base.id)
    if (cached && cached.base === base && cached.key === key) return cached.out
    const extras: string[] = []
    if (selected) extras.push('selected')
    if (pulse) extras.push('cc-node-pulse')
    if (dep) extras.push(...DEP_CLASSES[dep])
    const out: Node = {
      ...base,
      selected,
      className: appendClasses(classList(base.className), extras),
    }
    nodeCache.set(base.id, { base, key, out })
    return out
  }

  const decorateEdge = (base: Edge, decoration: FlowDecoration): Edge => {
    const unwrapped = unwrapId(base.id)
    const edgeId = unwrapped?.type === 'edge' ? unwrapped.id : ''
    const selected = decoration.selectedEdgeIds.has(base.id)
    const depState: 'hot' | 'dim' | null = decoration.dependency
      ? decoration.dependency.edgeIds.has(edgeId)
        ? 'hot'
        : 'dim'
      : null
    const key = `${selected ? 1 : 0}|${depState ?? '-'}`
    const cached = edgeCache.get(base.id)
    if (cached && cached.base === base && cached.key === key) return cached.out
    const extras: string[] = []
    if (depState === 'hot') extras.push('cc-edge-dep-hot')
    if (depState === 'dim') extras.push('cc-edge-dep-dim')
    const out: Edge = {
      ...base,
      selected,
      data: { ...(base.data as Record<string, unknown>), ...(depState ? { depState } : {}) },
      className: appendClasses(classList(base.className), extras),
    }
    edgeCache.set(base.id, { base, key, out })
    return out
  }

  return {
    decorate(nodes, edges, decoration) {
      const state = decoration ?? EMPTY
      const nextNodes = nodes.map((node) => decorateNode(node, state))
      const nextEdges = edges.map((edge) => decorateEdge(edge, state))
      const sameNodes = lastNodes.length === nextNodes.length && nextNodes.every((node, index) => node === lastNodes[index])
      const sameEdges = lastEdges.length === nextEdges.length && nextEdges.every((edge, index) => edge === lastEdges[index])
      if (!sameNodes) lastNodes = nextNodes
      if (!sameEdges) lastEdges = nextEdges
      return { nodes: lastNodes, edges: lastEdges }
    },
    // Exposed for tests: drop entries for removed ids.
    prune(keepNodeIds?: ReadonlySet<string>, keepEdgeIds?: ReadonlySet<string>) {
      for (const id of nodeCache.keys()) if (keepNodeIds && !keepNodeIds.has(id)) nodeCache.delete(id)
      for (const id of edgeCache.keys()) if (keepEdgeIds && !keepEdgeIds.has(id)) edgeCache.delete(id)
    },
  } as FlowDecorator & { prune(keepNodeIds?: ReadonlySet<string>, keepEdgeIds?: ReadonlySet<string>): void }
}

/** Pure single-node decoration used by tests and ad-hoc callers. */
export function decorateNodeForTest(base: Node, decoration: FlowDecoration): Node {
  const decorator = createFlowDecorator()
  return decorator.decorate([base], [], decoration).nodes[0]!
}

export const FLOW_PREFIXES = { NODE_PREFIX, GROUP_PREFIX, STICKY_PREFIX, EDGE_PREFIX } as const
