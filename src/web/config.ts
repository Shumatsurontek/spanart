// Set by whoever deploys the page. Both are empty in the repo, which turns the features off.

/** Where the Mint button sends people. Empty hides the button. */
export const WAITLIST_URL = "";

/**
 * Endpoint that counts events. It receives the event name and nothing else: no file,
 * no signals, no digest. Empty disables counting.
 */
export const COUNTER_URL = "";

declare const __ORDER_URL__: string | undefined;

/**
 * Base URL of the order server (worker/), given to the build: `ORDER_URL=https://… bun run
 * build:web`. Empty, the default, hides "Order the print": the poster can still be
 * previewed and downloaded.
 */
export const ORDER_URL: string = typeof __ORDER_URL__ === "string" ? __ORDER_URL__ : "";

/**
 * Countries offered in the order form. The order server has the last word (its
 * ALLOWED_COUNTRIES): keep the two lists alike.
 */
export const SHIP_TO: readonly (readonly [code: string, name: string])[] = [
  ["FR", "France"],
  ["BE", "Belgium"],
  ["DE", "Germany"],
  ["ES", "Spain"],
  ["IT", "Italy"],
  ["NL", "Netherlands"],
];

export const SITE_NAME = "spanart";
