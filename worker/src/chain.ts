// Reading a payment on Base. The Worker never signs or sends anything: it holds no wallet
// key. It reads the chain and decides whether a transfer pays for an order.
//
// There is no contract of ours. The buyer sends USDC straight to the merchant's wallet, and
// what ties that transfer to an order is a message the paying wallet signed beforehand.
// Without the signature, anyone could spot a public transfer to the merchant and claim it.

import { http, createPublicClient } from "viem";
import { CHAINS } from "../../src/chains";
import type { Env } from "./env";
import { ProviderError } from "./shared";

/** keccak256("Transfer(address,address,uint256)"): the topic of every ERC-20 transfer. */
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const RPC_TIMEOUT_MS = 15_000;
const MAX_LOGGED_DETAIL = 200;

/** The chain this server is set to and its USDC contract, or null when it is not one it knows. */
export function chainOf(chainId: string): { token: string; testnet: boolean } | null {
  const chain = CHAINS[chainId];
  return chain === undefined ? null : { token: chain.usdc, testnet: chain.testnet };
}

export interface ChainLog {
  address: string;
  topics: readonly string[];
  data: string;
}

export interface ChainReceipt {
  succeeded: boolean;
  blockNumber: bigint;
  logs: readonly ChainLog[];
}

export interface Transfer {
  hash: string;
  blockNumber: bigint;
  from: string;
  to: string;
  units: bigint;
}

/** The few questions asked of the chain. An interface so tests answer them without a network. */
export interface ChainReader {
  /** The chain the endpoint actually serves. */
  chainId(): Promise<number>;
  blockNumber(): Promise<bigint>;
  /** Null while the transaction is not in a block. */
  receipt(hash: string): Promise<ChainReceipt | null>;
  /** Transfers of `token` from one wallet to another, in a block range. */
  transfers(token: string, from: string, to: string, fromBlock: bigint, toBlock: bigint): Promise<Transfer[]>;
  /** Whether `address` signed `message`: a plain key, or a contract wallet (ERC-1271, ERC-6492). */
  signed(address: string, message: string, signature: string): Promise<boolean>;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const isHash = (value: string): boolean => /^0x[0-9a-fA-F]{64}$/.test(value);
export const isAddress = (value: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(value);
export const isTxHash = isHash;

/** The address in an indexed topic: the last 20 of its 32 bytes. */
function topicAddress(topic: string): string {
  return `0x${topic.slice(-40)}`;
}

/** Every transfer of `token` recorded in a receipt's logs. */
export function transfersIn(receipt: ChainReceipt, token: string, hash: string): Transfer[] {
  const found: Transfer[] = [];
  for (const log of receipt.logs) {
    // The emitting contract is what makes a transfer a USDC transfer: any contract can emit
    // a look-alike event.
    if (!same(log.address, token) || log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 3 || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    found.push({ hash, blockNumber: receipt.blockNumber, from: topicAddress(log.topics[1]!), to: topicAddress(log.topics[2]!), units: BigInt(log.data) });
  }
  return found;
}

export interface Expected {
  token: string;
  payTo: string;
  /** The wallet that signed for the order. */
  payer: string;
  units: bigint;
  /**
   * Chain height when the order was created. A payment in that block or an earlier one was
   * made before the order existed and cannot be for it. A block number rather than a time:
   * it is the chain's own clock, so ours being a few seconds off cannot refuse a real payment.
   */
  afterBlock: bigint;
  minConfirmations: bigint;
}

export type Verdict =
  | { paid: true; blockNumber: bigint }
  | { paid: false; pending: true; confirmations: bigint }
  /** Refused for good: this transaction will never pay for this order. */
  | { paid: false; pending: false; reason: "TX_FAILED" | "NO_TRANSFER" | "WRONG_PAYER" | "UNDERPAID" | "TOO_EARLY" };

/** Does this transaction pay for that order? Every rule here is necessary. */
export async function verifyPayment(chain: ChainReader, hash: string, expected: Expected): Promise<Verdict> {
  const receipt = await chain.receipt(hash);
  if (receipt === null) return { paid: false, pending: true, confirmations: 0n };
  if (!receipt.succeeded) return { paid: false, pending: false, reason: "TX_FAILED" };

  const toMerchant = transfersIn(receipt, expected.token, hash).filter((transfer) => same(transfer.to, expected.payTo));
  if (toMerchant.length === 0) return { paid: false, pending: false, reason: "NO_TRANSFER" };
  const fromPayer = toMerchant.filter((transfer) => same(transfer.from, expected.payer));
  if (fromPayer.length === 0) return { paid: false, pending: false, reason: "WRONG_PAYER" };
  const units = fromPayer.reduce((sum, transfer) => sum + transfer.units, 0n);
  if (units < expected.units) return { paid: false, pending: false, reason: "UNDERPAID" };
  if (receipt.blockNumber <= expected.afterBlock) return { paid: false, pending: false, reason: "TOO_EARLY" };

  const confirmations = (await chain.blockNumber()) - receipt.blockNumber + 1n;
  if (confirmations < expected.minConfirmations) return { paid: false, pending: true, confirmations };
  return { paid: true, blockNumber: receipt.blockNumber };
}

/** The chain, read through a JSON-RPC endpoint with viem. */
export function viemReader(env: Env): ChainReader {
  const client = createPublicClient({ transport: http(env.RPC_URL, { timeout: RPC_TIMEOUT_MS, retryCount: 1 }) });
  // A node that does not answer is an outage to retry, not a verdict on the payment.
  const ask = async <Result>(question: () => Promise<Result>): Promise<Result> => {
    try {
      return await question();
    } catch (error) {
      if ((error as Error).name === "TransactionReceiptNotFoundError") throw error;
      // Said in the logs before it becomes "unavailable": a node that refuses a request (a
      // log range wider than it allows, a quota) is a setting to fix, and must be findable.
      const { name, details } = error as Error & { details?: unknown };
      console.error(`chain: ${name}${typeof details === "string" ? `: ${details.slice(0, MAX_LOGGED_DETAIL)}` : ""}`);
      throw new ProviderError("chain", 0);
    }
  };
  return {
    chainId: () => ask(() => client.getChainId()),
    blockNumber: () => ask(() => client.getBlockNumber()),
    async receipt(hash) {
      try {
        const receipt = await ask(() => client.getTransactionReceipt({ hash: hash as `0x${string}` }));
        return { succeeded: receipt.status === "success", blockNumber: receipt.blockNumber, logs: receipt.logs };
      } catch (error) {
        if ((error as Error).name === "TransactionReceiptNotFoundError") return null;
        throw error;
      }
    },
    async transfers(token, from, to, fromBlock, toBlock) {
      const pad = (address: string): `0x${string}` => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
      const logs = await ask(() =>
        client.request({
          method: "eth_getLogs",
          params: [{ address: token as `0x${string}`, topics: [TRANSFER_TOPIC, pad(from), pad(to)], fromBlock: `0x${fromBlock.toString(16)}`, toBlock: `0x${toBlock.toString(16)}` }],
        }),
      );
      return (logs as { transactionHash: string; blockNumber: string; topics: string[]; data: string }[]).map((log) => ({
        hash: log.transactionHash,
        blockNumber: BigInt(log.blockNumber),
        from: topicAddress(log.topics[1]!),
        to: topicAddress(log.topics[2]!),
        units: BigInt(log.data),
      }));
    },
    signed: (address, message, signature) => ask(() => client.verifyMessage({ address: address as `0x${string}`, message, signature: signature as `0x${string}` })),
  };
}
