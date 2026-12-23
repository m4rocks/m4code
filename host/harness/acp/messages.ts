import { at, isObject } from "../../base/json.ts";
import { VERSION } from "../../base/version.ts";

/**
 * What m4code tells every agent about itself. It reads and writes files itself and runs no terminals for the agent, so
 * the agent does those on its own. Advertising `elicitation.form` enables native structured questions. `meta` is merged
 * into `clientCapabilities._meta`: extensions an adapter's agent offers on request.
 */
export function initializeParams(meta?: unknown): object {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
      session: { compaction: {} },
      subagents: {},
      _meta: { terminal_output: true, terminal_output_delta: true, ...(isObject(meta) ? meta : {}) },
    },
    clientInfo: { name: "m4code", title: "m4code", version: VERSION },
  };
}

/**
 * The session-options extension sets the starting mode in the setup request. Older agents still use `session/set_mode`
 * after setup; the caller checks the returned mode before sending a prompt.
 */
export function initialMode(capabilities: unknown, mode: string | null): object {
  if (mode === null || !isObject(at(capabilities, "sessionCapabilities", "options"))) return {};
  return { configOptions: [{ configId: "mode", value: mode }] };
}

/** The answer to a permission request: the option picked, or none when the user declined to choose. */
export function permissionOutcome(option: string | null): object {
  return { outcome: option === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: option } };
}

/** How a saved session is opened again. */
export type Reopen = "load" | "resume";

/** The method this agent can reopen a session with, the preferred one when it offers both, or null when neither. */
export function reopenMethod(capabilities: unknown, preferred: Reopen): Reopen | null {
  const load = at(capabilities, "loadSession") === true;
  const resume = isObject(at(capabilities, "sessionCapabilities", "resume"));
  if (load && (preferred === "load" || !resume)) return "load";
  return resume ? "resume" : null;
}

export const CANNOT_REOPEN = "the adapter advertised neither session/load nor session/resume";
