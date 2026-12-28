import { FoldRow } from "./FoldRow";
import type { SessionShelf } from "./sessionList.logic";

const SHELF_LABEL: Record<SessionShelf, string> = {
  snoozed: "Snoozed",
  closed: "Closed",
};

/** A shelf header for the sessions tucked away at the foot of the list, folded until asked for. */
export function SessionShelfRow({ shelf, ...props }: {
  shelf: SessionShelf;
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  return <FoldRow label={SHELF_LABEL[shelf]} data-shelf={shelf} {...props} />;
}
