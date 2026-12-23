// The protocol types: edited by hand, shared by the host and the client.

/**
 * One editor "Open in …" can launch, and whether it is on this machine.
 */
export type EditorChoice = { 
/**
 * `vscode` or `zed`.
 */
id: string, label: string, available: boolean, 
/**
 * The one a plain click uses: the remembered pick, else the first installed.
 */
preferred: boolean, };
