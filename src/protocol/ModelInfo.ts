// The protocol types: edited by hand, shared by the host and the client.
import type { Effort } from "./Effort";

export type ModelInfo = { efforts?: Array<Effort>, id: string, name: string, };
