import { describe, expect, it } from "vitest";

import type { Attachment } from "@/protocol/Attachment";

import {
  MAX_ATTACHMENT_BYTES,
  appendAttachments,
  filesFromTransfer,
  formatBytes,
  isImageFile,
  isTooLarge,
  removeAttachment,
  uploadFiles,
} from "./attachments.logic";

function fakeFile(name: string, size = 10, type = ""): File {
  return { name, size, type } as File;
}

function attachment(id: string): Attachment {
  return { id, name: `${id}.png`, mime: "image/png", bytes: 12 };
}

describe("filesFromTransfer", () => {
  it("reads the file items of a drop", () => {
    const png = fakeFile("shot.png", 20, "image/png");
    const transfer = {
      items: [
        { kind: "string", getAsFile: () => null },
        { kind: "file", getAsFile: () => png },
      ],
      files: [fakeFile("ignored.bin")],
    };
    expect(filesFromTransfer(transfer)).toEqual([png]);
  });

  it("falls back to the file list when the items hold no files", () => {
    const file = fakeFile("notes.txt");
    expect(filesFromTransfer({ items: [], files: [file] })).toEqual([file]);
    expect(filesFromTransfer({ files: [file] })).toEqual([file]);
  });

  it("is empty for a missing transfer", () => {
    expect(filesFromTransfer(null)).toEqual([]);
  });
});

describe("image and size checks", () => {
  it("calls image mime types images", () => {
    expect(isImageFile({ type: "image/png" })).toBe(true);
    expect(isImageFile({ type: "application/pdf" })).toBe(false);
  });

  it("refuses bodies over the host's limit", () => {
    expect(isTooLarge({ size: MAX_ATTACHMENT_BYTES })).toBe(false);
    expect(isTooLarge({ size: MAX_ATTACHMENT_BYTES + 1 })).toBe(true);
  });
});

describe("formatBytes", () => {
  it("scales to the unit that reads best", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(820)).toBe("820 B");
    expect(formatBytes(12 * 1024)).toBe("12 KB");
    expect(formatBytes(3.4 * 1024 * 1024)).toBe("3.4 MB");
  });
});

describe("appendAttachments and removeAttachment", () => {
  it("keeps the order and drops duplicates", () => {
    expect(appendAttachments([attachment("a")], [attachment("a"), attachment("b")])).toEqual([
      attachment("a"),
      attachment("b"),
    ]);
  });

  it("removes by id", () => {
    expect(removeAttachment([attachment("a"), attachment("b")], "a")).toEqual([attachment("b")]);
  });
});

describe("uploadFiles", () => {
  it("uploads in order and reports the failures by name", async () => {
    const seen: string[] = [];
    const result = await uploadFiles(
      [fakeFile("one.png"), fakeFile("two.png"), fakeFile("three.png")],
      async (file) => {
        seen.push(file.name);
        if (file.name === "two.png") throw new Error("refused");
        return attachment(file.name);
      },
    );
    expect(seen).toEqual(["one.png", "two.png", "three.png"]);
    expect(result.uploaded.map((item) => item.id)).toEqual(["one.png", "three.png"]);
    expect(result.failed).toEqual(["two.png"]);
  });

  it("never sends a file the host would refuse", async () => {
    const seen: string[] = [];
    const result = await uploadFiles(
      [fakeFile("huge.bin", MAX_ATTACHMENT_BYTES + 5), fakeFile("small.txt", 5)],
      async (file) => {
        seen.push(file.name);
        return attachment(file.name);
      },
    );
    expect(seen).toEqual(["small.txt"]);
    expect(result.failed).toEqual(["huge.bin"]);
  });
});
