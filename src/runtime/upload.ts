import { getPlatform } from "@/platform";
import type { Attachment } from "@/protocol/Attachment";

import { resolveConnectionEndpoint } from "./endpoint";

/** The host's HTTP origin from its WebSocket URL. */
export function httpBase(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  const scheme = parsed.protocol === "wss:" ? "https:" : "http:";
  return `${scheme}//${parsed.host}`;
}

/** One request to a host over HTTP, with its bearer token, or the page's own cookie where there is none. */
async function hostFetch(path: string, refusal: string, hostId: string | null | undefined, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
  const known = resolveConnectionEndpoint(hostId);
  // Only a request that names no host may fall back to this machine's own.
  if (known === null && hostId != null) throw new Error(`the host ${refusal}: it is not connected`);
  const endpoint = known ?? (await (await getPlatform()).connection());
  const headers: Record<string, string> = { ...init.headers };
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
  const response = await fetch(`${httpBase(endpoint.url)}${path}`, { ...init, headers });
  if (!response.ok) throw new Error(`the host ${refusal} (${response.status})`);
  return response;
}

/**
 * `GET /attachments/<id>`: an attachment already on the host, with its name, type and bytes, to put it back in a
 * composer.
 */
export async function downloadAttachment(id: string, hostId?: string | null): Promise<{ attachment: Attachment; blob: Blob }> {
  const response = await hostFetch(`/attachments/${encodeURIComponent(id)}`, `could not send attachment ${id}`, hostId);
  const blob = await response.blob();
  // Form-encoded by the host, where a space is a `+`.
  const name = new URLSearchParams(`n=${response.headers.get("X-File-Name") ?? ""}`).get("n") || "file";
  return { attachment: { id, name, mime: blob.type || "application/octet-stream", bytes: blob.size }, blob };
}

/**
 * `POST /attachments` (`host/CONTRACT.md`, "HTTP besides /ws"). Uploads go to the target host — the owning host of the
 * selected session or the device chosen in the new-session composer.
 */
export async function uploadAttachment(file: File, hostId?: string | null): Promise<Attachment> {
  const response = await hostFetch("/attachments", `refused ${file.name}`, hostId, {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      // The host percent-decodes this header, so the name survives spaces, quotes and non-ASCII.
      "X-File-Name": encodeURIComponent(file.name),
    },
    body: file,
  });
  return (await response.json()) as Attachment;
}

/** `GET /files/image?path=<path>`: a workspace or local image referenced in Markdown. */
export async function downloadImageFile(path: string, hostId?: string | null): Promise<Blob> {
  return (await hostFetch(`/files/image?path=${encodeURIComponent(path)}`, `could not send image ${path}`, hostId)).blob();
}
