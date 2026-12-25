// The protocol types: edited by hand, shared by the host and the client.
import type { ElicitationKind } from "./ElicitationKind";
import type { ElicitationNote } from "./ElicitationNote";
import type { ElicitationOption } from "./ElicitationOption";

/**
 * One parsed question field from an ACP form elicitation request.
 */
export type ElicitationField = { title: string, field: string, kind: ElicitationKind, options: Array<ElicitationOption>, 
/**
 * Where a typed answer to this field goes, when the form has a field for it.
 */
note: ElicitationNote | null, };
