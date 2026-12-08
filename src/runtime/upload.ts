import { getPlatform } from "@/platform";
import type { Attachment } from "@/protocol/Attachment";


/** The host's HTTP origin from its WebSocket URL. */
export function httpBase(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  const scheme = parsed.protocol === "wss:" ? "https:" : "http:";
  return `${scheme}//${parsed.host}`;
}

/**
 * `POST /attachments` (CONTRACT.md, "HTTP besides /ws"). The socket's own URL gives the host's origin, so a
 * desktop window uploads to the port the host listens on instead of the webview's own origin, and the device
 * token rides as a bearer header because only browsers carry the `m4code_token` cookie. The cookie still arrives
 * in a browser tab without asking for it: the request is same-origin, which is its own credential.
 */
export async function uploadAttachment(file: File): Promise<Attachment> {
  const platform = await getPlatform();
  const { url, token } = await platform.connection();
  const headers: Record<string, string> = {
    "Content-Type": file.type || "application/octet-stream",
    // The host percent-decodes this header, so the name survives spaces, quotes and non-ASCII.
    "X-File-Name": encodeURIComponent(file.name),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${httpBase(url)}/attachments`, {
    method: "POST",
    headers,
    body: file,
  });
  if (!response.ok) throw new Error(`the host refused ${file.name} (${response.status})`);
  return (await response.json()) as Attachment;
}
