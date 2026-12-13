/** Whether this page runs as the installed app (from the Home Screen) rather than in a browser tab. */
export function isInstalledApp(): boolean {
  return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** An iPhone or iPad, including an iPad that names itself a Mac. */
export function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
