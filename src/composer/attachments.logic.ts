/**
 * Attachments: pulling files off a drop or a paste, checking them against the host's limit, and uploading them
 * one by one so the strip keeps the order the files arrived in.
 */
import type { Attachment } from "@/protocol/Attachment";

/** The host refuses bodies over 50 MB (`POST /attachments`); refuse them before the bytes go over the wire. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** The parts of a `DataTransfer` a drop or a paste uses; tests hand in the same shape. */
export interface TransferLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind: string; getAsFile(): File | null }> | null;
}

/** Dropped and pasted files, reading the item list first because it also carries non-file items. */
export function filesFromTransfer(transfer: TransferLike | null): File[] {
  if (!transfer) return [];
  const items = transfer.items;
  const fromItems: File[] = [];
  if (items) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) fromItems.push(file);
    }
  }
  if (fromItems.length > 0) return fromItems;
  const files = transfer.files;
  const out: File[] = [];
  if (files) {
    for (let index = 0; index < files.length; index += 1) out.push(files[index]);
  }
  return out;
}

export function isImageFile(file: { type: string }): boolean {
  return file.type.startsWith("image/");
}

export function isTooLarge(file: { size: number }): boolean {
  return file.size > MAX_ATTACHMENT_BYTES;
}

/** "820 B", "12 KB", "3.4 MB"; the strip is dense, so one decimal at most. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

export function appendAttachments(current: Attachment[], added: Attachment[]): Attachment[] {
  const seen = new Set(current.map((attachment) => attachment.id));
  return [...current, ...added.filter((attachment) => !seen.has(attachment.id))];
}

export function removeAttachment(current: Attachment[], id: string): Attachment[] {
  return current.filter((attachment) => attachment.id !== id);
}

/** `ws://127.0.0.1:8734/ws` → `http://127.0.0.1:8734`: the attachment endpoint shares the socket's host. */
export interface UploadResult {
  uploaded: Attachment[];
  failed: string[];
}

/**
 * Uploads in order, one at a time: a dozen parallel bodies would saturate a loopback host for no gain, and the
 * strip then fills left to right. A failure names the file instead of aborting the rest.
 */
export async function uploadFiles(
  files: File[],
  upload: (file: File) => Promise<Attachment>,
): Promise<UploadResult> {
  const uploaded: Attachment[] = [];
  const failed: string[] = [];
  for (const file of files) {
    if (isTooLarge(file)) {
      failed.push(file.name);
      continue;
    }
    try {
      uploaded.push(await upload(file));
    } catch {
      failed.push(file.name);
    }
  }
  return { uploaded, failed };
}
