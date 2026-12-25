// The protocol types: edited by hand, shared by the host and the client.
import type { ErrorCode } from "./ErrorCode";

export type RpcError = { code: ErrorCode, message: string, };
