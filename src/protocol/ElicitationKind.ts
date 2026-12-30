// The protocol types: edited by hand, shared by the host and the client.

/**
 * How an elicitation field's selected option value is serialized into `content`. `Secret` is m4code's own: the
 * password or key for `command`, run in `folder`; with `admin` only sudo gets it, not the command. What the user types is hidden and never kept, shown or sent on by a client.
 */
export type ElicitationKind = "Choice" | "MultiChoice" | "Boolean" | "Text" | { "Secret": { command: string, folder: string, admin: boolean, } } | { "Number": { whole: boolean, } };
