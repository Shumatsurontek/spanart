// Ordering the print: the one flow where something leaves the browser, and where money
// moves. Every step says what is happening, and every stop says whether anything was paid.
//
//   wallet connects -> /order (quote) -> wallet signs the order -> /intent
//   -> wallet transfers USDC to the merchant -> /confirm until the chain has confirmed it
//
// The order server is not believed on its word: the page checks that the quote is for the
// poster on screen, at the price it showed, in the real USDC of a chain it knows, before the
// wallet is asked for anything.

import { CHAINS, type Chain } from "../chains";
import { type GardenRef, encodeGarden } from "../codec";
import { type Poster, type PosterKind, posterPieces } from "../poster";
import { type Price, priceOf } from "../price";
import { ORDER_URL } from "./config";
import { count, setStatus } from "./dom";
import { type FoundWallet, WalletError, connect, sendToken, sign, tokenBalance, useChain } from "./wallet";

const ORDER_TIMEOUT_MS = 20_000;
const CONFIRM_POLL_MS = 3_000;
/** About three minutes of waiting on screen; after that the server keeps looking on its own. */
const MAX_CONFIRM_POLLS = 60;
/** The server forgets an unpaid order after a day; so does the page. */
const ORDER_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Times a step is sent again when the server says it is busy, and the wait between two. */
const MAX_BUSY_RETRIES = 3;
const BUSY_RETRY_MS = 1_500;
const STORE_KEY = "spanart.order";

export interface Shipping {
  name: string;
  line1: string;
  line2: string;
  city: string;
  postalCode: string;
  country: string;
  email: string;
}

/** What the page remembers of an order in progress, to pick it up after a reload. Nothing personal. */
interface Pending {
  orderId: string;
  startedAt: number;
  txHash?: string;
}

/** A stop that is not a bug: said to the buyer as it is. */
class Stop extends Error {}

const DONE: Record<string, string> = {
  submitted: "Paid. Your poster is at the printer.",
  paid: "Paid. Your poster goes to print in a few minutes.",
  needs_attention: "Paid. This order needs a look from us before it prints.",
};

function remember(pending: Pending): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(pending));
  } catch (error) {
    // Storage can be refused (private browsing). The order goes on; only picking it up after
    // a reload is lost, and the server finds the payment by itself anyway.
    if (!(error instanceof DOMException)) throw error;
  }
}

function forget(): void {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

function remembered(): Pending | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    const { orderId, startedAt, txHash } = (parsed ?? {}) as Record<string, unknown>;
    if (typeof orderId !== "string" || typeof startedAt !== "number") return null;
    return { orderId, startedAt, ...(typeof txHash === "string" ? { txHash } : {}) };
  } catch (error) {
    // Refused storage, or an entry this page did not write: there is nothing to resume.
    if (error instanceof DOMException || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** The server did not answer: a network failure or a timeout, not a bug. */
function isOutage(error: unknown): boolean {
  return error instanceof TypeError || (error as Error).name === "TimeoutError";
}

async function api(path: string, body: unknown): Promise<{ status: number; answer: Record<string, unknown> }> {
  const response = await fetch(`${ORDER_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ORDER_TIMEOUT_MS) });
  let answer: unknown = null;
  try {
    answer = await response.json();
  } catch (error) {
    // An error page from the platform in front of the server is not JSON. The status says enough.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { status: response.status, answer: typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {} };
}

const reason = (result: { status: number; answer: Record<string, unknown> }) => (typeof result.answer.error === "string" ? result.answer.error : String(result.status));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A step sent again while the server answers that it is busy (503). Its store takes one
 * write a second per order, so a wallet that signs within a second of the quote arrives too
 * early; a moment later the same request goes through.
 */
async function apiWhenFree(path: string, body: unknown): Promise<Awaited<ReturnType<typeof api>>> {
  let result = await api(path, body);
  for (let retry = 0; retry < MAX_BUSY_RETRIES && result.status === 503; retry++) {
    await sleep(BUSY_RETRY_MS);
    result = await api(path, body);
  }
  return result;
}

/** Ask the server about a sent payment until it is confirmed, refused, or we stop waiting. */
async function follow(orderId: string, txHash: string, statusId: string): Promise<void> {
  const reference = `Order ${orderId}.`;
  for (let poll = 0; poll < MAX_CONFIRM_POLLS; poll++) {
    let result: Awaited<ReturnType<typeof api>> | null = null;
    try {
      result = await api("/confirm", { orderId, txHash });
    } catch (error) {
      if (!isOutage(error)) throw error;
    }
    if (result === null || result.status === 503) {
      setStatus(statusId, "Payment sent. Waiting for the order server to answer…");
    } else if (result.status === 202) {
      setStatus(statusId, `Payment sent. Waiting for the network to confirm it (${Number(result.answer.confirmations)} of ${Number(result.answer.needed)})…`);
    } else if (result.status === 200 && typeof result.answer.state === "string" && DONE[result.answer.state] !== undefined) {
      forget();
      count("order_paid");
      setStatus(statusId, `${DONE[result.answer.state]} ${reference}`);
      return;
    } else {
      // The server read the payment and will not take it for this order. Nothing here can fix
      // that; the two references are what a person needs to sort it out.
      forget();
      setStatus(statusId, `Your payment was sent, but it could not be matched to this order (${reason(result)}). Keep these to get it sorted: order ${orderId}, transaction ${txHash}.`, true);
      return;
    }
    await sleep(CONFIRM_POLL_MS);
  }
  setStatus(statusId, `Your payment was sent. Confirming it is taking longer than usual: you can close this page, we keep looking for it and print as soon as it is found. ${reference}`);
}

/** The order server's quote, once the page has checked it against what it showed. */
interface Quote {
  orderId: string;
  chain: Chain;
  /** What this page computes the poster to cost on that chain. The quote had to equal it. */
  price: Price;
  payTo: string;
  message: string;
}

function checkedQuote(result: { status: number; answer: Record<string, unknown> }, poster: Poster, garden: GardenRef): Quote {
  const { orderId, posterDigest, units, chainId, token, payTo, message } = result.answer;
  if (result.status !== 200 || typeof orderId !== "string") throw new Stop(`The order could not be started (${reason(result)}).`);
  // The server would print a different sheet than the one on screen.
  if (posterDigest !== poster.digest) throw new Stop("The order server would print a different poster than this preview. Reload the page and try again.");
  const chain = CHAINS[String(chainId)];
  const mismatch = new Stop("The order server's answer does not match this page (price, network or token). Reload the page and try again.");
  if (chain === undefined || typeof token !== "string" || token.toLowerCase() !== chain.usdc.toLowerCase()) throw mismatch;
  // A test network has its own, smaller prices; the page computes them too.
  const price = priceOf(garden, chain.testnet);
  if (units !== price.units.toString() || typeof payTo !== "string" || typeof message !== "string" || !message.includes(orderId)) throw mismatch;
  return { orderId, chain, price, payTo, message };
}

/** The price of the poster of these pieces, as the order server will quote it. */
export function posterPrice(garden: GardenRef): Price {
  return priceOf({ season: garden.season, pieces: posterPieces(garden) });
}

/**
 * Take the buyer from the form to a confirmed payment. Resolves when the flow is over, well
 * or not: the outcome is on screen. Answers whether a payment left the wallet, in which case
 * this order must not be started again. Throws only on a bug.
 */
export async function placeOrder(garden: GardenRef, kind: PosterKind, poster: Poster, shipping: Shipping, wallet: FoundWallet, statusId: string): Promise<"sent" | "stopped"> {
  const say = (text: string) => setStatus(statusId, text);
  // Only the pieces the poster shows are sent; the server redraws the same sheet from them.
  const shownGarden = { season: garden.season, pieces: posterPieces(garden) };
  let sentHash: string | null = null;
  let orderId: string | null = null;
  /** True while the wallet has the transfer: an error then does not tell whether it was sent. */
  let paying = false;
  try {
    say("Connect your wallet…");
    const address = await connect(wallet.provider);

    say("Preparing your order…");
    count("order_click");
    const { chain, price, ...quote } = checkedQuote(await api("/order", { garden: encodeGarden(shownGarden), kind, shipping }), poster, shownGarden);
    orderId = quote.orderId;
    remember({ orderId, startedAt: Date.now() });

    await useChain(wallet.provider, chain);
    say("Sign the order in your wallet. Signing costs nothing: it tells us which wallet will pay.");
    const signature = await sign(wallet.provider, address, quote.message);
    const intent = await apiWhenFree("/intent", { orderId, address, signature });
    if (intent.status !== 200) throw new Stop(`The signature was not accepted (${reason(intent)}).`);

    const balance = await tokenBalance(wallet.provider, chain.usdc, address);
    if (balance < price.units) throw new Stop(`This wallet holds ${(Number(balance) / 1e6).toFixed(2)} USDC on ${chain.name}; the poster is ${price.usdc} USDC.`);

    say(`Confirm the payment of ${price.usdc} USDC in your wallet${chain.testnet ? " (test network: no real money, no real print)" : ""}.`);
    paying = true;
    sentHash = await sendToken(wallet.provider, address, chain.usdc, quote.payTo, price.units);
    paying = false;
    remember({ orderId, startedAt: Date.now(), txHash: sentHash });
    await follow(orderId, sentHash, statusId);
    return "sent";
  } catch (error) {
    // After the transfer left the wallet, "nothing was paid" would be a lie: say what is true.
    const paid =
      sentHash === null
        ? "Nothing was paid."
        : `Your payment was sent; we look for it on our side and print as soon as it is found. Order ${orderId}.`;
    if (error instanceof Stop) setStatus(statusId, `${error.message} ${paid}`, true);
    else if (error instanceof WalletError && error.reason === "rejected") setStatus(statusId, `Declined in the wallet. ${paid}`, true);
    // A wallet can fail after it has broadcast. Only the wallet knows; the server will find the
    // payment either way.
    else if (error instanceof WalletError && paying) setStatus(statusId, `The wallet reported an error (${error.message}). If it shows the payment as sent, we will find it and print your poster; if not, nothing was paid. Order ${orderId}.`, true);
    else if (error instanceof WalletError) setStatus(statusId, `The wallet could not do it: ${error.message}. ${paid}`, true);
    else if (isOutage(error)) setStatus(statusId, `The order server did not answer. ${paid}`, true);
    else throw error;
    return sentHash === null ? "stopped" : "sent";
  }
}

/** Pick up an order the buyer left in progress: a reload, or the tab closed after paying. */
export async function resumeOrder(statusId: string): Promise<void> {
  const pending = remembered();
  if (ORDER_URL === "" || pending === null) return;
  if (pending.txHash !== undefined) return follow(pending.orderId, pending.txHash, statusId);
  if (Date.now() - pending.startedAt > ORDER_LIFETIME_MS) return forget();
  let result: Awaited<ReturnType<typeof api>>;
  try {
    result = await api("/status", { orderId: pending.orderId });
  } catch (error) {
    // The server is unreachable: nothing to tell yet. The entry stays for the next visit.
    if (isOutage(error)) return;
    throw error;
  }
  const state = result.answer.state;
  if (result.status === 404) forget();
  else if (result.status === 200 && typeof state === "string" && DONE[state] !== undefined) {
    forget();
    setStatus(statusId, `${DONE[state]} Order ${pending.orderId}.`);
  } else if (result.status === 200 && result.answer.signed === true) {
    setStatus(statusId, `You started an order (${pending.orderId}). If you confirmed its payment in your wallet, we are looking for it and it will print; if you did not, nothing was paid.`);
  }
}
