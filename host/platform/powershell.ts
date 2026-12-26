/** Windows PowerShell, which every Windows ships: for what only the system's own libraries can do. */
const SYSTEM = process.env["SystemRoot"] ?? "C:\\Windows";

export const powershell = `${SYSTEM}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

export const powershellArgs = (script: string): string[] => [
  "-NoLogo",
  "-NoProfile",
  "-NonInteractive",
  "-WindowStyle",
  "Hidden",
  "-Command",
  script,
];
