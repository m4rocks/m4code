import { createContext, useContext } from "react";

import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubChoices } from "@/protocol/GithubChoices";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubRepo } from "@/protocol/GithubRepo";

import type { AgentAction } from "../pane.logic";

/** The open item and everything its parts can do to it. */
export interface OpenItem {
  detail: GithubDetail;
  repo: GithubRepo;
  choices: GithubChoices | undefined;
  now: number;
  /** Something is being changed; nothing else starts until it is done. */
  busy: boolean;
  /** Answers whether it worked. A failure has already been said. */
  change: (change: GithubChange) => Promise<boolean>;
  /** Starts a session on it; missing for another repository than the folder's. */
  ask?: (action: AgentAction) => void;
  openUrl: (url: string) => void;
}

const Context = createContext<OpenItem | null>(null);

export const OpenItemProvider = Context.Provider;

export function useOpenItem(): OpenItem {
  const item = useContext(Context);
  if (item === null) throw new Error("useOpenItem needs an open item around it.");
  return item;
}
