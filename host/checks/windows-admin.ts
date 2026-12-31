/**
 * `run_as_admin` on Windows, where no program takes an administrator's password: Windows itself asks, with a prompt on that
 * PC. The prompt names PowerShell and not the command, so m4code's own card shows the command first.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";

import { Deferred, Effect, Option } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { invocation } from "../platform/command.ts";
import { powershell, powershellArgs } from "../platform/powershell.ts";
import { execute, type Execution, type ShellResult } from "./checks.ts";

/** Goes before what Windows said when it did not start the command: the prompt was refused, or nobody answered it. */
const REFUSED = "m4code-refused:";
/** What Windows takes as one command line, with room for the rest of it. */
const MAX_LINE = 30_000;
/** Characters kept of each of its two outputs. */
const MAX_PRINTED = 500_000;
/** Bytes accepted over the result pipe before dropping a noisy writer (each output is up to 4 UTF-8 bytes per char). */
const MAX_PIPE_BYTES = 8 * MAX_PRINTED + 1024;

/** An argument as Windows programs split their command line: backslashes count only before a quote. */
export const windowsArgument = (word: string): string =>
  word !== "" && !/[\s"]/.test(word) ? word : `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

/** As data, so that nothing in a command can end a PowerShell string. */
const data = (value: unknown): string =>
  `(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value)).toString("base64")}'))))`;

/**
 * Runs as administrator, whose programs cannot share the output of one that is not. So it sends what the command printed
 * over a named pipe: `token`, the exit code, or why there is none, and the output, each on its own line.
 */
const inner = (pipe: string, token: string, file: string, line: string, cwd: string): string => `
$ErrorActionPreference = 'Stop'
$d = ${data({ pipe, token, file, line, cwd })}
$pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $d.pipe, [IO.Pipes.PipeDirection]::Out)
$pipe.Connect(10000)
try {
  $i = New-Object Diagnostics.ProcessStartInfo
  $i.FileName = $d.file; $i.Arguments = $d.line; $i.WorkingDirectory = $d.cwd
  $i.UseShellExecute = $false; $i.CreateNoWindow = $true
  $i.RedirectStandardInput = $true; $i.RedirectStandardOutput = $true; $i.RedirectStandardError = $true
  $i.StandardOutputEncoding = [Text.Encoding]::UTF8; $i.StandardErrorEncoding = [Text.Encoding]::UTF8
  $p = [Diagnostics.Process]::Start($i)
  $p.StandardInput.Close()
  $from = @($p.StandardOutput, $p.StandardError)
  $part = @((New-Object char[] 8192), (New-Object char[] 8192))
  $all = @((New-Object Text.StringBuilder), (New-Object Text.StringBuilder))
  [Threading.Tasks.Task[]]$reads = @($from[0].ReadAsync($part[0], 0, 8192), $from[1].ReadAsync($part[1], 0, 8192))
  $open = 2
  $until = $null
  while ($open -gt 0) {
    if ($p.HasExited) {
      # Something it left running can hold its output open for ever.
      if ($until -eq $null) { $until = [DateTime]::UtcNow.AddSeconds(2) } elseif ([DateTime]::UtcNow -gt $until) { break }
    }
    $n = [Threading.Tasks.Task]::WaitAny($reads, 200)
    if ($n -lt 0) { continue }
    $count = $reads[$n].Result
    if ($count -eq 0) {
      # Never done, so that only the other one is waited for.
      $reads[$n] = (New-Object 'Threading.Tasks.TaskCompletionSource[int]').Task
      $open--
      continue
    }
    # Read to the end all the same, or the command would wait for a reader.
    if ($all[$n].Length -lt ${MAX_PRINTED}) { [void]$all[$n].Append($part[$n], 0, $count) }
    $reads[$n] = $from[$n].ReadAsync($part[$n], 0, 8192)
  }
  $p.WaitForExit()
  $out = $all[0].ToString()
  $err = $all[1].ToString()
  $sep = if ($out.Length -gt 0 -and $err.Length -gt 0 -and -not $out.EndsWith("\`n")) { "\`n" } else { "" }
  $said = "$($p.ExitCode)\`n" + $out + $sep + $err
} catch { $said = "failed\`n$_" }
$b = [Text.Encoding]::UTF8.GetBytes($d.token + "\`n" + $said)
$pipe.Write($b, 0, $b.Length); $pipe.Flush(); $pipe.WaitForPipeDrain(); $pipe.Dispose()
`;

const outer = (script: string): string => {
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  return `[Console]::OutputEncoding = [Text.Encoding]::UTF8; try { $p = Start-Process -FilePath '${powershell.replaceAll("'", "''")}' -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList '${args.join(" ")}' -ErrorAction Stop; $p.WaitForExit() } catch { [Console]::Out.Write('${REFUSED}' + $_.Exception.Message) }`;
};

/** What the command printed and how it ended. Fails with what Windows said when it did not start it. */
export const runElevated = (file: string, args: readonly string[], how: Omit<Execution, "input" | "env">): Effect.Effect<ShellResult, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Effect.try({ try: () => invocation(file, args), catch: (error) => failure(messageOf(error), error) });
      const line = started.verbatim ? started.args.join(" ") : started.args.map(windowsArgument).join(" ");
      const [name, token] = [`m4code-${randomUUID()}`, randomUUID()];
      const heard = Deferred.makeUnsafe<string>();
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        const chunks: Buffer[] = [];
        let bytes = 0;
        socket.on("error", () => undefined);
        socket.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_PIPE_BYTES) {
            socket.destroy();
            return;
          }
          chunks.push(chunk);
        });
        // Anyone on this PC can write to the pipe, but only the program started here knows the token.
        socket.on("end", () => {
          const said = Buffer.concat(chunks).toString("utf8");
          if (said.startsWith(`${token}\n`)) Effect.runSync(Deferred.succeed(heard, said.slice(token.length + 1)));
        });
      });
      yield* Effect.acquireRelease(
        Effect.callback<void, Failure>((resume) => {
          server.once("error", (error) => resume(Effect.fail(failure(error.message, error))));
          // For all, since the prompt can be answered with another account than the one m4code runs as.
          server.listen({ path: `\\\\.\\pipe\\${name}`, writableAll: true, readableAll: true }, () => resume(Effect.void));
        }),
        () =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            sockets.clear();
            server.close();
          }),
      );
      const script = outer(inner(name, token, started.file, line, how.cwd));
      if (script.length > MAX_LINE) return yield* failure("The command is too long for Windows to run as administrator.");
      const ran = yield* execute(powershell, powershellArgs(script), how);
      if (ran.timedOut) return ran;
      const refused = ran.raw.indexOf(REFUSED);
      if (refused >= 0) {
        const why = ran.raw.slice(refused + REFUSED.length).trim();
        return yield* failure(`Windows did not start the command: ${why} The administrator prompt has to be accepted on that PC. Tell the user, and call run_as_admin again only if they want another try.`);
      }
      // The last of the pipe can come after the program that wrote it has ended.
      const said = yield* Effect.timeoutOption(Deferred.await(heard), 2_000);
      if (Option.isNone(said)) return yield* failure("Windows accepted the prompt, but m4code did not hear how the command ended.");
      const end = said.value.indexOf("\n");
      const [code, printed] = [said.value.slice(0, end), said.value.slice(end + 1)];
      if (!/^-?\d+$/.test(code)) return yield* failure(`Windows could not start the command: ${printed.trim()}`);
      return { code: Number(code), raw: printed, timedOut: false };
    }),
  );
