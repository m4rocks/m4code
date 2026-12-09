/**
 * What to say about a thrown thing. The runtime rejects with an `Error`, a string, or the host's own error shape
 * (`{ message }`), and a toast has to read the same in all three cases.
 */
export function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { message: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(cause);
}
