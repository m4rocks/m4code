/**
 * Who is connected and what they look at: which device each socket belongs to, which windows are in front, and which
 * sessions are on someone's screen.
 */
export class Presence {
  /** Sockets of paired devices, with the device's id. */
  readonly #devices = new Map<string, string>();
  /** Windows in front, including unpaired local desktops. Peer sync sockets never report it. */
  readonly #visible = new Set<string>();
  /** Connections whose user is at the computer: a desktop reports it from the OS idle and lock state. */
  readonly #active = new Set<string>();
  /** Session id to the sockets showing it. */
  readonly #viewers = new Map<string, Set<string>>();
  /** Sessions whose automatic GitHub cleanup or close waits for those viewers to leave. */
  readonly #deferred = new Set<string>();
  /** Sessions the GitHub watcher must check again now that nobody looks at them. */
  #recheck = new Set<string>();
  readonly #wakeGithub: () => void;

  constructor(wakeGithub: () => void) {
    this.#wakeGithub = wakeGithub;
  }

  connect(connection: string, deviceId: string): void {
    this.#devices.set(connection, deviceId);
  }

  disconnect(connection: string): void {
    this.#devices.delete(connection);
    this.#visible.delete(connection);
    this.#active.delete(connection);
  }

  onlineDevices(): ReadonlySet<string> {
    return new Set(this.#devices.values());
  }

  setVisible(connection: string, visible: boolean): void {
    if (visible) this.#visible.add(connection);
    else this.#visible.delete(connection);
  }

  get anyVisible(): boolean {
    return this.#visible.size > 0;
  }

  /** Record that `connection`'s user is, or is no longer, actively at the computer. */
  setActive(connection: string, active: boolean): void {
    if (active) this.#active.add(connection);
    else this.#active.delete(connection);
  }

  get anyActive(): boolean {
    return this.#active.size > 0;
  }

  /** Record that `connection` is, or is no longer, showing `threadId`. */
  setViewing(connection: string, threadId: string, viewing: boolean): void {
    if (viewing) {
      const viewers = this.#viewers.get(threadId);
      if (viewers === undefined) this.#viewers.set(threadId, new Set([connection]));
      else viewers.add(connection);
      return;
    }
    this.#stopViewing(connection, threadId);
  }

  /** Drop everything a socket that disconnected was showing. */
  clearViewing(connection: string): void {
    for (const threadId of this.#viewers.keys()) this.#stopViewing(connection, threadId);
  }

  #stopViewing(connection: string, threadId: string): void {
    const viewers = this.#viewers.get(threadId);
    if (viewers === undefined) return;
    viewers.delete(connection);
    if (viewers.size > 0) return;
    this.#viewers.delete(threadId);
    this.#released(threadId);
  }

  isViewed(threadId: string): boolean {
    return this.#viewers.has(threadId);
  }

  /** Postpone automatic GitHub cleanup or closing while a client is viewing the session; leaving will retry. */
  deferGithub(threadId: string): void {
    this.#deferred.add(threadId);
    // A viewer may have left between the caller's check and this.
    if (!this.isViewed(threadId)) this.#released(threadId);
  }

  takeGithubRecheck(): ReadonlySet<string> {
    const taken = this.#recheck;
    this.#recheck = new Set();
    return taken;
  }

  #released(threadId: string): void {
    if (!this.#deferred.delete(threadId)) return;
    this.#recheck.add(threadId);
    this.#wakeGithub();
  }
}
