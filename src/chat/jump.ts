import { create } from "zustand";

/**
 * Where the chat should scroll to, asked for from outside it. The inspector's outline wants the chat to land on the
 * prompt a row names; the timeline owns the scroll position, so it takes the request and clears it.
 */
interface ChatJumpState {
  /** The entry to bring into view, until the timeline takes it. */
  entry: number | null;
  jumpTo: (entry: number) => void;
  take: () => number | null;
}

export const useChatJump = create<ChatJumpState>()((set, get) => ({
  entry: null,
  jumpTo: (entry) => set({ entry }),
  take: () => {
    const { entry } = get();
    if (entry !== null) set({ entry: null });
    return entry;
  },
}));
