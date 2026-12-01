// A season owns every constant that can change a pixel. Nothing here is shared with
// another season: editing a shared constant would silently redraw frozen pieces.

/** Side of the square pixel grid. */
export const GRID = 64;
/** Most nodes this season can draw. Must cover MAX_NODES of the signals it accepts. */
export const MAX_NODES_DRAWN = 512;
