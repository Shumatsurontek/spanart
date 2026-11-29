// A delivery address is the only personal data this service holds, and only while its
// order is open. It is stored encrypted (AES-256-GCM, key in a Worker secret) so that the
// order store alone does not reveal it, and removed once the printer has it.

import type { ShippingAddress } from "./shared";

export interface Sealed {
  iv: string;
  data: string;
}

const IV_BYTES = 12;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function key(secret: string): Promise<CryptoKey> {
  const raw = fromBase64(secret);
  if (raw.length !== 32) throw new Error("assertion failed: ADDRESS_KEY is 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(address: ShippingAddress, secret: string): Promise<Sealed> {
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  crypto.getRandomValues(iv);
  const plain = new TextEncoder().encode(JSON.stringify(address));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret), plain);
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
}

export async function unseal(sealed: Sealed, secret: string): Promise<ShippingAddress> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(sealed.iv) }, await key(secret), fromBase64(sealed.data));
  return JSON.parse(new TextDecoder().decode(plain)) as ShippingAddress;
}
