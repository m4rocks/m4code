/** Rust's idea of whitespace and lines, which differs from JavaScript's: a byte order mark is not a space. */

const EDGES = /^\p{White_Space}+|\p{White_Space}+$/gu;

export function trim(text: string): string {
  return text.replace(EDGES, "");
}

export function words(line: string): string[] {
  return line.split(/\p{White_Space}+/u).filter((word) => word !== "");
}

export function lines(text: string): string[] {
  const found = text.split("\n");
  if (found.at(-1) === "") found.pop();
  return found.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** Gives the event loop a turn when the work before it has held it for a few milliseconds. */
export function pacer(): () => Promise<void> | null {
  let since = performance.now();
  return () => {
    if (performance.now() - since < 5) return null;
    return new Promise((done) =>
      setImmediate(() => {
        since = performance.now();
        done();
      }),
    );
  };
}
