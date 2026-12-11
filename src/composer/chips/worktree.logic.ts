/**
 * What the branch & worktree chip says, kept out of the component: the removal question (ported from the GPUI app's
 * `removal_question`), the switch confirmation, and how a new session's chosen worktree reads.
 */
import type { WorktreeLeftovers } from "@/protocol/WorktreeLeftovers";

import { lastPathSegment } from "@/lib/path";

export interface Question {
  title: string;
  body: string;
  confirm: string;
  /** The button is red: confirming throws files away. */
  danger: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The removal dialog's words. Only changed and new files are thrown away: commits no remote has stay on the branch,
 * which is kept when it is not merged or when m4code did not make the worktree.
 */
export function removalQuestion(left: WorktreeLeftovers): Question {
  const name = lastPathSegment(left.folder);
  const lines: string[] = [];
  if (!left.createdByM4code) lines.push(`Folder: ${left.folder}. Its branch will be kept.`);
  if (left.files > 0) lines.push(`${plural(left.files, "uncommitted file", "uncommitted files")} will be deleted.`);
  if (left.unpushed > 0) {
    const verb = left.unpushed === 1 ? "stays" : "stay";
    lines.push(
      `${plural(left.unpushed, "commit", "commits")} that no remote branch has ${verb} on the worktree's branch, which is kept.`,
    );
  }
  if (left.files === 0 && left.unpushed === 0) {
    lines.push("It has no uncommitted files, and every commit is on a remote branch.");
  }
  const discard = left.files > 0;
  return { title: `Remove worktree ${name}?`, body: lines.join(" "), confirm: discard ? "Remove and discard" : "Remove", danger: discard };
}

/** Asked before a session moves and leaves uncommitted files where it was. */
export function switchQuestion(files: number, from: string, to: string): Question {
  const stay = files === 1 ? "1 uncommitted file stays" : `${files} uncommitted files stay`;
  return {
    title: "Switch worktree?",
    body: `${stay} in ${from}. The agent restarts in ${to} and the conversation carries on there.`,
    confirm: "Switch",
    danger: false,
  };
}

/** A worktree name the host takes: letters, digits, - and _, not starting with -, and not "main". Null when it is fine. */
export function nameProblem(name: string): string | null {
  if (name === "") return null;
  if (name.toLowerCase() === "main") return "Main is the main checkout — pick another name.";
  if (!/^[A-Za-z0-9_-]+$/.test(name) || name.startsWith("-")) {
    return "Use letters, digits, - and _, and don't start with -.";
  }
  return null;
}
