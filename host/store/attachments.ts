/** Uploaded files, and which message each went out with. */
import { type Base, number, text, textOrNull } from "./connection.ts";
import { nowMs, uuidV7 } from "./store.ts";

export const withAttachments = <T extends Base>(Parent: T) =>
  class extends Parent {
    addAttachment(id: string, sha: string, name: string, mime: string, bytes: number): void {
      const expires = nowMs() + 24 * 3600 * 1000;
      this.write(
        "INSERT INTO attachments (id, sha256, name, mime, bytes, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        id,
        sha,
        name,
        mime,
        bytes,
        expires,
      );
    }

    /** The files the user message at `position` went out with, so a retry or a rewind can bring them back. */
    setEntryAttachments(threadId: string, position: number, ids: readonly string[]): void {
      this.attemptTransaction(undefined, () => {
        this.write("DELETE FROM entry_attachments WHERE thread_id = ?1 AND position = ?2", threadId, position);
        for (const [ordinal, id] of ids.entries()) {
          this.write(
            "INSERT INTO entry_attachments (thread_id, position, ordinal, attachment_id) VALUES (?1, ?2, ?3, ?4)",
            threadId,
            position,
            ordinal,
            id,
          );
        }
      });
    }

    entryAttachments(threadId: string, position: number): string[] {
      return this.rows(
        "SELECT attachment_id FROM entry_attachments WHERE thread_id = ?1 AND position = ?2 ORDER BY ordinal",
        threadId,
        position,
      ).map((row) => text(row["attachment_id"]));
    }

    /**
     * Gives a fork its own record of the files the first `length` entries went out with. The rows are copies, since a
     * file belongs to one session and goes when that session is deleted.
     */
    copyEntryAttachments(from: string, to: string, length: number): void {
      this.attemptTransaction(undefined, () => {
        const rows = this.rows(
          "SELECT position, ordinal, attachment_id FROM entry_attachments WHERE thread_id = ?1 AND position < ?2",
          from,
          length,
        );
        for (const row of rows) {
          const copy = uuidV7();
          this.write(
            `INSERT INTO attachments (id, sha256, name, mime, bytes, state, thread_id)
             SELECT ?2, sha256, name, mime, bytes, 'claimed', ?3 FROM attachments WHERE id = ?1`,
            text(row["attachment_id"]),
            copy,
            to,
          );
          this.write(
            "INSERT INTO entry_attachments (thread_id, position, ordinal, attachment_id) VALUES (?1, ?2, ?3, ?4)",
            to,
            number(row["position"]),
            number(row["ordinal"]),
            copy,
          );
        }
      });
    }

    attachmentSha(id: string): string | null {
      return textOrNull(this.row("SELECT sha256 FROM attachments WHERE id = ?1", id)?.["sha256"]) ?? null;
    }

    /** An attachment as it was uploaded, for whoever downloads it. */
    attachment(id: string): { readonly sha: string; readonly name: string; readonly mime: string } | null {
      const found = this.row("SELECT sha256, name, mime FROM attachments WHERE id = ?1", id);
      return found === null ? null : { sha: text(found["sha256"]), name: text(found["name"]), mime: text(found["mime"]) };
    }

    /** An attachment's hash, name and type, claiming it for the thread so the sweep keeps it. */
    claimAttachment(id: string, threadId: string): [sha: string, name: string, mime: string] | null {
      const found = this.row("SELECT sha256, name, mime FROM attachments WHERE id = ?1", id);
      if (found === null) return null;
      this.write("UPDATE attachments SET state = 'claimed', thread_id = ?2, expires_at = NULL WHERE id = ?1", id, threadId);
      return [text(found["sha256"]), text(found["name"]), text(found["mime"])];
    }

    /**
     * Drops pending attachments past their expiry and returns the hashes still named: a blob goes when no row names it.
     * One that a message still waiting in a queue, or in a queued handoff, names stays until that message is sent.
     */
    sweepAttachments(): string[] {
      this.write(
        `DELETE FROM attachments WHERE state = 'pending' AND expires_at < ?1
         AND id NOT IN (SELECT value FROM queued_messages, json_each(queued_messages.attachments) WHERE queued_messages.state = 'queued')`,
        nowMs(),
      );
      return this.rows("SELECT DISTINCT sha256 FROM attachments").map((row) => text(row["sha256"]));
    }
  };
