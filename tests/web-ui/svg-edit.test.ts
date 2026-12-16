import { describe, expect, it } from 'vitest'
import {
  AI_SNIPPET_MAX,
  HISTORY_CAP,
  ZOOM_MAX,
  ZOOM_MIN,
  amendSvgHistory,
  buildCssPath,
  canRedoSvgHistory,
  canUndoSvgHistory,
  clampZoom,
  computeFitView,
  createSvgHistory,
  describeSvgSelectionForAi,
  formatCssPathPart,
  formatSvgSelectionSummary,
  formatTransformNumber,
  isJavascriptUrl,
  nudgeTranslate,
  parseCssPath,
  parseTranslate,
  pushSvgHistory,
  redoSvgHistory,
  setTranslate,
  stripTranslate,
  suggestNewSvgPath,
  truncateSvgSnippet,
  undoSvgHistory,
  validateSvgTargetPath,
  wheelZoomFactor,
  withTranslation,
  zoomAtPoint,
  type CssPathPart,
} from '../../packages/web-ui/src/svg-edit'

describe('translate helpers', () => {
  it('parses translate forms (single arg, comma, space, scientific, negative, multiple)', () => {
    expect(parseTranslate('translate(10 20)')).toEqual({ x: 10, y: 20 })
    expect(parseTranslate('translate(10,20)')).toEqual({ x: 10, y: 20 })
    expect(parseTranslate('translate(12.5)')).toEqual({ x: 12.5, y: 0 })
    expect(parseTranslate('translate(1e2 -2.5e1)')).toEqual({ x: 100, y: -25 })
    expect(parseTranslate('translate(-4.5, +6) scale(2)')).toEqual({ x: -4.5, y: 6 })
    expect(parseTranslate('translate(3 4) rotate(30) translate(5 -2)')).toEqual({ x: 8, y: 2 })
    expect(parseTranslate('scale(2) rotate(45)')).toEqual({ x: 0, y: 0 })
    expect(parseTranslate(null)).toEqual({ x: 0, y: 0 })
    expect(parseTranslate(undefined)).toEqual({ x: 0, y: 0 })
    expect(parseTranslate('translate(bad 4)')).toEqual({ x: 0, y: 4 })
  })

  it('strips only translate while preserving other transforms in order', () => {
    expect(stripTranslate('translate(10 20) rotate(30) scale(2)')).toBe('rotate(30) scale(2)')
    expect(stripTranslate('matrix(1 0 0 1 5 6) translate(2,3) skewX(10)')).toBe('matrix(1 0 0 1 5 6) skewX(10)')
    expect(stripTranslate('translate(1 2)')).toBe('')
    expect(stripTranslate(null)).toBe('')
  })

  it('withTranslation preserves rotate/scale/matrix and emits translate first', () => {
    expect(withTranslation('rotate(45) scale(2)', 10, -20)).toBe('translate(10 -20) rotate(45) scale(2)')
    expect(withTranslation('translate(5 5) scale(2)', 10, 20)).toBe('translate(10 20) scale(2)')
    expect(withTranslation('matrix(1 0 0 1 0 0)', 0, 0)).toBe('matrix(1 0 0 1 0 0)')
    expect(withTranslation('translate(5 5)', 0, 0)).toBe('')
    expect(withTranslation(null, 0.12345, -0.0001)).toBe('translate(0.123 0)')
    expect(withTranslation(null, Infinity as unknown as number, 5)).toBe('translate(0 5)')
    expect(setTranslate).toBe(withTranslation)
  })

  it('withTranslation handles negative and scientific inputs and keeps precision', () => {
    expect(withTranslation('rotate(30)', -1e2, 2.5e-1)).toBe('translate(-100 0.25) rotate(30)')
    expect(withTranslation('scale(2)', 12.3456, -7.8912)).toBe('translate(12.346 -7.891) scale(2)')
  })

  it('nudgeTranslate accumulates offsets and preserves other transforms', () => {
    expect(nudgeTranslate('translate(10 20) scale(2)', 5, -5)).toBe('translate(15 15) scale(2)')
    expect(nudgeTranslate('rotate(30)', 10, 0)).toBe('translate(10 0) rotate(30)')
    expect(nudgeTranslate('translate(1e1 -2e1)', -10, 20)).toBe('')
    expect(nudgeTranslate(undefined, 0, 1.5)).toBe('translate(0 1.5)')
  })

  it('formatTransformNumber trims noise and avoids -0', () => {
    expect(formatTransformNumber(0.1 + 0.2)).toBe('0.3')
    expect(formatTransformNumber(-0.0001)).toBe('0')
    expect(formatTransformNumber(Number.NaN)).toBe('0')
    expect(formatTransformNumber(1234567.891)).toBe('1234567.891')
  })
})

describe('zoom / view math', () => {
  it('clampZoom bounds to [0.15, 8]', () => {
    expect(ZOOM_MIN).toBe(0.15)
    expect(ZOOM_MAX).toBe(8)
    expect(clampZoom(0.001)).toBe(0.15)
    expect(clampZoom(100)).toBe(8)
    expect(clampZoom(2)).toBe(2)
    expect(clampZoom(Number.NaN)).toBe(ZOOM_MIN)
    expect(clampZoom(5, 0.5, 4)).toBe(4)
  })

  it('computeFitView centers content and never blows up tiny SVGs past maxZoom', () => {
    const fit = computeFitView(800, 400, 1000, 600, 20)
    // 1000x600 stage with 20px padding fits 800x400 at 1.2x, capped by maxZoom=1
    expect(fit.zoom).toBe(1)
    // centered: pan + content*zoom/2 = stage/2 on both axes
    expect(fit.panX + (800 * fit.zoom) / 2).toBeCloseTo(500, 6)
    expect(fit.panY + (400 * fit.zoom) / 2).toBeCloseTo(300, 6)

    const tiny = computeFitView(20, 20, 1000, 600, 20)
    expect(tiny.zoom).toBe(1)
    expect(tiny.panX).toBeCloseTo(490, 6)
    expect(tiny.panY).toBeCloseTo(290, 6)

    const scaled = computeFitView(1000, 1000, 500, 500, 20)
    expect(scaled.zoom).toBeCloseTo(0.46, 6)
    expect(scaled.panX).toBeCloseTo(20, 6)
    expect(scaled.panY).toBeCloseTo(20, 6)

    const capped = computeFitView(100, 100, 1000, 1000, 10, 2)
    expect(capped.zoom).toBe(2)

    // huge content clamps to ZOOM_MIN and stays centered
    const clamped = computeFitView(1e7, 1e7, 100, 100, 10)
    expect(clamped.zoom).toBe(ZOOM_MIN)
    expect(clamped.panX).toBeCloseTo((100 - 1e7 * ZOOM_MIN) / 2, 3)
  })

  it('zoomAtPoint keeps the content point under the cursor fixed and clamps zoom', () => {
    const view = { zoom: 1, panX: 0, panY: 0 }
    const next = zoomAtPoint(view, 2, 100, 50)
    expect(next.zoom).toBe(2)
    expect(next.panX).toBe(-100)
    expect(next.panY).toBe(-50)
    // content point under (100,50) before: (100, 50); after: (100*2 + panX)=100
    expect(100 * next.zoom + next.panX).toBe(100)
    expect(50 * next.zoom + next.panY).toBe(50)

    const view2 = { zoom: 4, panX: -30, panY: 20 }
    const next2 = zoomAtPoint(view2, 8, 120, 80)
    expect(next2.zoom).toBe(8)
    expect(((120 - view2.panX) / view2.zoom) * next2.zoom + next2.panX).toBeCloseTo(120, 6)
    expect(((80 - view2.panY) / view2.zoom) * next2.zoom + next2.panY).toBeCloseTo(80, 6)

    expect(zoomAtPoint(view, 100, 0, 0).zoom).toBe(ZOOM_MAX)
    expect(zoomAtPoint(view, 0.0001, 0, 0).zoom).toBe(ZOOM_MIN)
  })

  it('wheelZoomFactor zooms in on negative delta and clamps wild deltas', () => {
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1)
    expect(wheelZoomFactor(100)).toBeLessThan(1)
    expect(wheelZoomFactor(0)).toBe(1)
    expect(wheelZoomFactor(-100000)).toBe(wheelZoomFactor(-120))
    expect(wheelZoomFactor(100000)).toBe(wheelZoomFactor(120))
    expect(wheelZoomFactor(Number.NaN)).toBe(1)
  })
})

describe('path helpers', () => {
  it('validateSvgTargetPath normalizes relative paths and rejects unsafe ones', () => {
    expect(validateSvgTargetPath('figures/chart.svg')).toEqual({ ok: true, path: 'figures/chart.svg' })
    expect(validateSvgTargetPath('./figures//chart')).toEqual({ ok: true, path: 'figures/chart.svg' })
    expect(validateSvgTargetPath('figures\\chart.SVG')).toEqual({ ok: true, path: 'figures/chart.SVG' })
    expect(validateSvgTargetPath('  chart  ')).toEqual({ ok: true, path: 'chart.svg' })
    expect(validateSvgTargetPath('')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('../../etc/passwd.svg')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('a/../b.svg')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('/tmp/x.svg')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('C:/x.svg')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('bad\u0000name.svg')).toMatchObject({ ok: false })
    expect(validateSvgTargetPath('.svg')).toMatchObject({ ok: false })
  })

  it('suggestNewSvgPath bumps versions and skips existing candidates', () => {
    expect(suggestNewSvgPath('figures/chart.svg')).toBe('figures/chart-v2.svg')
    expect(suggestNewSvgPath('chart.svg')).toBe('chart-v2.svg')
    expect(suggestNewSvgPath('figures/chart-v2.svg')).toBe('figures/chart-v3.svg')
    expect(suggestNewSvgPath('chart-v9.SVG')).toBe('chart-v10.svg')
    expect(suggestNewSvgPath('chart')).toBe('chart-v2.svg')
    expect(suggestNewSvgPath('../evil.svg')).toBe('untitled-v2.svg')

    const existing = new Set(['figures/chart-v2.svg', 'figures/chart-v3.svg'])
    expect(suggestNewSvgPath('figures/chart.svg', existing)).toBe('figures/chart-v4.svg')
    const check = (candidate: string) => candidate === 'figures/chart-v2.svg'
    expect(suggestNewSvgPath('figures/chart.svg', check)).toBe('figures/chart-v3.svg')
  })

  it('builds, formats and parses CSS paths with id shortcuts and nth-of-type', () => {
    expect(formatCssPathPart({ tag: 'svg' })).toBe('svg')
    expect(formatCssPathPart({ tag: 'g', id: 'layer1' })).toBe('g#layer1')
    expect(formatCssPathPart({ tag: 'text', index: 2, count: 3 })).toBe('text:nth-of-type(2)')
    expect(formatCssPathPart({ tag: 'rect', index: 1, count: 1 })).toBe('rect')

    const parts: CssPathPart[] = [
      { tag: 'svg' },
      { tag: 'g', id: 'layer1', index: 1, count: 2 },
      { tag: 'text', index: 2, count: 3 },
    ]
    const path = buildCssPath(parts)
    expect(path).toBe('svg > g#layer1 > text:nth-of-type(2)')
    expect(parseCssPath(path)).toEqual([
      { tag: 'svg', index: 1, count: 1 },
      { tag: 'g', id: 'layer1' },
      { tag: 'text', index: 2, count: 2 },
    ])
    expect(parseCssPath('rect')).toEqual([{ tag: 'rect', index: 1, count: 1 }])
    expect(buildCssPath([])).toBe('')
  })

  it('isJavascriptUrl catches obfuscated javascript/vbscript/data URLs only', () => {
    expect(isJavascriptUrl('javascript:alert(1)')).toBe(true)
    expect(isJavascriptUrl('  JaVaScRiPt:alert(1)')).toBe(true)
    expect(isJavascriptUrl('java\tscript:alert(1)')).toBe(true)
    expect(isJavascriptUrl('java\nscript :alert(1)')).toBe(true)
    expect(isJavascriptUrl('vbscript:msgbox(1)')).toBe(true)
    expect(isJavascriptUrl('data:text/html,<script>')).toBe(true)
    expect(isJavascriptUrl('#layer1')).toBe(false)
    expect(isJavascriptUrl('https://example.com/a.svg')).toBe(false)
    expect(isJavascriptUrl('')).toBe(false)
    expect(isJavascriptUrl(null)).toBe(false)
    expect(isJavascriptUrl(undefined)).toBe(false)
  })
})

describe('AI handoff helpers', () => {
  it('truncateSvgSnippet cuts to max with an ellipsis', () => {
    expect(truncateSvgSnippet('abc', 10)).toBe('abc')
    expect(truncateSvgSnippet('abcdef', 4)).toBe('abc…')
    const big = `<text>${'x'.repeat(3000)}</text>`
    const cut = truncateSvgSnippet(big, AI_SNIPPET_MAX)
    expect(cut.length).toBe(AI_SNIPPET_MAX)
    expect(cut.endsWith('…')).toBe(true)
    expect(truncateSvgSnippet('', 10)).toBe('')
  })

  it('describeSvgSelectionForAi builds payload with trimming, text rules and optional ids', () => {
    const payload = describeSvgSelectionForAi(
      { path: 'figures/chart.svg', nodeId: 'n1', outputId: 'out1' },
      {
        cssPath: 'svg > g#layer1 > text:nth-of-type(2)',
        elementId: '  title-2 ',
        snippet: '<text id="title-2">Hello</text>',
        text: '  Hello  ',
        tag: 'text',
      },
    )
    expect(payload).toEqual({
      path: 'figures/chart.svg',
      elementCssPath: 'svg > g#layer1 > text:nth-of-type(2)',
      elementId: 'title-2',
      snippet: '<text id="title-2">Hello</text>',
      text: 'Hello',
      nodeId: 'n1',
      outputId: 'out1',
    })
    expect('nodeId' in payload).toBe(true)

    const shape = describeSvgSelectionForAi(
      { path: 'a.svg' },
      { cssPath: 'svg > rect', elementId: '   ', snippet: 'x'.repeat(1500), text: 'should be ignored', tag: 'rect' },
    )
    expect(shape.elementId).toBeNull()
    expect(shape.text).toBeNull()
    expect(shape.snippet.length).toBe(AI_SNIPPET_MAX)
    expect(shape.snippet.endsWith('…')).toBe(true)
    expect('nodeId' in shape).toBe(false)
    expect('outputId' in shape).toBe(false)

    const tspan = describeSvgSelectionForAi(
      { path: 'a.svg' },
      { cssPath: 'svg > text > tspan', elementId: null, snippet: '<tspan>hi</tspan>', text: '   ', tag: 'tspan' },
    )
    expect(tspan.text).toBeNull()
    expect(tspan.elementId).toBeNull()

    expect(formatSvgSelectionSummary(payload)).toContain('figures/chart.svg')
    expect(formatSvgSelectionSummary(payload)).toContain('g#layer1')
    expect(formatSvgSelectionSummary(payload)).toContain('文字：Hello')
  })
})

describe('history helpers', () => {
  it('push/undo/redo with dedupe and redo-tail truncation', () => {
    let h = createSvgHistory('A')
    expect(canUndoSvgHistory(h)).toBe(false)
    expect(canRedoSvgHistory(h)).toBe(false)
    h = pushSvgHistory(h, 'A')
    expect(h.entries).toEqual(['A'])
    h = pushSvgHistory(h, 'B')
    h = pushSvgHistory(h, 'C')
    expect(h).toEqual({ entries: ['A', 'B', 'C'], index: 2 })
    expect(canUndoSvgHistory(h)).toBe(true)
    h = undoSvgHistory(h)
    expect(h.entries[h.index]).toBe('B')
    expect(canRedoSvgHistory(h)).toBe(true)
    h = undoSvgHistory(h)
    expect(h.entries[h.index]).toBe('A')
    expect(undoSvgHistory(h)).toBe(h)
    h = redoSvgHistory(h)
    expect(h.entries[h.index]).toBe('B')
    h = pushSvgHistory(h, 'D')
    expect(h).toEqual({ entries: ['A', 'B', 'D'], index: 2 })
    expect(canRedoSvgHistory(h)).toBe(false)
    expect(redoSvgHistory(h)).toBe(h)
  })

  it('caps the history stack length', () => {
    let h = createSvgHistory('s0')
    for (let i = 1; i < 150; i++) h = pushSvgHistory(h, `s${i}`)
    expect(h.entries.length).toBe(HISTORY_CAP)
    expect(h.entries[h.index]).toBe('s149')
    expect(h.entries[0]).toBe(`s${150 - HISTORY_CAP}`)
    expect(canUndoSvgHistory(h)).toBe(true)
  })

  it('amendSvgHistory replaces only the latest entry when no redo tail exists', () => {
    let h = pushSvgHistory(createSvgHistory('A'), 'B')
    h = amendSvgHistory(h, 'B2')
    expect(h).toEqual({ entries: ['A', 'B2'], index: 1 })
    h = undoSvgHistory(h)
    expect(amendSvgHistory(h, 'X')).toBe(h)
    expect(amendSvgHistory(createSvgHistory('A'), 'A')).toEqual({ entries: ['A'], index: 0 })
  })
})
