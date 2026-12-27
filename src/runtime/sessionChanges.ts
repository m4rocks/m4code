import { create } from "zustand";

/**
 * What is being changed about a session right now, by this client. The list draws the line that a "title", "project" or
 * "device" change will replace as a skeleton. "moved" is a session that already goes on elsewhere while its old copy is
 * put away: the list leaves it out, so it neither shows twice nor plays the send-off of a close.
 */
export type SessionChange = "title" | "project" | "device" | "moved";

export const useSessionChanges = create<{ changing: Readonly<Record<string, readonly SessionChange[]>> }>(() => ({ changing: {} }));

/** Marks session `id` as having `change` made to it until `work` settles. */
export async function whileChanging<T>(id: string, change: SessionChange, work: () => Promise<T>): Promise<T> {
  useSessionChanges.setState(({ changing }) => ({ changing: { ...changing, [id]: [...(changing[id] ?? []), change] } }));
  try {
    return await work();
  } finally {
    useSessionChanges.setState(({ changing }) => {
      // One of them only: the same change can be asked for twice.
      const left = [...(changing[id] ?? [])];
      left.splice(left.indexOf(change), 1);
      const { [id]: _, ...others } = changing;
      return { changing: left.length === 0 ? others : { ...others, [id]: left } };
    });
  }
}
