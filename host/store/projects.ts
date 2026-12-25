import type { Project } from "@/protocol/Project";

import { failure, messageOf } from "../base/errors.ts";
import { type Base, number, numberOrNull, text, textOrNull } from "./connection.ts";
import { nowMs, uuidV7 } from "./store.ts";

export const withProjects = <T extends Base>(Parent: T) =>
  class extends Parent {
    projects(): Project[] {
      return this.rows("SELECT id, name, path, remote, trusted_at, added_at FROM projects ORDER BY position, added_at").map(
        (row) => ({
          id: text(row["id"]),
          name: text(row["name"]),
          path: text(row["path"]),
          branch: null,
          remote: textOrNull(row["remote"]),
          trusted: numberOrNull(row["trusted_at"]) !== null,
          addedAt: number(row["added_at"]),
        }),
      );
    }

    /** The id of the project at `path`, which is added when there is none. Throws a `Failure`. */
    addProject(path: string, name: string, trusted: boolean): string {
      try {
        const existing = this.prepare("SELECT id FROM projects WHERE path = ?1").get(path);
        if (existing !== undefined) return text(existing["id"]);
        const id = uuidV7();
        const last = this.row("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM projects");
        this.prepare("INSERT INTO projects (id, name, path, trusted_at, added_at, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").run(
          id,
          name,
          path,
          trusted ? nowMs() : null,
          nowMs(),
          numberOrNull(last?.["position"]) ?? 0,
        );
        return id;
      } catch (error) {
        throw failure(messageOf(error), error);
      }
    }

    removeProject(id: string): void {
      this.write("DELETE FROM projects WHERE id = ?1", id);
    }

    setProject(id: string, name: string | null, trusted: boolean | null): void {
      // One statement, so two devices changing a project at once never leave the name of one with the trust of the other.
      this.write(
        "UPDATE projects SET name = COALESCE(?2, name), trusted_at = CASE WHEN ?3 THEN ?4 ELSE trusted_at END WHERE id = ?1",
        id,
        name,
        trusted === null ? 0 : 1,
        trusted === true ? nowMs() : null,
      );
    }
  };
