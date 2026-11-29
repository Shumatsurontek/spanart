import type { ToolClass } from "../../../adapters/tool-class";

/** Changing a colour changes the look but not pixelsDigest, so the palette has its own id. */
export const PALETTE_ID = "dusk-16/0";

export const PALETTE: readonly (readonly [number, number, number])[] = [
  [0x0b, 0x0c, 0x1e], // 0 night
  [0x15, 0x1a, 0x3a], // 1 deep sky
  [0x23, 0x2b, 0x5c], // 2 sky
  [0x3b, 0x3f, 0x7a], // 3 haze, also dead wood
  [0x5b, 0x3a, 0x29], // 4 bark, soil
  [0x8a, 0x5a, 0x3c], // 5 light bark
  [0x2f, 0x6b, 0x3a], // 6 dark leaf
  [0x58, 0xa5, 0x5c], // 7 leaf
  [0x3f, 0xb8, 0xaf], // 8 teal
  [0xff, 0xb3, 0x47], // 9 amber
  [0xe9, 0xe3, 0x6f], // 10 yellow
  [0xf2, 0x7b, 0xa5], // 11 pink
  [0xb9, 0x8c, 0xf0], // 12 lilac
  [0xff, 0x7a, 0x59], // 13 coral
  [0xe2, 0x3d, 0x4d], // 14 red, reserved for failures
  [0xf6, 0xf4, 0xff], // 15 white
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
