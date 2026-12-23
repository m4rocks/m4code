// The protocol types: edited by hand, shared by the host and the client.

/**
 * Installation and authentication status for one harness, shown in Setup and Settings → Harnesses.
 */
export type HarnessSetup = { 
/**
 * Whether the harness's CLI is installed and discoverable on this machine.
 */
installed: boolean, 
/**
 * Where the CLI was found, when installed.
 */
executable: string | null, 
/**
 * Whether the user is signed in (`Some(true)` / `Some(false)`), or `None` when the CLI does not report it.
 */
authenticated: boolean | null, 
/**
 * Short human-readable account label when signed in (e.g. an email or "ChatGPT").
 */
account: string | null, 
/**
 * The shell command m4code runs to install this CLI globally, shown to the user before or during install.
 */
installCommand: string | null, 
/**
 * Whether this harness supports signing out / switching accounts from m4code.
 */
canSignOut: boolean, };
