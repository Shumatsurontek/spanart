import { assert } from "../../../errors";

/**
 * sfc32, seeded from the signals digest. 32-bit integer arithmetic only, so every
 * JavaScript engine produces the same sequence. Math.random is never used in a renderer.
 */
export class Prng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(digestHex: string) {
    const hex = digestHex.replace(/^0x/, "");
    assert(/^[0-9a-f]{64}$/.test(hex), "seed is a sha256 digest");
    this.a = Number.parseInt(hex.slice(0, 8), 16);
    this.b = Number.parseInt(hex.slice(8, 16), 16);
    this.c = Number.parseInt(hex.slice(16, 24), 16);
    this.d = Number.parseInt(hex.slice(24, 32), 16);
    // Warm-up rounds so digests sharing a prefix still diverge at once.
    for (let i = 0; i < 12; i++) this.next();
  }

  /** Next unsigned 32-bit integer. */
  next(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** Integer in [0, bound). The modulo bias is irrelevant here; determinism is what matters. */
  int(bound: number): number {
    assert(Number.isInteger(bound) && bound > 0, "bound is a positive integer");
    return this.next() % bound;
  }
}
