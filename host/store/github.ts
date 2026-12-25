/** The GitHub issues and pull requests attached to sessions. */
import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { GithubState } from "@/protocol/GithubState";

import { type Base, number, type Row, text, textOrNull } from "./connection.ts";
import { attempt } from "./decode.ts";
import { githubState } from "./wire.ts";

/** Most GitHub items one session keeps; the oldest go first when exceeded. */
export const MAX_ATTACHED_GITHUB = 20;

function githubRow(row: Row): AttachedGithub {
  const repo = text(row["repo"]);
  const title = textOrNull(row["title"]);
  const state = attempt(githubState, row["state"]);
  return {
    ...(repo === "" ? {} : { repo }),
    pull: number(row["pull"]) !== 0,
    number: number(row["number"]),
    ...(title === null ? {} : { title }),
    ...(state === null ? {} : { state }),
  };
}

/** Lower case for ASCII letters only, which is how SQLite's `lower` compares them. */
const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (char) => char.toLowerCase());

export const withGithub = <T extends Base>(Parent: T) =>
  class extends Parent {
    attachedGithub(threadId: string): AttachedGithub[] {
      return this.rows(
        "SELECT repo, pull, number, title, state FROM thread_github WHERE thread_id = ?1 ORDER BY position ASC",
        threadId,
      ).map(githubRow);
    }

    /** Attaches an issue or pull request unless already present (repository names ignore case). True if changed. */
    attachGithub(threadId: string, item: AttachedGithub): boolean {
      return this.attemptTransaction(false, () => {
        const existing = this.rows("SELECT repo, pull, number FROM thread_github WHERE thread_id = ?1", threadId);
        const repo = item.repo ?? "";
        const pull = item.pull ? 1 : 0;
        const same = (row: Row) =>
          asciiLower(text(row["repo"])) === asciiLower(repo) && number(row["pull"]) === pull && number(row["number"]) === item.number;
        if (existing.some(same)) return false;
        const next = this.row("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM thread_github WHERE thread_id = ?1", threadId);
        this.prepare(
          "INSERT INTO thread_github (thread_id, repo, pull, number, title, state, seen_open, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        ).run(
          threadId,
          repo,
          pull,
          item.number,
          item.title ?? null,
          item.state ?? null,
          item.state === "open" ? 1 : 0,
          number(next?.["position"] ?? 1),
        );
        const overflow = existing.length + 1 - MAX_ATTACHED_GITHUB;
        if (overflow > 0) {
          this.write(
            "DELETE FROM thread_github WHERE thread_id = ?1 AND position IN (SELECT position FROM thread_github WHERE thread_id = ?1 ORDER BY position ASC LIMIT ?2)",
            threadId,
            overflow,
          );
        }
        return true;
      });
    }

    /** Detaches an issue or pull request (repository names ignore case). True if removed. */
    detachGithub(threadId: string, repo: string | null, pull: boolean, number: number): boolean {
      return (
        this.write(
          "DELETE FROM thread_github WHERE thread_id = ?1 AND lower(repo) = lower(?2) AND pull = ?3 AND number = ?4",
          threadId,
          repo ?? "",
          pull ? 1 : 0,
          number,
        ) > 0
      );
    }

    /** Records what GitHub says about an attached item's title and state. True when either changed. */
    setGithubStatus(threadId: string, repo: string | null, pull: boolean, number: number, title: string, state: GithubState): boolean {
      return (
        this.write(
          `UPDATE thread_github SET title = ?5, state = ?6,
             seen_open = CASE WHEN ?6 = 'open' THEN 1 ELSE seen_open END
           WHERE thread_id = ?1 AND lower(repo) = lower(?2) AND pull = ?3 AND number = ?4
             AND (COALESCE(title, '') != ?5 OR COALESCE(state, '') != ?6 OR (?6 = 'open' AND seen_open = 0))`,
          threadId,
          repo ?? "",
          pull ? 1 : 0,
          number,
          title,
          state,
        ) > 0
      );
    }

    /** Every thread that has attached items, with its folder and items, for background status refreshes. */
    threadsWithAttachedGithub(): [id: string, cwd: string, items: AttachedGithub[]][] {
      const grouped: [string, string, AttachedGithub[]][] = [];
      for (const row of this.rows(
        `SELECT g.repo, g.pull, g.number, g.title, g.state, t.id, t.cwd
         FROM thread_github g
         JOIN threads t ON t.id = g.thread_id
         ORDER BY t.id ASC, g.position ASC`,
      )) {
        const id = text(row["id"]);
        const last = grouped.at(-1);
        if (last?.[0] === id) last[2].push(githubRow(row));
        else grouped.push([id, text(row["cwd"]), [githubRow(row)]]);
      }
      return grouped;
    }
  };
