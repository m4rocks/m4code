import { create } from "zustand";

import { citationBlock } from "@/composer/editor/references.logic";


export type Side = "additions" | "deletions";

/** One comment on the lines of a diff, waiting to be sent with the others. */
export interface ReviewComment {
  id: string;
  path: string;
  side: Side;
  /** The last line it is about, which it is drawn under. */
  line: number;
  /** Where it is and what those lines say (`diffCitation`). */
  quote: string;
  text: string;
}

interface CommentState {
  /** By session, so leaving a review and coming back keeps what was written. */
  byThread: Record<string, ReviewComment[]>;
  add: (threadId: string, comment: Omit<ReviewComment, "id">) => ReviewComment;
  remove: (threadId: string, id: string) => void;
  clear: (threadId: string) => void;
}

let next = 0;

export const useReviewComments = create<CommentState>()((set) => {
  const edit = (threadId: string, change: (list: ReviewComment[]) => ReviewComment[]) =>
    set((state) => ({ byThread: { ...state.byThread, [threadId]: change(state.byThread[threadId] ?? []) } }));
  return {
    byThread: {},
    add: (threadId, comment) => {
      const queued = { ...comment, id: `c${(next += 1)}` };
      edit(threadId, (list) => [...list, queued]);
      return queued;
    },
    remove: (threadId, id) => edit(threadId, (list) => list.filter((comment) => comment.id !== id)),
    clear: (threadId) => edit(threadId, () => []),
  };
});

/** The comments as one message: each under the lines it is about, in the order the files are read. */
export function reviewMessage(comments: readonly ReviewComment[], order: readonly string[]): string {
  const rank = (path: string) => (order.includes(path) ? order.indexOf(path) : order.length);
  return [...comments]
    .sort((a, b) => rank(a.path) - rank(b.path) || a.line - b.line)
    .map((comment) => `${citationBlock(comment.quote)}\n\n${comment.text.trim()}`)
    .join("\n\n");
}

