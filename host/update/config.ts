/** Where updates come from and whose signature they must carry. Shared by the desktop shell and the Linux server, so
 * both verify releases the same way. */

/** The public half of the release key, as `tauri.conf.json` has it: releases keep being signed with the same key. */
export const PUBLIC_KEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDFFMjA0QTNCOUQyMTNDMUYKUldRZlBDR2RPMG9nSHN4NTh0Y0RPUktodkpYa3Zad0Foc0w3SGxMaWNDOElwSVZzcnBqVmN0NVEK";

export const ENDPOINT = "https://github.com/m4rocks/m4code/releases/latest/download/latest.json";
