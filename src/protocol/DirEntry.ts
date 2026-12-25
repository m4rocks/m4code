// The protocol types: edited by hand, shared by the host and the client.

export type DirEntry = { name: string, path: string, dir: boolean, 
/**
 * Git ignores it. The editor's tree still lists it, greyed out; a host from before this field sends none.
 */
ignored: boolean, };
