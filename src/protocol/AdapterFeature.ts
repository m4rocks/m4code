// The protocol types: edited by hand, shared by the host and the client.

/**
 * One row of the adapter checklist: what the adapter declares and, when it refuses, why.
 */
export type AdapterFeature = { label: string, available: boolean, 
/**
 * The trailing word the page prints: `Supported`, `Restricted by terms`, `Unverified terms`, or `Unavailable`.
 */
status: string, 
/**
 * The adapter's refusal, in a whole sentence.
 */
reason: string | null, 
/**
 * Link to the vendor terms page when the capability is refused or unverified on terms grounds.
 */
termsUrl: string | null, };
