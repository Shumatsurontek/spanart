// The buyer's wallet, spoken to in plain EIP-1193 requests: no library, so the page stays
// small. Only wallets present in the browser are found (an extension, or the browser inside
// a wallet app). This module never sees a key: the wallet signs and sends, and shows the
// buyer what it is about to do.

import type { Chain } from "../chains";

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface FoundWallet {
  name: string;
  provider: Eip1193;
}

/** rejected: the buyer said no in the wallet. failed: the wallet could not do it. */
export class WalletError extends Error {
  constructor(
    readonly reason: "rejected" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "WalletError";
  }
}

/** EIP-1193: the user rejected the request. */
const USER_REJECTED = 4001;
/** The wallet does not know the chain it is asked to switch to. */
const UNKNOWN_CHAIN = 4902;
/** transfer(address,uint256) and balanceOf(address), the two ERC-20 calls made here. */
const TRANSFER_SELECTOR = "0xa9059cbb";
const BALANCE_SELECTOR = "0x70a08231";
/** Wallets listed when several are installed. */
const MAX_WALLETS = 12;

const announced = new Map<string, FoundWallet>();

/**
 * Start listening for wallets (EIP-6963). Each installed wallet announces itself, so two
 * extensions do not fight over one global. Called once when the page loads.
 */
export function watchWallets(): void {
  window.addEventListener("eip6963:announceProvider", (event) => {
    const detail = (event as CustomEvent<{ info?: { uuid?: unknown; name?: unknown }; provider?: Eip1193 }>).detail;
    const { uuid, name } = detail?.info ?? {};
    if (typeof uuid !== "string" || typeof name !== "string" || typeof detail.provider?.request !== "function") return;
    if (announced.size < MAX_WALLETS || announced.has(uuid)) announced.set(uuid, { name, provider: detail.provider });
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

/** The wallets in this browser. Older ones only set `window.ethereum`. */
export function foundWallets(): FoundWallet[] {
  if (announced.size > 0) return [...announced.values()];
  const legacy = (window as { ethereum?: Eip1193 }).ethereum;
  return typeof legacy?.request === "function" ? [{ name: "Browser wallet", provider: legacy }] : [];
}

async function ask(provider: Eip1193, method: string, params: unknown[]): Promise<unknown> {
  try {
    return await provider.request({ method, params });
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (code === USER_REJECTED || code === "ACTION_REJECTED") throw new WalletError("rejected", "declined in the wallet");
    const failure = new WalletError("failed", `the wallet answered an error${typeof code === "number" ? ` (${code})` : ""}`);
    // The code is what the caller branches on; the wallet's own text goes to the console only.
    console.error(`wallet: ${method} failed`, code, message);
    throw Object.assign(failure, { code });
  }
}

const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const isAddress = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

/** Ask the wallet for its account. This is the moment the buyer sees a connection prompt. */
export async function connect(provider: Eip1193): Promise<string> {
  const accounts = await ask(provider, "eth_requestAccounts", []);
  const first = Array.isArray(accounts) ? accounts[0] : undefined;
  if (!isAddress(first)) throw new WalletError("failed", "the wallet gave no account");
  return first;
}

/** Put the wallet on the chain the order is paid on, teaching it the chain if it is new to it. */
export async function useChain(provider: Eip1193, chain: Chain): Promise<void> {
  const chainId = `0x${chain.id.toString(16)}`;
  try {
    await ask(provider, "wallet_switchEthereumChain", [{ chainId }]);
  } catch (error) {
    if ((error as { code?: unknown }).code !== UNKNOWN_CHAIN) throw error;
    await ask(provider, "wallet_addEthereumChain", [
      { chainId, chainName: chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [chain.rpcUrl], blockExplorerUrls: [chain.explorer] },
    ]);
  }
  // Some wallets answer the switch without making it. Paying on another chain would send
  // real money where the order server never looks.
  const now = await ask(provider, "eth_chainId", []);
  if (typeof now !== "string" || Number.parseInt(now, 16) !== chain.id) throw new WalletError("failed", `the wallet did not switch to ${chain.name}`);
}

/** Have the wallet sign a readable message. Costs nothing and moves nothing. */
export async function sign(provider: Eip1193, address: string, message: string): Promise<string> {
  const hex = `0x${[...new TextEncoder().encode(message)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const signature = await ask(provider, "personal_sign", [hex, address]);
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) throw new WalletError("failed", "the wallet gave no signature");
  return signature;
}

/** How much of a token an address holds, in the token's smallest unit. */
export async function tokenBalance(provider: Eip1193, token: string, address: string): Promise<bigint> {
  const answer = await ask(provider, "eth_call", [{ to: token, data: `${BALANCE_SELECTOR}${word(address)}` }, "latest"]);
  if (typeof answer !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(answer)) throw new WalletError("failed", "the wallet could not read the balance");
  return BigInt(answer);
}

/** Ask the wallet to transfer a token. The wallet shows the buyer the transfer before sending. */
export async function sendToken(provider: Eip1193, from: string, token: string, to: string, units: bigint): Promise<string> {
  if (!isAddress(to) || !isAddress(token) || units <= 0n) throw new Error("assertion failed: a transfer has a token, a recipient and an amount");
  const data = `${TRANSFER_SELECTOR}${word(to)}${word(units.toString(16))}`;
  const hash = await ask(provider, "eth_sendTransaction", [{ from, to: token, data, value: "0x0" }]);
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new WalletError("failed", "the wallet gave no transaction");
  return hash;
}
