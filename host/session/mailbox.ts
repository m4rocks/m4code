import { Effect, Option } from "effect";

/**
 * What waits for a session, in the order it came: commands from the host in one lane, news from the agent in the other.
 * One reader. While an agent opens, only the command lane is read, and the agent's first updates wait their turn.
 */
export class Mailbox<Command, News> {
  readonly #commands: { readonly order: number; readonly item: Command }[] = [];
  readonly #news: { readonly order: number; readonly item: News }[] = [];
  #order = 0;
  #closed = false;
  #wake: (() => void) | null = null;

  get isClosed(): boolean {
    return this.#closed;
  }

  get hasCommands(): boolean {
    return this.#commands.length > 0;
  }

  hasCommand(test: (command: Command) => boolean): boolean {
    return this.#commands.some(({ item }) => test(item));
  }

  get isEmpty(): boolean {
    return this.#commands.length === 0 && this.#news.length === 0;
  }

  /** False once the reader is gone. */
  command(item: Command): boolean {
    if (this.#closed) return false;
    this.#commands.push({ order: this.#order++, item });
    this.#wake?.();
    return true;
  }

  news(item: News): void {
    if (this.#closed) return;
    this.#news.push({ order: this.#order++, item });
    this.#wake?.();
  }

  /** No command is taken in after this. Those already here stay readable. */
  close(): void {
    this.#closed = true;
  }

  takeCommand(): Command | undefined {
    return this.#commands.shift()?.item;
  }

  /** Until a command that `test` holds for is waiting. It stays where it is. */
  waitFor(test: (command: Command) => boolean): Effect.Effect<void> {
    return this.#until(() => this.#commands.some(({ item }) => test(item)));
  }

  /** The oldest of both lanes. */
  take(): { readonly command: Command } | { readonly news: News } | undefined {
    const [command, news] = [this.#commands[0], this.#news[0]];
    if (command !== undefined && (news === undefined || command.order < news.order)) {
      this.#commands.shift();
      return { command: command.item };
    }
    return news === undefined ? undefined : { news: (this.#news.shift(), news.item) };
  }

  /** All the news there is now. */
  takeNews(): News[] {
    return this.#news.splice(0).map(({ item }) => item);
  }

  /** Let the reader look again, for a reason of its own. */
  wake(): void {
    this.#wake?.();
  }

  /** Until there is something to take, or `ms` passed. */
  wait(ms: number | null): Effect.Effect<void> {
    const woken = this.#until(() => !this.isEmpty);
    return ms === null ? woken : Effect.timeoutOption(woken, Math.max(ms, 0)).pipe(Effect.map(Option.getOrUndefined));
  }

  /** Until there is a command to take, or `done`. */
  waitForCommand(done: () => boolean): Effect.Effect<void> {
    return this.#until(() => this.hasCommands || done());
  }

  #until(ready: () => boolean): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      const look = () => {
        if (ready()) resume(Effect.void);
      };
      this.#wake = look;
      look();
      return Effect.sync(() => {
        if (this.#wake === look) this.#wake = null;
      });
    });
  }
}
