// The chains a poster can be paid on, and the USDC contract on each, from Circle's published
// list. Shared by the page and the order server, and fixed here rather than configurable: a
// payment in any other token is not a payment, and a wrong address in a settings file would
// either make every real payment look unpaid or send a buyer's money to the wrong contract.

export interface Chain {
  id: number;
  name: string;
  /** The USDC contract. */
  usdc: string;
  /** Test money: must never buy a real print. */
  testnet: boolean;
  /** A public endpoint, given to a wallet that does not know the chain yet. */
  rpcUrl: string;
  explorer: string;
}

export const CHAINS: Readonly<Record<string, Chain>> = {
  "8453": { id: 8453, name: "Base", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", testnet: false, rpcUrl: "https://mainnet.base.org", explorer: "https://basescan.org" },
  "84532": { id: 84532, name: "Base Sepolia", usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", testnet: true, rpcUrl: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org" },
};

/** USDC has six decimals: one USDC is 1,000,000 units. */
export const UNITS_PER_USDC = 1_000_000n;
