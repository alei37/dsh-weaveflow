/** Shared UI contracts between the panel orchestrator and the canvas. */
import type { ReferenceSpec } from '@dsh-weaveflow/core/protocol'
import type { ToastKind } from './toast'
import type { ConfirmRequest } from './ui'

export type ProposalsTab = 'proposals' | 'previews' | 'alerts'

export interface AssignState {
  refs: ReferenceSpec[]
  title?: string
  instruction?: string
  targetNodeId?: string
}

export interface CanvasPanelApi {
  openDrawer(nodeId: string): void
  /** Open the dedicated gate reject modal (comment + loop_back preview). */
  openGateReject(nodeId: string): void
  openSvgEditor(nodeId: string, outputId: string, path: string): void
  closeDrawer(): void
  closeDrawerFor(nodeIds: string[]): void
  openAssign(refs: ReferenceSpec[], options?: { title?: string; instruction?: string; targetNodeId?: string }): void
  insertReference(refs: ReferenceSpec[]): void
  confirm(request: ConfirmRequest): void
  openProposals(tab?: ProposalsTab): void
  openPreviewReview(previewId: string): void
  openSession(sessionId: string): void
  switchBoard(boardId: string): void
  createStepAt(position: { x: number; y: number }, kind: 'step' | 'gate'): void
  createStickyAt(position: { x: number; y: number }): void
  linkFileAt(position: { x: number; y: number }): void
  arrangeSelection(nodeIds: string[], direction: 'RIGHT' | 'DOWN'): void
  toast(text: string, kind?: ToastKind): void
  refresh(): void
}
