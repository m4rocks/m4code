/**
 * Opens a folder in the machine's file manager and raises its window, from the main process.
 *
 * The host process answers `platform.reveal` for every client, but on Windows it sits between the window and the
 * click: the click's foreground lock belongs to this process, and a spawn two processes away cannot raise what it
 * opens, so the folder lands as a background tab and the click looks like nothing happened. Spawned from here — one
 * process away, the way VS Code does it — the window comes to the front.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

/**
 * Finds the folder's Explorer window by its title and raises it. The folder's name travels in an environment
 * variable, so no path is ever parsed out of a command line. `/e` makes Explorer open a new window rather than a
 * background tab in whatever window was last active, which is what gives the title to find.
 */
const ACTIVATOR = `$name = $env:M4CODE_REVEAL_NAME
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class M4Reveal {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  public static IntPtr FindFolderWindow(string name) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() != "CabinetWClass") return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var title = t.ToString();
      if (title == name || title.StartsWith(name + " - ")) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$deadline = (Get-Date).AddSeconds(10)
$hw = [IntPtr]::Zero
while ((Get-Date) -lt $deadline -and $hw -eq [IntPtr]::Zero) {
  $hw = [M4Reveal]::FindFolderWindow($name)
  if ($hw -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 250 }
}
if ($hw -ne [IntPtr]::Zero) {
  [M4Reveal]::ShowWindow($hw, 9) | Out-Null
  [M4Reveal]::SetForegroundWindow($hw) | Out-Null
}
`;

let script: string | null = null;

function activatorScript(): string {
  if (script === null) {
    script = join(tmpdir(), "m4code-reveal.ps1");
    writeFileSync(script, ACTIVATOR, "utf8");
  }
  return script;
}

/** Opens `path` in Explorer in a new window and raises it. Throws where the folder is not absolute. */
export function revealFolder(path: string): void {
  if (!isAbsolute(path)) throw new Error(`Refusing to open ${path}`);
  const detached = { detached: true, stdio: "ignore", windowsHide: true } as const;
  // A spawn failure reaches the main process as an 'error' event, which nothing may leave unhandled.
  const quietly = (child: ReturnType<typeof spawn>) => child.on("error", () => undefined).unref();
  quietly(spawn("explorer.exe", [`/e,${path}`], detached));
  quietly(
    spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", activatorScript()], {
      ...detached,
      env: { ...process.env, M4CODE_REVEAL_NAME: basename(path) },
    }),
  );
}
