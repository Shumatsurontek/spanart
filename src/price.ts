// What a printed poster costs, in USDC. A pure function of the pieces, shared by the page
// and the order server: the page shows it, the server states it before anything is signed
// and then checks the on-chain payment against that exact amount.
//
// The price follows the size of the plant, not a rarity score. A large run is a trophy and
// is priced as one; real rarity would need a population we do not have (we see nobody's
// runs) and a provenance the signals do not carry.
//
// This table is not part of a season: a price has to be able to change. What matters is that
// each order records the amount it was quoted.

import { UNITS_PER_USDC } from "./chains";
import type { GardenRef } from "./codec";
import { SpanartError } from "./errors";
import { type SizeName, describeTraits } from "./traits";

const SINGLE_PRICE_USDC: Record<SizeName, number> = { Sprout: 35, Sapling: 35, Tree: 45, Elder: 59, Grove: 79 };
/** As much as the dearest single plant: adding a plant to a Grove must not make its poster cheaper. */
const GARDEN_PRICE_USDC = 79;

export interface Price {
  /** Whole USDC, for display. */
  usdc: number;
  /** The same amount in the token's smallest unit, for the transfer. */
  units: bigint;
  /** What set the price: a size, or "Garden". */
  tier: SizeName | "Garden";
}

/** The price of the poster of these pieces: by size for one plant, flat for a garden. */
export function priceOf(garden: GardenRef): Price {
  const [first] = garden.pieces;
  if (first === undefined) throw new SpanartError("GARDEN_SIZE", "a poster needs at least one piece");
  const tier = garden.pieces.length === 1 ? describeTraits(first).size : "Garden";
  const usdc = tier === "Garden" ? GARDEN_PRICE_USDC : SINGLE_PRICE_USDC[tier];
  return { usdc, units: BigInt(usdc) * UNITS_PER_USDC, tier };
}
