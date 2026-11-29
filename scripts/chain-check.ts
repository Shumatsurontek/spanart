// Checks the order server's chain reader against a real endpoint, reading only: nothing is
// sent, no funds are involved, and the keys used to try signatures are made up on the spot.
//
//   bun run scripts/chain-check.ts [rpcUrl] [chainId] [logRangeBlocks]
//
// Run it against the endpoint you mean to deploy with: providers differ in what they accept,
// above all in how wide a block range one log query may cover (LOG_RANGE_BLOCKS).

import { http, createPublicClient } from "viem";
import { toCoinbaseSmartAccount } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { chainOf, transfersIn, verifyPayment, viemReader } from "../worker/src/chain";
import type { Env } from "../worker/src/env";

const [rpcUrl = "https://sepolia.base.org", chainId = "84532", logRange = "200"] = process.argv.slice(2);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** Recent blocks searched for any USDC transfer to try the reader on. */
const SAMPLE_BLOCKS = 200n;
const MESSAGE = "spanart order chain-check\n35 USDC on Base for one printed poster.";

function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail === "" ? "" : ` (${detail})`}`);
  if (!ok) process.exitCode = 1;
}

const chain = chainOf(chainId);
if (chain === null) throw new Error(`chain ${chainId} is not one the order server knows`);
const reader = viemReader({ RPC_URL: rpcUrl } as Env);
// The smart-wallet helper needs to know the chain to build its signature; the reader does not.
const client = createPublicClient({ chain: chainId === "8453" ? base : baseSepolia, transport: http(rpcUrl) });

check("the endpoint serves the chain", (await reader.chainId()) === Number(chainId));
const head = await reader.blockNumber();
check("it answers the chain height", head > 0n, `block ${head}`);

// A real USDC transfer, whoever made it.
const logs = (await client.request({
  method: "eth_getLogs",
  params: [{ address: chain.token as `0x${string}`, topics: [TRANSFER_TOPIC], fromBlock: `0x${(head - SAMPLE_BLOCKS).toString(16)}`, toBlock: `0x${(head - 20n).toString(16)}` }],
})) as { transactionHash: string }[];
check("a recent USDC transfer exists to try the reader on", logs.length > 0, `${logs.length} in ${SAMPLE_BLOCKS} blocks`);

const sample = logs[0];
if (sample !== undefined) {
  const hash = sample.transactionHash;
  const receipt = await reader.receipt(hash);
  const [transfer] = receipt === null ? [] : transfersIn(receipt, chain.token, hash);
  check("its receipt is read and its transfer decoded", transfer !== undefined && transfer.units > 0n);
  if (transfer !== undefined) {
    const expected = { token: chain.token, payTo: transfer.to, payer: transfer.from, units: transfer.units, afterBlock: transfer.blockNumber - 1n, minConfirmations: 10n };
    const verdict = async (change: Partial<typeof expected>) => {
      const answer = await verifyPayment(reader, hash, { ...expected, ...change });
      return answer.paid ? "paid" : answer.pending ? "pending" : answer.reason;
    };
    check("it pays an order expecting exactly it", (await verdict({})) === "paid");
    check("one unit more is underpaid", (await verdict({ units: transfer.units + 1n })) === "UNDERPAID");
    check("another payer is refused", (await verdict({ payer: `0x${"01".repeat(20)}` })) === "WRONG_PAYER");
    check("another recipient is refused", (await verdict({ payTo: `0x${"01".repeat(20)}` })) === "NO_TRANSFER");
    check("another token is refused", (await verdict({ token: `0x${"01".repeat(20)}` })) === "NO_TRANSFER");
    check("an order created after it is refused", (await verdict({ afterBlock: transfer.blockNumber })) === "TOO_EARLY");
    check("too few confirmations waits", (await verdict({ minConfirmations: head })) === "pending");

    const from = transfer.blockNumber - BigInt(logRange) + 1n;
    // The reason for a refusal is printed by the reader itself.
    const found = await reader.transfers(chain.token, transfer.from, transfer.to, from, transfer.blockNumber).catch(() => null);
    check(`a log query over ${logRange} blocks is accepted and finds it`, found?.some((other) => other.hash === hash) === true, found === null ? "refused: lower LOG_RANGE_BLOCKS" : `${found.length} found`);
  }
}
check("a transaction that does not exist has no receipt", (await reader.receipt(`0x${"00".repeat(31)}01`)) === null);

// Signatures. A plain key, then a contract wallet that is not even deployed yet (ERC-6492),
// which is what a new Coinbase Smart Wallet presents.
const key = privateKeyToAccount(generatePrivateKey());
const signature = await key.signMessage({ message: MESSAGE });
check("a plain wallet's signature is recognised", await reader.signed(key.address, MESSAGE, signature));
check("not for another message", !(await reader.signed(key.address, `${MESSAGE} `, signature)));
check("not for another wallet", !(await reader.signed(`0x${"01".repeat(20)}`, MESSAGE, signature)));

const smart = await toCoinbaseSmartAccount({ client, owners: [privateKeyToAccount(generatePrivateKey())], version: "1.1" });
const smartSignature = await smart.signMessage({ message: MESSAGE });
check("a contract wallet's signature is recognised", await reader.signed(smart.address, MESSAGE, smartSignature), `${smartSignature.length / 2} bytes`);
check("not for another message", !(await reader.signed(smart.address, `${MESSAGE} `, smartSignature)));
