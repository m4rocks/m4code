import * as monaco from "monaco-editor";
import { toast } from "sonner";

import type { Event } from "@/protocol/Event";
import { activeSessionHostId, api, callForSession } from "@/runtime/api";
import { subscribeHostEvents } from "@/runtime/boot";
import { RpcError } from "@/runtime/rpc";
import { useAppStore } from "@/runtime/store";

import { isTransientLspError, scopeCapabilities } from "./editor.logic";
import { useEditor } from "./editorStore";

/**
 * The editor's language servers: the host runs the server for a file's language in the project (`lsp.*` in
 * `host/CONTRACT.md`: TypeScript, Rust, Go, Python, C and C++ today) and Monaco's LSP client talks to it through the host
 * socket, so imports, types, go-to-definition and real errors come from the project's own config and toolchain.
 *
 * One server per host and language family, started with the first file it serves. Monaco's client registers whatever
 * a server offers for every language and opens every model with it, so each transport scopes its server to its own
 * languages (`scopeCapabilities`, and the document filter in `send`). While the TypeScript server runs, Monaco's
 * own TypeScript worker stops answering, so nothing comes twice; a host without `lsp.*` keeps the worker.
 */

type Transport = ConstructorParameters<typeof monaco.lsp.MonacoLspClient>[0];
type Message = Parameters<Transport["send"]>[0];
type ConnectionState = Transport["state"]["value"];

/** Requests whose answers point at places in other files, which Monaco's client can only use once they have a model. */
const LOCATION_REQUESTS = new Set([
  "textDocument/definition",
  "textDocument/declaration",
  "textDocument/typeDefinition",
  "textDocument/implementation",
  "textDocument/references",
]);

/** The most files one answer loads; a references list can name hundreds. */
const MAX_LOADED_FILES = 20;
/** Cap on background models created by go-to-definition/references so memory stays bounded. */
const MAX_BACKGROUND_MODELS = 40;
const backgroundModelUris = new Set<string>();

function isTabOpen(uri: monaco.Uri): boolean {
  const fsPath = uri.fsPath.replaceAll("\\", "/").toLowerCase();
  return useEditor.getState().tabs.some((tab) => tab.kind === "file" && tab.path.replaceAll("\\", "/").toLowerCase() === fsPath);
}

function pruneBackgroundModels(): void {
  for (const raw of backgroundModelUris) {
    if (backgroundModelUris.size <= MAX_BACKGROUND_MODELS) break;
    const uri = monaco.Uri.parse(raw);
    if (isTabOpen(uri)) {
      backgroundModelUris.delete(raw);
      continue;
    }
    monaco.editor.getModel(uri)?.dispose();
    backgroundModelUris.delete(raw);
  }
}

/** Every `file:` URI in a value: a location's `uri` and a location link's `targetUri`. */
function fileUris(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const item of value) fileUris(item, into);
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if ((key === "uri" || key === "targetUri") && typeof item === "string" && item.startsWith("file:")) into.add(item);
      else fileUris(item, into);
    }
  }
  return into;
}

/**
 * Gives each file an answer points into a model, read from the host, before Monaco's client sees the answer: it throws
 * on a location without one ("No text model"), so go to definition into another file would do nothing. The model is
 * the one the file's tab picks up when the editor opener opens it.
 */
async function loadModels(result: unknown, hostId: string): Promise<void> {
  const missing = [...fileUris(result, new Set())]
    .map((uri) => monaco.Uri.parse(uri))
    .filter((uri) => monaco.editor.getModel(uri) === null)
    .slice(0, MAX_LOADED_FILES);
  await Promise.all(
    missing.map(async (uri) => {
      const file = await api.readFile(uri.fsPath, hostId).catch(() => null);
      if (file?.text != null && monaco.editor.getModel(uri) === null) {
        monaco.editor.createModel(file.text, undefined, uri);
        backgroundModelUris.add(uri.toString());
      }
    }),
  );
  pruneBackgroundModels();
}

function normalizeRoot(root: string): string {
  return root.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function languageFamily(language: string): string {
  if (language === "typescript" || language === "javascript" || language === "typescriptreact" || language === "javascriptreact") {
    return "typescript";
  }
  return language;
}

function uriUnderRoot(uri: string, normalizedRoot: string): boolean {
  if (!uri.startsWith("file:")) return true;
  try {
    const fsPath = monaco.Uri.parse(uri).fsPath.replaceAll("\\", "/").toLowerCase();
    return fsPath === normalizedRoot || fsPath.startsWith(`${normalizedRoot}/`);
  } catch {
    return true;
  }
}

/** `host:root:language` -> registration token so an older server's exit cannot clear a newer registration. */
const settled = new Map<string, symbol>();
let activeTypescriptServers = 0;

/** Monaco's message transport over `lsp.send` and the host's `lsp` events for one server. */
function hostTransport(
  hostId: string,
  normalizedRoot: string,
  serverId: string,
  languages: readonly string[],
  onExit: (started: boolean) => void,
): Transport {
  /** The documents this server was told about: only its own languages' and workspace root, which their changes and closes follow. */
  const opened = new Set<string>();
  let ended = false;
  let initializeId: string | number | null = null;
  let initialized = false;
  let listener: ((message: Message) => void) | undefined;
  const early: Message[] = [];
  let state: ConnectionState = { state: "open" };
  const stateListeners = new Set<(value: ConnectionState) => void>();
  // The host runs a socket's calls side by side, so one batch is in flight at a time and the rest wait their turn:
  // a server that reads `didChange` before `didOpen` treats the file as never opened.
  const queued: Message[] = [];
  /** Requests in flight, by id: location answers load the files they name first, and transient errors go quiet. */
  const pending = new Map<string | number, string>();
  /** Incoming messages in order, each after the files the one before it needed. */
  let inbound: Promise<void> = Promise.resolve();
  let flushing: Promise<void> | null = null;
  const flush = async (): Promise<void> => {
    try {
      while (queued.length > 0) {
        const messages = queued.splice(0);
        await callForSession<null>("lsp.send", { id: serverId, messages }, hostId);
      }
    } finally {
      flushing = null;
    }
  };
  const end = () => {
    if (ended) return;
    ended = true;
    unsubscribe();
    unwatch();
    state = { state: "closed", error: undefined };
    for (const notify of stateListeners) notify(state);
    onExit(initialized);
  };
  // A server stops with the socket that started it, and the news of that has no socket left to arrive on.
  const unwatch = useAppStore.subscribe((app, before) => {
    if (before.environments[hostId]?.status === "open" && app.environments[hostId]?.status !== "open") {
      initialized = true;
      end();
    }
  });
  const unsubscribe = subscribeHostEvents((method, params) => {
    if (method !== "event") return;
    const event = params as Event;
    if (event.type === "lsp" && event.id === serverId) {
      // The host relays the server's JSON-RPC verbatim; Monaco's client checks it.
      let message = event.message as unknown as Message;
      if ("id" in message && message.id === initializeId && "result" in message) {
        const result = message.result as { capabilities?: Record<string, unknown> } | null;
        if (result?.capabilities) scopeCapabilities(result.capabilities, languages);
        initialized = true;
      }
      const requested = "id" in message && message.id != null ? pending.get(message.id) : undefined;
      if (requested !== undefined && "id" in message && message.id != null) {
        pending.delete(message.id);
        if ("error" in message && message.error && isTransientLspError(requested, message.error)) {
          message = { jsonrpc: "2.0", id: message.id, result: null };
        }
      }
      const locates = requested !== undefined && LOCATION_REQUESTS.has(requested);
      inbound = inbound
        .then(() => (locates && "result" in message ? loadModels(message.result, hostId) : undefined))
        .then(() => {
          if (listener) listener(message);
          else early.push(message);
        });
    } else if (event.type === "lspExit" && event.id === serverId) {
      end();
    }
  });
  return {
    get state() {
      return {
        get value() {
          return state;
        },
        get onChange() {
          return (notify: (value: ConnectionState) => void) => {
            stateListeners.add(notify);
            return { dispose: () => stateListeners.delete(notify) };
          };
        },
      };
    },
    send: (message) => {
      const method = typeof message.method === "string" ? message.method : null;
      if (method === "initialize" && message.id != null) initializeId = message.id;
      if (method !== null && message.id != null) pending.set(message.id, method);
      if (method?.startsWith("textDocument/did")) {
        const document = ("params" in message ? (message.params as { textDocument?: { uri: string; languageId?: string } } | undefined) : undefined)?.textDocument;
        const uri = document?.uri ?? "";
        if (method === "textDocument/didOpen") {
          if (!languages.includes(document?.languageId ?? "") || !uriUnderRoot(uri, normalizedRoot)) return Promise.resolve();
          opened.add(uri);
        } else if (!opened.has(uri)) {
          return Promise.resolve();
        } else if (method === "textDocument/didClose") {
          opened.delete(uri);
        }
      }
      queued.push(message);
      if (flushing === null) flushing = flush();
      return flushing;
    },
    setListener: (next) => {
      listener = next;
      if (next) for (const message of early.splice(0)) next(message);
    },
    toString: () => `m4code language server ${serverId}`,
  };
}

/** Monaco's own TypeScript worker answering hovers, completions and the rest, or not. Syntax colouring stays. */
function builtInFeatures(enabled: boolean): void {
  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    defaults.setModeConfiguration({
      completionItems: enabled,
      hovers: enabled,
      documentSymbols: enabled,
      definitions: enabled,
      references: enabled,
      documentHighlights: enabled,
      rename: enabled,
      diagnostics: enabled,
      documentRangeFormattingEdits: enabled,
      signatureHelp: enabled,
      onTypeFormattingEdits: enabled,
      codeActions: enabled,
      inlayHints: enabled,
    });
  }
}

/** Starts the host's language server for a file of `language` in `root`, unless its server runs already. */
export function ensureLanguageServer(root: string, language: string, hostId = activeSessionHostId()): void {
  if (hostId === null) return;
  const normRoot = normalizeRoot(root);
  const familyKey = `${hostId}:${normRoot}:${languageFamily(language)}`;
  const langKey = `${hostId}:${normRoot}:${language}`;
  if (settled.has(familyKey) || settled.has(langKey)) return;
  const token = Symbol(familyKey);
  settled.set(familyKey, token);
  settled.set(langKey, token);
  callForSession<{ id: string; languages: string[] }>("lsp.start", { root, language }, hostId)
    .then(({ id, languages }) => {
      const keys = new Set([familyKey, langKey, ...languages.map((served) => `${hostId}:${normRoot}:${served}`)]);
      for (const k of keys) settled.set(k, token);
      const typescript = languages.includes("typescript");
      if (typescript) {
        if (activeTypescriptServers === 0) builtInFeatures(false);
        activeTypescriptServers++;
      }
      let client: monaco.lsp.MonacoLspClient | null = null;
      const transport = hostTransport(hostId, normRoot, id, languages, (initialized) => {
        (client as { dispose?: () => void } | null)?.dispose?.();
        client = null;
        if (typescript) {
          activeTypescriptServers = Math.max(0, activeTypescriptServers - 1);
          if (activeTypescriptServers === 0) builtInFeatures(true);
        }
        // One that never answered `initialize` cannot run here (a rustup proxy without its component, say): say so
        // once rather than start it again with every file. One that ran and stopped is started again by the next file.
        if (!initialized) {
          toast.info("A language server stopped", { description: `The ${languages.join(" and ")} language server ended before it started.` });
          return;
        }
        for (const k of keys) {
          if (settled.get(k) === token) settled.delete(k);
        }
      });
      client = new monaco.lsp.MonacoLspClient(transport);
    })
    .catch((error: unknown) => {
      // No server for this language, or a host from before `lsp.*`: the file stays plain, and nobody asks again. A
      // server this machine lacks says once how to install it.
      if (error instanceof RpcError && error.code === "not_found") toast.info("No language server", { description: error.message });
      // Not an answer from the host (the connection dropped): the next file asks again.
      if (!(error instanceof RpcError)) {
        if (settled.get(familyKey) === token) settled.delete(familyKey);
        if (settled.get(langKey) === token) settled.delete(langKey);
      }
    });
}

/** Go to definition into another file opens that file in a tab, where Monaco alone would do nothing. */
monaco.editor.registerEditorOpener({
  openCodeEditor(_source, resource) {
    if (resource.scheme !== "file") return false;
    useEditor.getState().open({ kind: "file", path: resource.fsPath });
    return true;
  },
});
