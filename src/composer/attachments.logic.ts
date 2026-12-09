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

/** What an upload stored, next to the file it came from (for an image's picture in the message box). */
export interface UploadResult {
  uploaded: { attachment: Attachment; file: File }[];
  failed: string[];
}

/**
 * Uploads in order, one at a time: a dozen parallel bodies would saturate a loopback host for no gain, and the files
 * then land in the text in the order they were given. A failure names the file instead of aborting the rest.
 */
export async function uploadFiles(
  files: File[],
  upload: (file: File) => Promise<Attachment>,
): Promise<UploadResult> {
  const uploaded: UploadResult["uploaded"] = [];
  const failed: string[] = [];
  for (const file of files) {
    if (isTooLarge(file)) {
      failed.push(file.name);
      continue;
    }
    try {
      uploaded.push({ attachment: await upload(file), file });
    } catch {
      failed.push(file.name);
    }
  }
  return { uploaded, failed };
}
