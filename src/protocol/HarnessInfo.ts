// The protocol types: edited by hand, shared by the host and the client.
import type { Command } from "./Command";
import type { Effort } from "./Effort";
import type { Harness } from "./Harness";
import type { ModelInfo } from "./ModelInfo";
import type { Permission } from "./Permission";
import type { SteeringMode } from "./SteeringMode";

export type HarnessInfo = { harness: Harness, name: string, enabled: boolean, 
/**
 * Why it cannot run, in words: a missing CLI, no sign-in, an old Node.
 */
problem: string | null,
/**
 * Its CLI says it is signed out and it cannot run without a sign-in. No new message can be sent to it until it is signed
 * in again. Absent when it is signed in or its CLI cannot say.
 */
signedOut?: boolean,
/**
 * Whether a background lookup of its models and modes is running now.
 */
checking?: boolean,
/**
 * Why the last model lookup failed, in words. The last known models stay listed and usable.
 */
modelsError?: string | null,
models: Array<ModelInfo>, efforts: Array<Effort>, permissions: Array<Permission>, capabilities: Array<string>,
/**
 * Whether this host can hold its sessions to their project (`ThreadSummary.projectOnly`). Absent when it can't.
 */
projectOnly?: boolean,
/**
 * How this harness handles a message steered into a running turn.
 */
steering: SteeringMode, 
/**
 * Whether active steering interrupts in-flight tool calls.
 */
steeringInterruptsTools: boolean, 
/**
 * Whether active steering accepts attachments; when false, attachments wait for the next prompt.
 */
steeringAcceptsAttachments: boolean, 
/**
 * Shown in the composer when `steering` is `queueOnly`.
 */
steeringReason?: string, 
/**
 * The slash commands this harness's last session advertised; empty until one has run.
 */
commands: Array<Command>, };
