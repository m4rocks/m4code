/**
 * BLAKE2b-512, fed in pieces (RFC 7693). Minisign hashes a download with it, and Electron's BoringSSL has no
 * BLAKE2b-512. Words are kept as pairs of 32-bit halves, low first.
 */

const IV = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
  0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);

// Which message word each step takes, twice the index since a word is two halves.
const SIGMA = new Uint8Array(
  [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  ]
    .flat()
    .map((index) => index * 2),
);

// Signed, so that every step stays 32-bit integer arithmetic, which V8 keeps unboxed.
const v = new Int32Array(32);
const m = new Int32Array(32);

/**
 * One step of the compression function. The 64-bit additions are written out: a call for each is what took most of the
 * time when hashing a download of a hundred megabytes.
 */
function mix(a: number, b: number, c: number, d: number, x: number, y: number): void {
  let al = v[a]!, ah = v[a + 1]!, bl = v[b]!, bh = v[b + 1]!;
  let cl = v[c]!, ch = v[c + 1]!, dl = v[d]!, dh = v[d + 1]!;
  let sum: number, low: number, high: number, word: number;
  // a += b + x
  sum = (al + bl) | 0;
  ah = (ah + bh + (((al & bl) | ((al | bl) & ~sum)) >>> 31)) | 0;
  al = sum;
  word = m[x]!;
  sum = (al + word) | 0;
  ah = (ah + m[x + 1]! + (((al & word) | ((al | word) & ~sum)) >>> 31)) | 0;
  al = sum;
  // d = (d ^ a) >>> 32
  low = dl ^ al;
  dl = dh ^ ah;
  dh = low;
  sum = (cl + dl) | 0;
  ch = (ch + dh + (((cl & dl) | ((cl | dl) & ~sum)) >>> 31)) | 0;
  cl = sum;
  // b = (b ^ c) >>> 24
  low = bl ^ cl;
  high = bh ^ ch;
  bl = (low >>> 24) | (high << 8);
  bh = (high >>> 24) | (low << 8);
  // a += b + y
  sum = (al + bl) | 0;
  ah = (ah + bh + (((al & bl) | ((al | bl) & ~sum)) >>> 31)) | 0;
  al = sum;
  word = m[y]!;
  sum = (al + word) | 0;
  ah = (ah + m[y + 1]! + (((al & word) | ((al | word) & ~sum)) >>> 31)) | 0;
  al = sum;
  // d = (d ^ a) >>> 16
  low = dl ^ al;
  high = dh ^ ah;
  dl = (low >>> 16) | (high << 16);
  dh = (high >>> 16) | (low << 16);
  sum = (cl + dl) | 0;
  ch = (ch + dh + (((cl & dl) | ((cl | dl) & ~sum)) >>> 31)) | 0;
  cl = sum;
  // b = (b ^ c) >>> 63
  low = bl ^ cl;
  high = bh ^ ch;
  v[a] = al;
  v[a + 1] = ah;
  v[b] = (high >>> 31) | (low << 1);
  v[b + 1] = (low >>> 31) | (high << 1);
  v[c] = cl;
  v[c + 1] = ch;
  v[d] = dl;
  v[d + 1] = dh;
}

export class Blake2b {
  readonly #state = Int32Array.from(IV);
  readonly #block = new Uint8Array(128);
  #filled = 0;
  #bytes = 0;

  constructor() {
    // Digest length 64, no key, one node.
    this.#state[0] = this.#state[0]! ^ 0x01010040;
  }

  update(data: Uint8Array): this {
    let at = 0;
    while (at < data.length) {
      // A full block waits until more comes, since the last one is compressed differently.
      if (this.#filled === 128) {
        this.#compress(false);
        this.#filled = 0;
      }
      const take = Math.min(128 - this.#filled, data.length - at);
      for (let i = 0; i < take; i++) this.#block[this.#filled + i] = data[at + i]!;
      this.#filled += take;
      this.#bytes += take;
      at += take;
    }
    return this;
  }

  digest(): Buffer {
    this.#block.fill(0, this.#filled);
    this.#compress(true);
    const out = Buffer.alloc(64);
    for (let i = 0; i < 16; i++) out.writeInt32LE(this.#state[i]!, i * 4);
    return out;
  }

  #compress(last: boolean): void {
    v.set(this.#state);
    v.set(IV, 16);
    v[24] = v[24]! ^ (this.#bytes % 0x100000000);
    v[25] = v[25]! ^ (this.#bytes / 0x100000000);
    if (last) {
      v[28] = ~v[28]!;
      v[29] = ~v[29]!;
    }
    const block = this.#block;
    for (let i = 0; i < 32; i++) {
      const at = i * 4;
      m[i] = block[at]! | (block[at + 1]! << 8) | (block[at + 2]! << 16) | (block[at + 3]! << 24);
    }
    for (let round = 0; round < 12; round++) {
      const s = round * 16;
      mix(0, 8, 16, 24, SIGMA[s]!, SIGMA[s + 1]!);
      mix(2, 10, 18, 26, SIGMA[s + 2]!, SIGMA[s + 3]!);
      mix(4, 12, 20, 28, SIGMA[s + 4]!, SIGMA[s + 5]!);
      mix(6, 14, 22, 30, SIGMA[s + 6]!, SIGMA[s + 7]!);
      mix(0, 10, 20, 30, SIGMA[s + 8]!, SIGMA[s + 9]!);
      mix(2, 12, 22, 24, SIGMA[s + 10]!, SIGMA[s + 11]!);
      mix(4, 14, 16, 26, SIGMA[s + 12]!, SIGMA[s + 13]!);
      mix(6, 8, 18, 28, SIGMA[s + 14]!, SIGMA[s + 15]!);
    }
    for (let i = 0; i < 16; i++) this.#state[i] = this.#state[i]! ^ v[i]! ^ v[i + 16]!;
  }
}
