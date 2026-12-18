import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FLOW_AUTO_PAN } from '../../packages/web-ui/src/flow-props'

/**
 * Regression: React Flow auto-pans when the pointer is within 40px of the
 * inside edge of the canvas. In the 400–650px sidebar that made the whole
 * board pan (visibly "jitter") as soon as a group frame near the top was
 * grabbed — before the pointer even moved. The canvas keeps Space/middle/
 * minimap panning, so the edge band is disabled.
 */
describe('canvas auto-pan props', () => {
  it('disables every drag-time edge auto-pan', () => {
    expect(FLOW_AUTO_PAN).toEqual({
      autoPanOnNodeDrag: false,
      autoPanOnSelection: false,
      autoPanOnConnect: false,
    })
  })

  it('is wired into the ReactFlow canvas (guards against silently re-enabling pan)', () => {
    const source = readFileSync(new URL('../../packages/web-ui/src/CanvasBoard.tsx', import.meta.url), 'utf8')
    expect(source).toContain("{...FLOW_AUTO_PAN}")
    expect(source).toMatch(/from '\.\/flow-props'/)
    // A literal `autoPanOnNodeDrag` prop would override the spread.
    expect(source).not.toMatch(/\bautoPanOn(?:NodeDrag|Selection|Connect)=/)
  })
})