import { describe, expect, it } from "vite-plus/test";

import { DETAIL_QUERY, LIST_QUERY } from "./queries.ts";

describe("queries", () => {
  it("have their parts filled in and their braces closed", () => {
    for (const query of [DETAIL_QUERY, LIST_QUERY]) {
      expect(query).not.toContain("${");
      expect(query.split("{").length).toBe(query.split("}").length);
    }
    expect(DETAIL_QUERY).toContain("reactionGroups{content viewerHasReacted reactors{totalCount}}");
    expect(DETAIL_QUERY).toContain("timelineItems(first:100,after:$after){ totalCount pageInfo{hasNextPage endCursor} nodes{ ...T } }");
  });
});
