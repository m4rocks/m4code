// The protocol types: edited by hand, shared by the host and the client.

/**
 * One row of the models picker (`harness.models`).
 */
export type HarnessModelRow = { id: string, name: string, picked: boolean, 
/**
 * The adapter still lists it. A ticked model it stopped listing stays in the picker, marked, so it can be unticked.
 */
offered: boolean, };
