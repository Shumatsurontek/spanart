import type { ToolClass } from "../../../adapters/tool-class";

// A season in a brand's colours: the same drawing as season 0 on paper instead of a night
// sky, with one accent. The brand is made up; it shows what a branded season is.

/** Changing a colour changes the look but not pixelsDigest, so the palette has its own id. */
export const PALETTE_ID = "paper-16/0";

export const PALETTE: readonly (readonly [number, number, number])[] = [
  [0xf5, 0xef, 0xe2], // 0 paper
  [0xec, 0xe4, 0xd2], // 1 paper, a shade down
  [0xe1, 0xd7, 0xc0], // 2 paper, two shades down
  [0xb9, 0xac, 0x92], // 3 dust, also dead wood
  [0x4a, 0x35, 0x2a], // 4 bark, soil
  [0x7a, 0x5b, 0x45], // 5 light bark
  [0x1f, 0x5c, 0x4d], // 6 dark leaf
  [0x3d, 0x8f, 0x76], // 7 leaf
  [0x1b, 0x7f, 0x9e], // 8 lagoon
  [0xf0, 0x5a, 0x28], // 9 the brand's accent
  [0xd9, 0xa4, 0x1c], // 10 ochre
  [0xd6, 0x4f, 0x7d], // 11 rose
  [0x7c, 0x5c, 0xc4], // 12 violet
  [0xb8, 0x3a, 0x1f], // 13 rust
  [0xc8, 0x1e, 0x33], // 14 red, reserved for failures
  [0x1d, 0x1b, 0x2e], // 15 ink
];

export const C = {
  night: 0,
  deepSky: 1,
  sky: 2,
  haze: 3,
  bark: 4,
  barkLight: 5,
  leafDark: 6,
  leaf: 7,
  teal: 8,
  amber: 9,
  yellow: 10,
  pink: 11,
  lilac: 12,
  coral: 13,
  red: 14,
  white: 15,
} as const;

export const TOOL_COLOR: Record<ToolClass, number> = {
  delegate: C.coral,
  data: C.yellow,
  search: C.teal,
  comms: C.pink,
  memory: C.lilac,
  file: C.white,
  code: C.amber,
  other: C.haze,
};
