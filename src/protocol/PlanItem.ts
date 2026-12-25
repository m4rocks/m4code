// The protocol types: edited by hand, shared by the host and the client.

export type PlanItem = { text: string, 
/**
 * pending, in_progress or completed.
 */
status: string, };
