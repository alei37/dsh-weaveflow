/**
 * Pure geometry helpers for WeaveFlow's free group dragging:
 * hit-testing groups under a card center, resolving card drop targets, and
 * fitting / expanding group rectangles around their member cards.
 *
 * Everything in this module is side-effect free and independent of React, the
 * DOM and DSH so it can be shared by drag handlers, arrange actions and tests.
 */

/** Axis-aligned group rectangle in absolute canvas coordinates. */
export interface GroupRect {
  id: string
  x: number
  y: number
  width: number
  height: number
  /** Collapsed groups are rendered as a compact header and cannot be drop targets. */
  collapsed?: boolean
}

/** Axis-aligned rectangle in absolute canvas coordinates. */
export interface RectLike {
  x: number
  y: number
  width: number
  height: number
}

/** A point in absolute canvas coordinates. */
export interface PointLike {
  x: number
  y: number
}

/** Padding around a group's member cards; the larger top value leaves room for the header. */
export interface GroupPadding {
  left: number
  right: number
  top: number
  bottom: number
}

/**
 * Default padding between a group's border and its member cards. Top padding is
 * intentionally larger (56) to reserve space for the group header / drag handle.
 */
export const GROUP_PADDING: GroupPadding = { left: 24, right: 24, top: 56, bottom: 24 }

/** Resolve optional partial padding overrides against {@link GROUP_PADDING}. */
function resolvePadding(padding?: Partial<GroupPadding>): GroupPadding {
  return {
    left: padding?.left ?? GROUP_PADDING.left,
    right: padding?.right ?? GROUP_PADDING.right,
    top: padding?.top ?? GROUP_PADDING.top,
    bottom: padding?.bottom ?? GROUP_PADDING.bottom,
  }
}

/** Expand a rectangle outward by the given padding on all four sides. */
function expandByPadding(rect: RectLike, padding: GroupPadding): RectLike {
  return {
    x: rect.x - padding.left,
    y: rect.y - padding.top,
    width: rect.width + padding.left + padding.right,
    height: rect.height + padding.top + padding.bottom,
  }
}

/** Bounding box of all rectangles, or null when the list is empty. */
function unionBounds(rects: RectLike[]): RectLike | null {
  if (rects.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const rect of rects) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.width)
    maxY = Math.max(maxY, rect.y + rect.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/**
 * True when `point` lies inside `group`, treating the group's edges
 * (`x`, `x + width`, `y`, `y + height`) as inclusive.
 */
export function groupContainsPoint(group: GroupRect, point: PointLike): boolean {
  return (
    point.x >= group.x &&
    point.x <= group.x + group.width &&
    point.y >= group.y &&
    point.y <= group.y + group.height
  )
}

/**
 * Find the group at `point`, returning its id or null.
 *
 * - Collapsed groups are ignored (they have no drop area).
 * - When several groups contain the point, the one with the smallest area wins,
 *   so a nested / tighter group takes precedence over a large surrounding one.
 * - Equal-area ties are broken deterministically by ascending `id`
 *   (lexicographic), independent of the input order of `groups`.
 */
export function findGroupAtPoint(point: PointLike, groups: GroupRect[]): string | null {
  let best: GroupRect | null = null
  let bestArea = Number.POSITIVE_INFINITY
  for (const group of groups) {
    if (group.collapsed) continue
    if (!groupContainsPoint(group, point)) continue
    const area = group.width * group.height
    if (
      best === null ||
      area < bestArea ||
      (area === bestArea && group.id < best.id)
    ) {
      best = group
      bestArea = area
    }
  }
  return best ? best.id : null
}

/**
 * Resolve the drop target of a dragged card from its center point.
 *
 * `groupId` is the group under `cardCenter` (or null for the background) and
 * `changed` reports whether that differs from `currentGroupId`, treating
 * `undefined` and `null` alike as "not in a group".
 */
export function resolveCardGroupDrop(args: {
  cardCenter: PointLike
  currentGroupId: string | null
  groups: GroupRect[]
}): { groupId: string | null; changed: boolean } {
  const groupId = findGroupAtPoint(args.cardCenter, args.groups)
  const previous = args.currentGroupId ?? null
  return { groupId, changed: groupId !== previous }
}

/**
 * Fit a group's rectangle around its member cards.
 *
 * The padded tight bounds of the members are computed first (the union of all
 * member rectangles expanded by `padding`, with partial padding merged over
 * {@link GROUP_PADDING}).
 *
 * - `growOnly` (default `true`): the result is the union of `current` and the
 *   padded member bounds, so the group only ever expands to keep members inside
 *   and never shrinks. This is what should be used while dragging a child near
 *   or past the group edge.
 * - `growOnly: false`: the result is the padded member bounds itself (the
 *   group tightens / shrinks around its members).
 * - When `memberRects` is empty the current rectangle is returned unchanged
 *   with `changed: false`.
 *
 * `changed` is true only when at least one of x / y / width / height differs
 * from `current` by more than 0.5. When changed, the returned bounds are
 * rounded to integers; when unchanged, the original `current` values are
 * returned verbatim together with `changed: false`.
 */
export function fitGroupRect(
  current: RectLike,
  memberRects: RectLike[],
  options: {
    growOnly?: boolean
    padding?: Partial<GroupPadding>
  } = {},
): RectLike & { changed: boolean } {
  const memberBounds = unionBounds(memberRects)
  if (!memberBounds) {
    return { x: current.x, y: current.y, width: current.width, height: current.height, changed: false }
  }

  const padding = resolvePadding(options.padding)
  const growOnly = options.growOnly ?? true
  const padded = expandByPadding(memberBounds, padding)

  let target: RectLike
  if (growOnly) {
    const left = Math.min(current.x, padded.x)
    const top = Math.min(current.y, padded.y)
    const right = Math.max(current.x + current.width, padded.x + padded.width)
    const bottom = Math.max(current.y + current.height, padded.y + padded.height)
    target = { x: left, y: top, width: right - left, height: bottom - top }
  } else {
    target = padded
  }

  const changed =
    Math.abs(target.x - current.x) > 0.5 ||
    Math.abs(target.y - current.y) > 0.5 ||
    Math.abs(target.width - current.width) > 0.5 ||
    Math.abs(target.height - current.height) > 0.5

  if (!changed) {
    return { x: current.x, y: current.y, width: current.width, height: current.height, changed: false }
  }
  return {
    x: Math.round(target.x),
    y: Math.round(target.y),
    width: Math.round(target.width),
    height: Math.round(target.height),
    changed: true,
  }
}

/**
 * Compute a tight group rectangle around `memberRects`.
 *
 * Returns the union of the members expanded by `padding` (partial padding is
 * merged over {@link GROUP_PADDING}), anchored at the padded top-left corner
 * and grown right / down to at least `minWidth` × `minHeight` (defaults
 * 240 × 140). The result is rounded to integers. Returns null when there are
 * no members, since an empty group has no intrinsic bounds.
 */
export function tightGroupRect(
  memberRects: RectLike[],
  options: {
    minWidth?: number
    minHeight?: number
    padding?: Partial<GroupPadding>
  } = {},
): RectLike | null {
  const memberBounds = unionBounds(memberRects)
  if (!memberBounds) return null

  const padding = resolvePadding(options.padding)
  const padded = expandByPadding(memberBounds, padding)
  const minWidth = options.minWidth ?? 240
  const minHeight = options.minHeight ?? 140

  // Top-left stays anchored to the padded member bounds; the rect only grows
  // right / down to satisfy the minimum size.
  return {
    x: Math.round(padded.x),
    y: Math.round(padded.y),
    width: Math.round(Math.max(padded.width, minWidth)),
    height: Math.round(Math.max(padded.height, minHeight)),
  }
}
