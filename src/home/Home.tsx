import { cancelQueuedSend } from "@/chat/actions";
import { ChatTimeline } from "@/chat/timeline/ChatTimeline";
import { Composer } from "@/composer/Composer";
import { cn } from "@/lib/utils";
import { usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

/**
 * The main pane when no session is selected: the question and the box that starts a session, in the middle. On a phone
 * the box is anchored at the bottom, full-width and thumb-reachable above the soft keyboard.
 *
 * Once the first message is sent, the same pane becomes the session view being started: the bubble is drawn from the
 * first frame, at the same place the real session's timeline will draw it, while `threads.create` is on its way. The
 * composer stays the same element, so focus, typing and the guard against a second send survive the change.
 */
export function Home() {
  const starting = usePendingSends((state) => state.starting);
  const started = starting !== null;
  const hostId = starting?.hostId ?? null;
  const hostName = useAppStore((state) =>
    hostId === null ? null : (state.environments[hostId]?.name ?? state.remoteHosts[hostId]?.name ?? null),
  );
  const hostOpen = useAppStore((state) => (hostId === null ? false : state.environments[hostId]?.status === "open"));
  // A create persisted in the offline outbox waits for its host: say so, with the way to cancel, instead of a spinner.
  const waiting = starting?.durable === true && starting.commandId !== undefined && !hostOpen;
  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col",
        started ? "bg-background" : "md:overflow-y-auto",
      )}
    >
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          !started && "md:min-h-full md:items-center md:justify-center md:gap-5 md:py-8 md:px-7",
        )}
      >
        {starting !== null ? (
          <>
            <ChatTimeline threadId={starting.key} starting={starting} />
            {waiting ? (
              <div role="status" className="flex shrink-0 items-center justify-center gap-2 px-6 pb-2 text-xs text-muted-foreground">
                <span>Waiting for {hostName ?? "the device"} to reconnect…</span>
                <Button size="xs" variant="secondary" onClick={() => void cancelQueuedSend(starting.commandId!)}>
                  Cancel
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 md:flex-none md:overflow-visible md:px-0">
            <h1 className="text-center text-2xl tracking-tight text-foreground sm:text-3xl">
              What are we working on?
            </h1>
          </div>
        )}
        <div className={cn("w-full shrink-0", !started && "md:max-w-[680px]")}>
          <Composer threadId={null} />
        </div>
      </div>
    </div>
  );
}
