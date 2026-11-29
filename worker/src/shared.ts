/** A call to an outside service that did not succeed. */
export class ProviderError extends Error {
  constructor(
    readonly provider: "prodigi" | "chain" | "ledger" | "store",
    /** HTTP status, or 0 when the call never got an answer. */
    readonly status: number,
  ) {
    super(`${provider} answered ${status === 0 ? "nothing" : status}`);
    this.name = "ProviderError";
  }

  /** A refusal of this exact request: sending it again cannot succeed. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

/** Compares in time that depends on the length only, so a secret cannot be guessed byte by byte. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export interface ShippingAddress {
  name: string;
  email: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string;
  country: string;
}
