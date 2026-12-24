// The protocol types: edited by hand, shared by the host and the client.
import type { AdapterFeature } from "./AdapterFeature";
import type { ClaudeHarnessConfig } from "./ClaudeHarnessConfig";
import type { Harness } from "./Harness";
import type { HarnessDelegation } from "./HarnessDelegation";
import type { HarnessSetup } from "./HarnessSetup";
import type { ModelInfo } from "./ModelInfo";

/**
 * Everything Settings → Harnesses shows for one harness, in one answer (`harness.config`).
 */
export type HarnessConfig = { harness: Harness, 
/**
 * On for new sessions (`enabled_harnesses`).
 */
enabled: boolean, 
/**
 * Why it cannot run here, in words: a missing CLI, no sign-in, an old Node.
 */
problem: string | null, 
/**
 * Whether a background lookup of its models and modes is running now.
 */
checking?: boolean,
/**
 * Why the last model lookup failed, in words. The last known models stay listed and usable.
 */
modelsError?: string | null,
/**
 * What the adapter offers, whether or not each one is ticked.
 */
models: Array<ModelInfo>, 
/**
 * The ticked model ids, or `null` when every model is on (which is how a harness nobody configured is stored).
 */
picked: Array<string> | null, delegation: HarnessDelegation, 
/**
 * Claude Code's own settings; every other adapter is configured only by models and delegation.
 */
claude: ClaudeHarnessConfig | null, 
/**
 * Every action the adapter declares, available or not (`capabilities.rs`).
 */
features: Array<AdapterFeature>, 
/**
 * Installation and authentication status for this harness on the host.
 */
setup: HarnessSetup, };
