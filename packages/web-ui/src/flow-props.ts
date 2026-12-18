/**
 * React Flow panning props for the bounded sidebar canvas.
 *
 * React Flow auto-pans whenever the pointer comes within **40px of the inside
 * edge** of the canvas while dragging a node, the selection box or a
 * connection. In a 400–650px sidebar most group frames and top-row cards sit
 * inside that band: grabbing a frame's header (≈20–35px below the top of the
 * canvas) made the whole viewport start panning on drag start and the canvas
 * visibly jittered before the pointer moved at all.
 *
 * The board stays pannable through Space+drag, middle-drag, the minimap and the
 * bottom dock, so the built-in edge band only costs precision here. Keep these
 * flags together so the intent (and the regression test) is obvious.
 */
export const FLOW_AUTO_PAN = {
  autoPanOnNodeDrag: false,
  autoPanOnSelection: false,
  autoPanOnConnect: false,
} as const satisfies {
  autoPanOnNodeDrag: boolean;
  autoPanOnSelection: boolean;
  autoPanOnConnect: boolean;
};