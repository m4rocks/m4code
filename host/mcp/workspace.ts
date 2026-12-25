import { realpathSync } from "node:fs";

import { workspaceDetails } from "../git/info.ts";

/** Where a session works, as its agent is told: `workspace_context` answers it, and the instructions start with it. */
export function workspace(cwd: string, project: string | null): Record<string, string | null> {
  let folder = cwd;
  try {
    folder = realpathSync.native(cwd);
  } catch {
    // Gone: say what was asked about.
  }
  const git = workspaceDetails(folder);
  return {
    working_directory: folder,
    project_root: project ?? git?.project ?? null,
    worktree: git?.checkout ?? null,
    branch: git?.branch ?? null,
  };
}
