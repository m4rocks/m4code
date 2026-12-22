/**
 * Attachments: pulling files off a drop or a paste, checking them against the host's limit, and uploading them
 * one by one so the strip keeps the order the files arrived in.
 */
import type { Attachment } from "@/protocol/Attachment";

/** The host refuses bodies over 50 MB (`POST /attachments`); refuse them before the bytes go over the wire. */
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** Dropped and pasted files, reading the item list first because it also carries non-file items. */
export function filesFromTransfer(transfer: DataTransfer): File[] {
  const items = Array.from(transfer.items ?? []).flatMap((item) => (item.kind === "file" ? (item.getAsFile() ?? []) : []));
  return items.length > 0 ? items : Array.from(transfer.files ?? []);
}

export function isImageFile(file: { type: string }): boolean {
  return file.type.startsWith("image/");
}

/** What an upload stored, next to the file it came from (for an image's picture in the message box). */
interface UploadResult {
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
    try {
      if (file.size > MAX_ATTACHMENT_BYTES) throw new Error("Too large");
      uploaded.push({ attachment: await upload(file), file });
    } catch {
      failed.push(file.name);
    }
  }
  return { uploaded, failed };
}
