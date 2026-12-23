/** Rust's order of strings and paths, which lists sent to clients and names kept on disk were sorted by. */

/** A code unit moved so that units order as the code points they belong to: surrogates sort above U+E000 to U+FFFF. */
const rank = (unit: number) => (unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit);

/** By code point, which is how Rust compares strings; `<` on JavaScript strings differs above the surrogates. */
export function byBytes(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const [left, right] = [a.charCodeAt(i), b.charCodeAt(i)];
    if (left !== right) return rank(left) - rank(right);
  }
  return a.length - b.length;
}

/** Folder by folder, so `a/b` comes before `a-b/c`. */
export function byPath(a: string, b: string): number {
  const split = (path: string) => path.split(process.platform === "win32" ? /[\\/]+/ : /\/+/);
  const [left, right] = [split(a), split(b)];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = byBytes(left[i] as string, right[i] as string);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}
