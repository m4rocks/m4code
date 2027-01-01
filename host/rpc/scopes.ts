/**
 * What a call needs. Spelled out rather than guessed from the verb: `harness.config` reads and `harness.set` writes,
 * `git.status` reads and `git.commit` writes, and `platform.editors` reads while `platform.openEditor` runs something.
 */

export type Scope = "read" | "write" | "terminal" | "orchestrate";

/** The methods that only read, so a device holding the `read` scope may call exactly these. */
const READS: ReadonlySet<string> = new Set([
  "host.hello",
  "host.visibility",
  "devices.list",
  "peers.list",
  "settings.get",
  "files.list",
  "files.read",
  "files.search",
  "files.symbols",
  "files.architecture",
  "fs.browse",
  "git.status",
  "git.diff",
  "git.branches",
  "git.checkpointDiff",
  "git.checkpointFiles",
  "worktrees.list",
  "worktrees.inspect",
  "worktrees.stored",
  "github.items",
  "github.choices",
  "github.detail",
  "github.repo",
  "harness.config",
  "harness.checkUpdate",
  "harness.models",
  "harness.doctor",
  "platform.checks",
  "platform.editors",
  "skills.list",
  "skills.repo",
  "skills.catalog",
  "threads.get",
  "threads.entryAttachments",
  "threads.toolImage",
  "threads.unsubscribe",
  "usage.windows",
  "intelligence.nudge",
  "update.status",
  // A device says where its own notices go: what reaches it is what it may read already.
  "push.subscribe",
  "push.unsubscribe",
]);

/**
 * The methods that make the host run a program the caller pointed at, or write the setting that decides which one it runs,
 * and the ones that decide who may connect. A device with only `write` may write files, and must not be able to turn one of
 * them into something this machine executes at the next session's start.
 */
const ORCHESTRATES: ReadonlySet<string> = new Set([
  "harness.set",
  "harness.setModels",
  "harness.install",
  "harness.signIn",
  "harness.signOut",
  "platform.enableTailscaleHttps",
  "platform.openEditor",
  "platform.reveal",
  "devices.pair",
  "devices.revoke",
  "peers.link",
  "peers.setAccess",
  "peers.unlink",
  "peers.sync",
  "peers.invite",
  "settings.set",
  "projects.update",
  "update.report",
  "update.check",
  "update.install",
  "update.cancel",
  "update.checkAll",
  "update.installAll",
]);

/** The methods that write to workspaces, threads or git without running arbitrary host programs or changing trust. */
const WRITES: ReadonlySet<string> = new Set([
  "approval.respond",
  "architecture.assign",
  "architecture.derive",
  "architecture.export",
  "architecture.rename",
  "files.copy",
  "files.create",
  "files.delete",
  "files.rename",
  "files.write",
  "git.commit",
  "git.createPr",
  "git.generateMessage",
  "git.pull",
  "git.push",
  "git.putFile",
  "git.switch",
  "github.change",
  "github.checkout",
  "github.createIssue",
  "lsp.send",
  "lsp.start",
  "lsp.stop",
  "message.send",
  "projects.add",
  "projects.remove",
  "question.respond",
  "queue.remove",
  "queue.sendNow",
  "skills.install",
  "skills.installRepo",
  "skills.toggle",
  "skills.uninstall",
  "skills.update",
  "threads.attachGithub",
  "threads.compact",
  "threads.continueFresh",
  "threads.create",
  "threads.delete",
  "threads.deleteOld",
  "threads.detachGithub",
  "threads.fork",
  "threads.interrupt",
  "threads.linkSession",
  "threads.regenerateTitle",
  "threads.rename",
  "threads.resumeAtReset",
  "threads.rewind",
  "threads.setHarness",
  "threads.setOption",
  "threads.setPermission",
  "threads.setProject",
  "threads.setProjectOnly",
  "threads.triage",
  "threads.unlinkSession",
  "threads.warm",
  "worktrees.deleteUnlisted",
  "worktrees.remove",
  "worktrees.switch",
]);

export function scopeOf(method: string): Scope {
  // Reaching a linked peer is a read here; the inner method still needs its own scope, checked on this host before
  // signing and again on the peer, so `mesh.*` is only the gate to the crossing.
  if (method.startsWith("mesh.")) return "read";
  if (method.startsWith("replicas.") || ORCHESTRATES.has(method)) return "orchestrate";
  if (method.startsWith("terminal.")) return "terminal";
  if (READS.has(method)) return "read";
  if (WRITES.has(method)) return "write";
  // Fail closed: any unlisted method requires the highest scope.
  return "orchestrate";
}
