/** Inline SVG icon set (currentColor, 24x24 grid). */
import React from 'react'

export interface IconProps {
  size?: number
  className?: string
}

type GlyphProps = IconProps & { children: React.ReactNode; fill?: boolean }

function Glyph({ size = 16, className, children, fill }: GlyphProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={fill ? 0 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

export function CanvasIcon(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="3" width="18" height="18" rx="4.5" />
      <circle cx="8" cy="8.2" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="16.2" cy="10.2" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="9.4" cy="16" r="1.6" fill="currentColor" stroke="none" />
      <path d="M9.4 8.5l5.2 1.3M8.4 9.7l0.8 4.7M10.8 15.6l4.2-4.2" />
    </Glyph>
  )
}

export function IconStep(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="4" y="4" width="7" height="7" rx="2" />
      <rect x="13" y="13" width="7" height="7" rx="2" />
      <path d="M11 7.5h4a2 2 0 0 1 2 2V13" />
    </Glyph>
  )
}

export function IconGate(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M12 3l7 3v5c0 4.4-2.9 8.3-7 9.8C7.9 19.3 5 15.4 5 11V6z" />
      <path d="M9 11.8l2.2 2.2 4-4.2" />
    </Glyph>
  )
}

export function IconGroup(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M3 9.5h18" />
      <path d="M7 9.5V19" />
    </Glyph>
  )
}

export function IconBoardLink(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M8 12h8M12.5 8.5L16 12l-3.5 3.5" />
    </Glyph>
  )
}

export function IconNote(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5 6h14M5 11h10M5 16h12M5 20h7" />
    </Glyph>
  )
}

export function IconReference(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6.5 4h11a1 1 0 0 1 1 1v16l-6.5-4.3L5.5 21V5a1 1 0 0 1 1-1z" />
    </Glyph>
  )
}

export function IconArtifact(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <circle cx="8.5" cy="9.5" r="1.7" />
      <path d="M4.5 17.5l5-5 4 4 2.5-2.5L20 18" />
    </Glyph>
  )
}

export function IconSticky(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5 4h13a2 2 0 0 1 2 2v9l-5 5H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
      <path d="M15 20v-5h5" />
    </Glyph>
  )
}

export function IconClose(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6 6l12 12M18 6L6 18" />
    </Glyph>
  )
}

export function IconChevronDown(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6 9l6 6 6-6" />
    </Glyph>
  )
}

export function IconChevronRight(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M9 6l6 6-6 6" />
    </Glyph>
  )
}

export function IconPlus(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M12 5v14M5 12h14" />
    </Glyph>
  )
}

export function IconMinus(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5 12h14" />
    </Glyph>
  )
}

export function IconUndo(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M9 6L4 11l5 5" />
      <path d="M4 11h9a7 7 0 0 1 7 7v1" />
    </Glyph>
  )
}

export function IconRedo(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M15 6l5 5-5 5" />
      <path d="M20 11h-9a7 7 0 0 0-7 7v1" />
    </Glyph>
  )
}

export function IconFit(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" />
    </Glyph>
  )
}

export function IconArrange(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="4" width="7" height="6" rx="1.6" />
      <rect x="14" y="4" width="7" height="6" rx="1.6" />
      <rect x="3" y="14" width="7" height="6" rx="1.6" />
      <rect x="14" y="14" width="7" height="6" rx="1.6" />
      <path d="M10 7h4M7 10v4M17 10v4M10 17h4" />
    </Glyph>
  )
}

export function IconEye(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="3" />
    </Glyph>
  )
}

export function IconEyeOff(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 4l16 16M9.9 5.9A9.4 9.4 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.9 3.7M6.4 7.7A17 17 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 3.4-.7" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </Glyph>
  )
}

export function IconPause(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="6" y="5" width="4" height="14" rx="1.2" />
      <rect x="14" y="5" width="4" height="14" rx="1.2" />
    </Glyph>
  )
}

export function IconPlay(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M7 5l12 7-12 7z" />
    </Glyph>
  )
}

export function IconLock(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </Glyph>
  )
}

export function IconUnlock(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 7.5-2" />
    </Glyph>
  )
}

export function IconCheck(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5 12.5l4.5 4.5L19 7" />
    </Glyph>
  )
}

export function IconX(props: IconProps) {
  return <IconClose {...props} />
}

export function IconTrash(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M10 11v5M14 11v5" />
    </Glyph>
  )
}

export function IconPencil(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z" />
      <path d="M13.5 7.5l3 3" />
    </Glyph>
  )
}

export function IconLink(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2" />
    </Glyph>
  )
}

export function IconSend(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 12l16-8-6 16-2.5-6.5z" />
      <path d="M11.5 13.5L20 4" />
    </Glyph>
  )
}

export function IconAt(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a2 2 0 0 0 4 0v-1a8 8 0 1 0-3 6.2" />
    </Glyph>
  )
}

export function IconQuote(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6 7h4.5v4.5c0 3-1.5 5-4.5 6M13.5 7H18v4.5c0 3-1.5 5-4.5 6" />
    </Glyph>
  )
}

export function IconJump(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </Glyph>
  )
}

export function IconExternal(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M14 4h6v6M20 4l-9 9" />
    </Glyph>
  )
}

export function IconAlert(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M12 4l9 16H3z" />
      <path d="M12 10v4M12 16.8v.4" />
    </Glyph>
  )
}

export function IconBell(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </Glyph>
  )
}

export function IconRefresh(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M20 11a8 8 0 0 0-14-4L4 9M4 5v4h4M4 13a8 8 0 0 0 14 4l2-2M20 19v-4h-4" />
    </Glyph>
  )
}

export function IconInfo(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8v.5" />
    </Glyph>
  )
}

export function IconMessage(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M8 9h8M8 12h5" />
    </Glyph>
  )
}

export function IconProposals(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <path d="M4 6l1 1 1.6-1.8M4 12l1 1 1.6-1.8M4 18l1 1 1.6-1.8" />
    </Glyph>
  )
}

export function IconMore(props: IconProps) {
  return (
    <Glyph {...props} fill>
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </Glyph>
  )
}

export function IconCompare(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="5" width="8" height="14" rx="2" />
      <rect x="13" y="5" width="8" height="14" rx="2" />
    </Glyph>
  )
}

export function IconSearch(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.2-4.2" />
    </Glyph>
  )
}

export function IconActivity(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />
    </Glyph>
  )
}


export function IconFilter(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M4 5h16l-6.2 7.3V19l-3.6-1.8v-4.9z" />
    </Glyph>
  )
}

export function IconList(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M8 6h12M8 12h12M8 18h12" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </Glyph>
  )
}

export function IconCanvas(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="4" width="8" height="6" rx="1.5" />
      <rect x="13" y="4" width="8" height="6" rx="1.5" />
      <rect x="7" y="14" width="10" height="6" rx="1.5" />
    </Glyph>
  )
}

export function IconSettings(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </Glyph>
  )
}

export function IconFile(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </Glyph>
  )
}

export function IconCopy(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h8" />
    </Glyph>
  )
}

export function IconUser(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </Glyph>
  )
}

export function IconPin(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M9 4h6l-1 5 3.5 3.5H6.5L10 9z" />
      <path d="M12 12.5V20" />
    </Glyph>
  )
}

export function IconStar(props: IconProps) {
  return (
    <Glyph {...props} fill>
      <path d="M12 3.6l2.5 5.1 5.6.8-4 4 .9 5.6-5-2.7-5 2.7.9-5.6-4-4 5.6-.8z" />
    </Glyph>
  )
}

export function IconRetry(props: IconProps) {
  return <IconRefresh {...props} />
}

export function IconCollapse(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M7 14l5-5 5 5M4 20h16" />
    </Glyph>
  )
}

export function IconExpand(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M7 10l5 5 5-5M4 4h16" />
    </Glyph>
  )
}

/** Map a node kind to its glyph. */
export function KindGlyph({ kind, size = 15 }: { kind: string; size?: number }) {
  switch (kind) {
    case 'gate':
      return <IconGate size={size} />
    case 'group_ref':
      return <IconGroup size={size} />
    case 'board_link':
      return <IconBoardLink size={size} />
    case 'note':
      return <IconNote size={size} />
    case 'reference':
      return <IconReference size={size} />
    case 'artifact':
      return <IconArtifact size={size} />
    case 'step':
    default:
      return <IconStep size={size} />
  }
}

export function IconHelp(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.4 9.2a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.1-2.6 3.6" />
      <circle cx="12" cy="17" r="0.9" fill="currentColor" stroke="none" />
    </Glyph>
  )
}

export function IconCrosshair(props: IconProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
    </Glyph>
  )
}

export function IconCursor(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5.5 3.5l13.5 7.6-6 1.5-2.6 5.9z" />
    </Glyph>
  )
}

export function IconHand(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M8 12.5V5.2a1.5 1.5 0 0 1 3 0v5.1" />
      <path d="M11 10.3V4a1.5 1.5 0 0 1 3 0v6.3" />
      <path d="M14 10.6V5.8a1.5 1.5 0 0 1 3 0V13c0 4.1-2.4 7-6.2 7-2.2 0-3.7-1-4.8-2.9L4.4 13c-.6-1.2.8-2.4 1.9-1.5L8 13" />
    </Glyph>
  )
}

export function IconMap(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M9 5v14M15 5v14M3 9.5h18M3 14.5h18" />
    </Glyph>
  )
}

export function IconSvg(props: IconProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <circle cx="8.2" cy="8.2" r="1.5" />
      <path d="M3.5 16.2l4.4-4.4 3.4 3.4 2.4-2.4 6 6" />
    </Glyph>
  )
}

export function IconLayers(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M12 3l9 5-9 5-9-5 9-5z" />
      <path d="M3.5 12.4l8.5 4.7 8.5-4.7" />
      <path d="M3.5 16.4l8.5 4.7 8.5-4.7" />
    </Glyph>
  )
}

export function IconCode(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M8.5 8l-4 4 4 4M15.5 8l4 4-4 4M13.4 5l-2.8 14" />
    </Glyph>
  )
}

export function IconSave(props: IconProps) {
  return (
    <Glyph {...props}>
      <path d="M5 3h11l3 3v15H5z" />
      <path d="M8 3v6h7V3" />
      <path d="M8 21v-7h8v7" />
    </Glyph>
  )
}
