import { getPlatform } from "@/platform";
import type { Attachment } from "@/protocol/Attachment";

import { getConnectionEndpoint } from "./api";

/** The host's HTTP origin from its WebSocket URL. */
export function httpBase(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  const scheme = parsed.protocol === "wss:" ? "https:" : "http:";
  return `${scheme}//${parsed.host}`;
}

/**
 * `POST /attachments` (CONTRACT.md, "HTTP besides /ws"). Uploads go to the target host — the owning host of the
 * selected session or the device chosen in the new-session composer — with its bearer token.
 */
export async function uploadAttachment(file: File, hostId?: string | null): Promise<Attachment> {
  const endpoint = getConnectionEndpoint(hostId) ?? (await (await getPlatform()).connection());
  const headers: Record<string, string> = {
    "Content-Type": file.type || "application/octet-stream",
    // The host percent-decodes this header, so the name survives spaces, quotes and non-ASCII.
    "X-File-Name": encodeURIComponent(file.name),
  };
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
  const response = await fetch(`${httpBase(endpoint.url)}/attachments`, {
    method: "POST",
    headers,
    body: file,
  });
  if (!response.ok) throw new Error(`the host refused ${file.name} (${response.status})`);
  return (await response.json()) as Attachment;
}
