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
 * `GET /attachments/<id>`: an attachment already on the host, with its name, type and bytes, to put it back in a
 * composer.
 */
export async function downloadAttachment(id: string, hostId?: string | null): Promise<{ attachment: Attachment; blob: Blob }> {
  const endpoint = getConnectionEndpoint(hostId) ?? (await (await getPlatform()).connection());
  const headers: Record<string, string> = {};
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
  const response = await fetch(`${httpBase(endpoint.url)}/attachments/${encodeURIComponent(id)}`, { headers });
  if (!response.ok) throw new Error(`the host could not send attachment ${id} (${response.status})`);
  const blob = await response.blob();
  // Form-encoded by the host, where a space is a `+`.
  const name = new URLSearchParams(`n=${response.headers.get("X-File-Name") ?? ""}`).get("n") || "file";
  return { attachment: { id, name, mime: blob.type || "application/octet-stream", bytes: blob.size }, blob };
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

/** `GET /files/image?path=<path>`: a workspace or local image referenced in Markdown. */
export async function downloadImageFile(path: string, hostId?: string | null): Promise<Blob> {
  const endpoint = getConnectionEndpoint(hostId) ?? (await (await getPlatform()).connection());
  const headers: Record<string, string> = {};
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
  const response = await fetch(`${httpBase(endpoint.url)}/files/image?path=${encodeURIComponent(path)}`, { headers });
  if (!response.ok) throw new Error(`the host could not send image ${path} (${response.status})`);
  return response.blob();
}
