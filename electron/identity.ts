/**
 * Which app this build is. A dev build is its own app beside an installed m4code, and a spike build (for trials on a
 * machine that runs the real one) is a third: own name, identifier, link scheme and folders.
 *
 * The build sets the flavor: `M4CODE_RELEASE` for a release, `M4CODE_FLAVOR=spike` for a spike. Neither can be set
 * on a running app, since the bundler replaces both in the code.
 */

export type Flavor = "release" | "dev" | "spike";

export interface Identity {
  readonly flavor: Flavor;
  readonly name: string;
  /** Also Tauri's identifier, so this is where the old app's window state and web storage are. */
  readonly appId: string;
  /** Without `://`. */
  readonly scheme: string;
}

const IDENTITIES: Readonly<Record<Flavor, Identity>> = {
  release: { flavor: "release", name: "m4code", appId: "rocks.m4.code", scheme: "m4code" },
  dev: { flavor: "dev", name: "m4code Dev", appId: "rocks.m4.code.dev", scheme: "m4code-dev" },
  spike: { flavor: "spike", name: "m4code Spike", appId: "rocks.m4.code.spike", scheme: "m4code-spike" },
};

export const identityOf = (release: string | undefined, flavor: string | undefined): Identity =>
  IDENTITIES[flavor === "spike" ? "spike" : release === "1" ? "release" : "dev"];

export const identity: Identity = identityOf(process.env.M4CODE_RELEASE, process.env.M4CODE_FLAVOR);

/**
 * Whether this build claims its link scheme on the system: a packaged release, or an unpackaged dev build run through
 * Electron. A spike is a trial beside a real install and never claims one.
 */
export const registersScheme = (build: Identity, packaged: boolean): boolean =>
  build.flavor === "release" ? packaged : build.flavor === "dev" && !packaged;
