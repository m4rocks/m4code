import { cn } from "@/lib/utils";
import { Separator } from "@/ui/separator";

import type { SessionThread } from "./sessionList.logic";

/** The hairline where the pinned sessions end, only while both groups have a visible row. */
export function PinnedGroupSeparator({ threads, index, className }: {
  threads: readonly SessionThread[];
  index: number;
  className: string;
}) {
  if (threads[index]?.pinnedAt !== null || threads[index - 1]?.pinnedAt == null) return null;
  return (
    <Separator
      decorative={false}
      aria-label="End of pinned sessions"
      className={cn("-my-0.5 data-[orientation=horizontal]:w-auto", className)}
    />
  );
}
