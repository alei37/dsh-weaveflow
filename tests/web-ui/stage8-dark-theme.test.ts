import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CANVAS_THEME } from '../../packages/web-ui/src/theme'

/**
 * Dark-mode visual system guard: the five-step elevation ladder must stay
 * ordered, secondary text must stay AA-legible on cards, and the sticky /
 * danger / group tokens must keep their themed (light-dark) values instead of
 * collapsing back into a single glaring palette.
 */
const CSS = readFileSync(new URL('../../packages/web-ui/src/app.css', import.meta.url), 'utf8')

function luminance(hex: string): number {
  const value = hex.replace('#', '')
  const channels = [0, 2, 4].map((index) => Number.parseInt(value.slice(index, index + 2), 16) / 255)
  const linear = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

describe('dark elevation ladder', () => {
  it('keeps L0 < L1 < L1.5 < L2 < L3 (overlays are never darker than cards)', () => {
    const L0 = '#0c1017' // canvas
    const L1 = '#10151e' // frame / topbar
    const L15 = '#141a24' // rails, chips
    const L2 = '#181f2c' // card
    const L3 = '#1e2635' // overlay glass-strong over L1 (30,38,53 at .96)
    const ladder = [L0, L1, L15, L2, L3].map(luminance)
    for (let index = 1; index < ladder.length; index += 1) {
      expect(ladder[index]!, `step ${index}`).toBeGreaterThan(ladder[index - 1]!)
    }
  })

  it('declares the ladder tokens exactly as designed', () => {
    expect(CSS).toContain('--cc-canvas-bg: light-dark(#f6f7f9, #0c1017)')
    expect(CSS).toContain('--cc-canvas-dot: light-dark(#d8dde7, #222a38)')
    expect(CSS).toContain('--cc-bg: light-dark(#f6f7f9, #10151e)')
    expect(CSS).toContain('--cc-surface-2: light-dark(#f8f9fb, #141a24)')
    expect(CSS).toContain('--cc-card-bg: light-dark(#ffffff, #181f2c)')
    expect(CSS).toContain('--cc-card-border: light-dark(#e4e7ee, rgba(255, 255, 255, 0.105))')
    expect(CSS).toContain('--cc-glass: light-dark(rgba(255, 255, 255, 0.82), rgba(27, 34, 48, 0.88))')
    expect(CSS).toContain('--cc-glass-strong: light-dark(rgba(255, 255, 255, 0.96), rgba(30, 38, 53, 0.96))')
    expect(CSS).toContain('--cc-glass-border: light-dark(rgba(15, 23, 42, 0.10), rgba(255, 255, 255, 0.13))')
    expect(CSS).toContain('--cc-border: light-dark(#e3e6ed, #283142)')
    expect(CSS).toContain('--cc-border-strong: light-dark(#ccd2dd, #3a465e)')
    // The card lifts off the canvas with a hairline top highlight.
    expect(CSS).toContain('inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0.065))')
  })

  it('keeps the canvas palette in sync with the CSS tokens', () => {
    expect(CANVAS_THEME.dark.bg).toBe('#0c1017')
    expect(CANVAS_THEME.dark.dots).toBe('#222a38')
    expect(CANVAS_THEME.light.bg).toBe('#f3f5fa')
    expect(CANVAS_THEME.dark.minimapBg).toBe('#121822')
  })
})

describe('dark contrast', () => {
  it('raises secondary text to AA (>= 5.5:1 on cards)', () => {
    expect(CSS).toContain('--cc-text-3: light-dark(#8b94a5, #8a97ae)')
    expect(contrast('#8a97ae', '#181f2c')).toBeGreaterThanOrEqual(5.5)
    expect(contrast('#a3adbf', '#181f2c')).toBeGreaterThanOrEqual(7)
  })

  it('makes the solid danger button AA with white text', () => {
    expect(CSS).toContain('--cc-danger-solid: light-dark(#dc4c56, #cc3d48)')
    expect(CSS).toContain('--cc-on-danger: #ffffff')
    expect(contrast('#ffffff', '#cc3d48')).toBeGreaterThanOrEqual(4.8)
    // No hard-coded pink-on-white button and no black hover wash.
    expect(CSS).toContain('.cc-btn-danger { background: var(--cc-danger-solid);')
    expect(CSS).toContain('background: color-mix(in srgb, var(--cc-danger-solid) 86%, var(--cc-text));')
    expect(CSS).not.toMatch(/\.cc-btn-danger\s*\{[^}]*color:\s*#fff/)
  })

  it('keeps the dark sticky inks readable on their deep paper', () => {
    const tones = [
      ['#f2df9b', '#2b2414'],
      ['#b7e7ce', '#132920'],
      ['#f3c5d4', '#2e1822'],
      ['#c2d8f8', '#15243a'],
    ] as const
    for (const [ink, paper] of tones) {
      expect(contrast(ink, paper), `${ink} on ${paper}`).toBeGreaterThanOrEqual(9)
    }
    expect(CSS).toContain('--cc-sticky-bg: light-dark(#fff2bf, #2b2414)')
    expect(CSS).toContain('--cc-sticky-bg: light-dark(#dcf5e5, #132920)')
    expect(CSS).toContain('--cc-sticky-bg: light-dark(#ffe1ea, #2e1822)')
    expect(CSS).toContain('--cc-sticky-bg: light-dark(#dfecff, #15243a)')
    // The old multi-screen dark override suite must stay deleted.
    expect(CSS).not.toContain('Dark sticky paper')
    expect(CSS).not.toContain('#e6d79c')
  })
})

describe('dark grouping, edges and media', () => {
  it('thickens group lanes and lifts the label surface in dark', () => {
    expect(CSS).toContain('color-mix(in srgb, var(--cc-group-color) 28%, var(--cc-border))')
    expect(CSS).toContain('color-mix(in srgb, var(--cc-group-color) 7%, transparent)')
    expect(CSS).toContain('--cc-el-bg: color-mix(in srgb, var(--cc-glass-strong) 96%, transparent)')
    expect(CSS).toContain('--cc-el-ink: var(--cc-text-2)')
  })

  it('raises dark dimming so unfocused nodes keep their bearings', () => {
    expect(CSS).toContain('--cc-dim-opacity: 0.32')
    expect(CSS).toContain('--cc-dep-dim-opacity: 0.34')
    expect(CSS).toContain('--cc-edge-dim-opacity: 0.26')
    expect(CSS).toContain('--cc-label-dim-opacity: 0.34')
    expect(CSS).toContain('opacity: var(--cc-dim-opacity)')
  })

  it('backs transparent artwork with a light neutral plate and dims bright covers', () => {
    expect(CSS).toContain('background: light-dark(var(--cc-surface-3), #e9edf4)')
    expect(CSS).toContain('background: light-dark(var(--cc-bg-soft), #e9edf4)')
    expect(CSS).toContain('filter: brightness(var(--cc-media-brightness))')
    expect(CSS).toContain('--cc-media-brightness: 0.94')
  })

  it('exposes the elevated light-dark() kind palette', () => {
    expect(CSS).toContain('--cc-k: light-dark(#5c84f5, #7f9dff)')
    expect(CSS).toContain('--cc-k: light-dark(#cf8f24, #e5b25c)')
    expect(CSS).toContain('--cc-k: light-dark(#8d6ef2, #a993ff)')
  })

  it('falls the host header button back to themed tokens instead of light-only hex', () => {
    expect(CSS).toContain('var(--dsw-alias-border-l2, var(--cc-card-border, light-dark(')
    expect(CSS).toContain('var(--dsw-alias-label-secondary, var(--cc-text-2, light-dark(')
    expect(CSS).not.toContain('--dsw-alias-label-secondary, #5b6472')
    expect(CSS).not.toContain('--dsw-alias-border-l2, #e4e7ee')
  })
})
