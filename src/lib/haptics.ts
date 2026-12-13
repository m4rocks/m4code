import { WebHaptics, type defaultPatterns } from "web-haptics";

/** The feedback kinds iOS names (`UIFeedbackGenerator`), which the library ships as presets. */
export type Haptic = keyof typeof defaultPatterns;

let haptics: WebHaptics | null = null;

/**
 * A tap felt under the finger: `navigator.vibrate` on Android, and on iOS, which has no vibration API, the system
 * haptic of a hidden switch. Touch screens only, since a mouse has nothing to feel and the iOS fallback adds DOM.
 * iOS honours it only inside a user gesture, so it belongs in press handlers rather than in reactions to the host.
 */
export function haptic(kind: Haptic = "light"): void {
  if (!window.matchMedia("(pointer: coarse)").matches) return;
  haptics ??= new WebHaptics();
  void haptics.trigger(kind).catch(() => {
    // Feedback is a nicety; a refused vibration changes nothing.
  });
}
