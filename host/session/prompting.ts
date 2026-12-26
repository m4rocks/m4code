import type { Settings } from "../store/settings.ts";
import type { Adapter } from "../harness/adapter.ts";
import { type PaceNudge, PaceTracker } from "../harness/limits/pace.ts";
import { SOURCE_CONTROL_PREFERENCE } from "../harness/thread/prompt.ts";
import { LoopMonitor } from "./loop-monitor.ts";

export interface LoopNudge {
  readonly prompt: string;
  /** The line the timeline shows. */
  readonly notice: string;
}

/** A prompt's text blocks, and the warnings that count as given once it is sent. */
export interface PreparedPrompt {
  readonly blocks: readonly object[];
  readonly loop: LoopNudge | null;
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
  readonly monitor = new LoopMonitor();
  readonly pace = new PaceTracker();
  /** Set while the agent has not read the guidance: at the start, and after its context was emptied. */
  guidancePending = true;
  /** A loop nudge that could not be given mid-turn, for the next prompt. */
  waiting: LoopNudge | null = null;

  /** The agent's context was emptied or cut down: it has to hear everything again. */
  forgot(): void {
    this.guidancePending = true;
  }

  /** `evaluatePace` is asked now, so a changed setting or a window that reset is honored and nothing stale is sent. */
  prepare(text: string, adapter: Adapter, guidance: string | null, settings: Settings, evaluatePace: () => PaceNudge | null): PreparedPrompt {
    if (text.startsWith("/")) {
      if (resetsContext(adapter, text)) {
        this.forgot();
        this.waiting = null;
        this.monitor.resetTurn();
      }
      return { blocks: [block(text)], loop: null, pace: null };
    }
    const blocks = [block(text)];
    if (this.guidancePending && guidance !== null) {
      this.guidancePending = false;
      blocks.push(block(`\n\nm4code: ${guidance}`));
    }
    const loop = this.waiting;
    this.waiting = null;
    if (loop !== null) blocks.push(block(`\n\n${loop.prompt}`));
    const pace = evaluatePace();
    if (pace !== null) blocks.push(block(`\n\n${pace.message}`));
    if (settings.disable_agent_attribution) blocks.push(block(SOURCE_CONTROL_PREFERENCE));
    return { blocks, loop, pace };
  }
}
