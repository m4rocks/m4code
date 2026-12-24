import type { Settings } from "../store/settings.ts";
import type { Adapter } from "../harness/adapter.ts";
import { type PaceNudge, PaceTracker } from "../harness/limits/pace.ts";
import { SOURCE_CONTROL_PREFERENCE } from "../harness/thread/prompt.ts";
import { AdvisorMonitor } from "./advisor-monitor.ts";

export interface AdvisorNudge {
  readonly prompt: string;
  /** The line the timeline shows. */
  readonly notice: string;
}

/** A prompt's text blocks, and the warnings that count as given once it is sent. */
export interface PreparedPrompt {
  readonly blocks: readonly object[];
  readonly advisor: AdvisorNudge | null;
  readonly pace: PaceNudge | null;
}

const block = (text: string) => ({ type: "text", text });

/** Whether a slash command starts an empty context in this harness. */
export function resetsContext(adapter: Pick<Adapter, "resetCommands">, text: string): boolean {
  const word = text.trim().split(/\s+/)[0] ?? "";
  return word.startsWith("/") && adapter.resetCommands.includes(word.slice(1));
}

/** What m4code adds to the user's messages for the agent, and what it has already said. */
export class Prompting {
  readonly monitor = new AdvisorMonitor();
  readonly pace = new PaceTracker();
  /** Set while the agent has not read the guidance: at the start, and after its context was emptied. */
  guidancePending = true;
  /** The same for what an agent is told while its work gets a completion review. */
  #reviewRulesPending = true;
  /** An advisor nudge that could not be given mid-turn, for the next prompt. */
  waiting: AdvisorNudge | null = null;

  /** The agent's context was emptied or cut down: it has to hear everything again. */
  forgot(): void {
    this.guidancePending = true;
    this.#reviewRulesPending = true;
  }

  /** `evaluatePace` is asked now, so a changed setting or a window that reset is honored and nothing stale is sent. */
  prepare(text: string, adapter: Adapter, guidance: string | null, settings: Settings, evaluatePace: () => PaceNudge | null, reviewRules: string | null = null): PreparedPrompt {
    if (text.startsWith("/")) {
      if (resetsContext(adapter, text)) {
        this.forgot();
        this.waiting = null;
        this.monitor.resetTurn();
      }
      return { blocks: [block(text)], advisor: null, pace: null };
    }
    const blocks = [block(text)];
    if (this.guidancePending && guidance !== null) {
      this.guidancePending = false;
      blocks.push(block(`\n\nm4code: ${guidance}`));
    }
    if (this.#reviewRulesPending && reviewRules !== null) {
      this.#reviewRulesPending = false;
      blocks.push(block(`\n\nm4code: ${reviewRules}`));
    }
    const advisor = this.waiting;
    this.waiting = null;
    if (advisor !== null) blocks.push(block(`\n\n${advisor.prompt}`));
    const pace = evaluatePace();
    if (pace !== null) blocks.push(block(`\n\n${pace.message}`));
    if (settings.disable_agent_attribution) blocks.push(block(SOURCE_CONTROL_PREFERENCE));
    return { blocks, advisor, pace };
  }
}
