import { realpathSync, statSync } from "node:fs";

import { Effect } from "effect";

import type { EditorChoice } from "@/protocol/EditorChoice";
import type { SystemChecks } from "@/protocol/SystemChecks";
import type { TailscaleCheck } from "@/protocol/TailscaleCheck";
import type { ToolCheck } from "@/protocol/ToolCheck";

import { refuse, type RpcError } from "../base/errors.ts";
import type { Host } from "../host.ts";
import { run } from "../platform/command.ts";
import { EDITORS, locateEditor, openInEditor } from "../platform/editor.ts";
import { which } from "../platform/find.ts";
import { spawnDetached } from "../platform/process.ts";
import { serveHttps, servesTailnetHttps, tailscaleInfo, type TailscaleInfo } from "../server/tailscale.ts";
import * as d from "../store/decode.ts";
import type { Editor } from "../store/settings.ts";
import type { Area } from "./dispatch.ts";
import { read } from "./params.ts";

export const editorId = (editor: Editor): string => (editor === "VsCode" ? "vscode" : "zed");
export const editorFromId = (id: string): Editor | null => (id === "vscode" ? "VsCode" : id === "zed" ? "Zed" : null);

/** HTTPS state belongs to the server, whose composition supplies these operations. */
export interface PlatformNeeds {
  readonly publicUrl: () => string | null;
  readonly httpsError: () => string | null;
  readonly setPublicUrl: (url: string | null, error: string | null) => void;
  readonly tailscale?: Effect.Effect<TailscaleInfo>;
  readonly enableHttps?: (port: number, dns: string) => ReturnType<typeof serveHttps>;
}

export interface PlatformHost {
  readonly settings: Pick<Host["settings"], "current" | "set">;
  readonly folders: Pick<Host["folders"], "allows">;
  readonly network: Pick<Host["network"], "port">;
}

const probe = (program: string, args: readonly string[]): Effect.Effect<readonly [boolean, string] | null> =>
  run(program, args).pipe(
    Effect.map(
      (out) =>
        [out.code === 0, (out.stdout.toString("utf8").trim() || out.stderr.trim()).split(/\r?\n/)[0]?.trim() ?? ""] as const,
    ),
    Effect.orElseSucceed(() => null),
  );

const tool = (id: string, label: string, absent: string): Effect.Effect<ToolCheck> =>
  Effect.gen(function* () {
    if (which(id) === null)
      return { id, label, installed: false, authenticated: id === "gh" ? false : null, version: null, detail: absent };
    const version = yield* probe(id, ["--version"]);
    const authenticated = id === "gh" ? (yield* probe(id, ["auth", "status"]))?.[0] === true : null;
    return {
      id,
      label,
      installed: true,
      authenticated,
      version: version?.[0] === true ? version[1] : null,
      detail: authenticated === false ? "Installed, but not signed in. Run `gh auth login`." : null,
    };
  });

const editorChoices = (host: PlatformHost): Effect.Effect<EditorChoice[]> =>
  Effect.gen(function* () {
    const available: Editor[] = [];
    for (const editor of ["VsCode", "Zed"] as const) if ((yield* locateEditor(editor)) !== null) available.push(editor);
    const preferred = host.settings.current.editor;
    const chosen = preferred !== null && available.includes(preferred) ? preferred : (available[0] ?? null);
    return (["VsCode", "Zed"] as const).map((editor) => ({
      id: editorId(editor),
      label: EDITORS[editor].short,
      available: available.includes(editor),
      preferred: chosen === editor,
    }));
  });

function folder(host: PlatformHost, raw: string): Effect.Effect<string, RpcError> {
  return Effect.suspend(() => {
    let path: string;
    try {
      path = realpathSync.native(raw);
      if (!statSync(path).isDirectory()) return refuse("not_found", `${raw} is not a folder on this machine.`);
    } catch {
      return refuse("not_found", `${raw} is not a folder on this machine.`);
    }
    return host.folders.allows(path)
      ? Effect.succeed(path)
      : refuse("forbidden", "That folder is outside the folders m4code may read.");
  });
}

export const platformMethods =
  (host: PlatformHost, needs: PlatformNeeds): Area =>
  (_client, method, params) =>
    Effect.gen(function* () {
      const state = (ts: TailscaleInfo): TailscaleCheck => ({
        ...ts,
        httpsUrl: needs.publicUrl(),
        httpsError: needs.httpsError(),
      });
      switch (method) {
        case "platform.editors":
          return yield* editorChoices(host);
        case "platform.checks": {
          const ts = yield* needs.tailscale ?? tailscaleInfo;
          const tools = yield* Effect.all([
            tool("git", "Git", "Required for checkpoints, diffs, and worktrees."),
            tool("node", "Node.js", "Needed by Claude Code and Codex ACP adapters."),
            tool("gh", "GitHub CLI (gh)", "Optional — powers the GitHub issues and PRs pane."),
          ]);
          return { tools, tailscale: state(ts), editors: yield* editorChoices(host) } satisfies SystemChecks;
        }
        case "platform.enableTailscaleHttps": {
          if (!host.settings.current.tailscale_serve)
            return yield* refuse("failed", "Turn on Remote access in Settings > Devices and restart m4code first.");
          if (!servesTailnetHttps(process.env))
            return yield* refuse("failed", "Tailscale HTTPS is disabled in this environment.");
          const ts = yield* needs.tailscale ?? tailscaleInfo;
          if (!ts.installed) return yield* refuse("unsupported", "Tailscale is not installed on this machine.");
          if (!ts.connected) return yield* refuse("failed", "Tailscale is not connected. Sign in to Tailscale first.");
          if (ts.dnsName === null)
            return yield* refuse(
              "failed",
              "MagicDNS is not enabled on your tailnet. Enable MagicDNS and HTTPS Certificates in the Tailscale admin console.",
            );
          const port = host.network.port();
          if (port === null) return yield* refuse("failed", "The host is not listening yet.");
          const url = yield* (needs.enableHttps ?? serveHttps)(port, ts.dnsName).pipe(
            Effect.mapError((error) => {
              needs.setPublicUrl(null, error.message);
              return refuse("failed", error.message);
            }),
          );
          needs.setPublicUrl(url, null);
          return { ...ts, httpsUrl: url, httpsError: null } satisfies TailscaleCheck;
        }
        case "platform.reveal":
        case "platform.openEditor": {
          const asked = yield* read(params, (p) => ({
            path: d.required(p, "path", d.string),
            editor: method === "platform.openEditor" ? d.maybe(p, "editor", d.string) : null,
          }));
          const path = yield* folder(host, asked.path);
          if (method === "platform.reveal") {
            const program = process.platform === "win32" ? "explorer.exe" : "/usr/bin/open";
            yield* spawnDetached(program, [path]).pipe(
              Effect.mapError((error) => refuse("failed", `Could not open the folder: ${error.message}`)),
            );
            return null;
          }
          let editor: Editor | null;
          if (asked.editor === null) {
            const choices = yield* editorChoices(host);
            editor = editorFromId(choices.find((choice) => choice.preferred)?.id ?? "");
          } else {
            editor = editorFromId(asked.editor);
            if (editor === null) return yield* refuse("bad_request", `There is no editor called ${asked.editor}.`);
          }
          if (editor === null)
            return yield* refuse("unsupported", "No editor was found on this machine; install VS Code or Zed.");
          yield* openInEditor(editor, path).pipe(Effect.mapError((error) => refuse("failed", error.message)));
          if (host.settings.current.editor !== editor) {
            const error = host.settings.set([["editor", editor]], true);
            if (error !== null) return yield* refuse("failed", error.message);
          }
          return null;
        }
        default:
          return yield* refuse("unsupported", `Unknown method ${method}.`);
      }
    });
