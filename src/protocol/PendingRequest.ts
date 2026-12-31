// The protocol types: edited by hand, shared by the host and the client.
import type { ElicitationField } from "./ElicitationField";
import type { PermissionOption } from "./PermissionOption";
import type { ToolCall } from "./ToolCall";

export type PendingRequest = { "kind": "permission", id: string, title: string, tool: ToolCall | null, options: Array<PermissionOption>, } | { "kind": "question", id: string, title: string, fields: Array<ElicitationField>, lasting?: boolean, };
