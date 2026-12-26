/** Where updates come from and whose signature they must carry. */
import type { Identity } from "../identity.ts";
import { targetsFor } from "./manifest.ts";

/** The public half of the release key, as `tauri.conf.json` has it: releases keep being signed with the same key. */
export const PUBLIC_KEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDFFMjA0QTNCOUQyMTNDMUYKUldRZlBDR2RPMG9nSHN4NTh0Y0RPUktodkpYa3Zad0Foc0w3SGxMaWNDOElwSVZzcnBqVmN0NVEK";

export const ENDPOINT = "https://github.com/m4rocks/m4code/releases/latest/download/latest.json";

/**
 * The feed and key for this build, or null when it does not update itself. A spike build trusts the test key and feed
 * it was built with, so that an update can be tried end to end; the bundler writes both into the code, and a release
 * has neither.
 */
function feedFor(
  identity: Identity,
  packaged: boolean,
  testEndpoint?: string,
  testKey?: string,
): { endpoint: string; publicKey: string; loopback: boolean } | null {
  if (identity.flavor === "release" && packaged) return { endpoint: ENDPOINT, publicKey: PUBLIC_KEY, loopback: false };
  if (identity.flavor === "spike" && testEndpoint && testKey) return { endpoint: testEndpoint, publicKey: testKey, loopback: true };
  return null;
}

/**
 * Whether this build can check for and install updates at all. Requires a packaged build on a platform with installer
 * targets, and a feed the flavor trusts. `updateFeed` stays lenient for the updater's own source; this is the gate.
 */
export function canUpdateFeed(
  identity: Identity,
  packaged: boolean,
  testEndpoint?: string,
  testKey?: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  if (!packaged) return false;
  if (targetsFor(platform, arch).length === 0) return false;
  return feedFor(identity, packaged, testEndpoint, testKey) !== null;
}

/**
 * The feed and key for this build, or why it does not update itself.
 */
export function updateFeed(
  identity: Identity,
  packaged: boolean,
  testEndpoint?: string,
  testKey?: string,
): { endpoint: string; publicKey: string; loopback: boolean } {
  const feed = feedFor(identity, packaged, testEndpoint, testKey);
  if (feed === null) throw new Error("Check for updates from an installed desktop build.");
  return feed;
}
