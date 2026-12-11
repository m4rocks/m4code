import { useEffect, useState } from "react";

/**
 * Whether Cmd or Ctrl is held down, as the composer's Mod+Enter reads it, for controls that show what Mod+Enter would do
 * instead. Leaving the window lets go of it, since its keyup goes elsewhere.
 */
export function useModifierHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const update = (event: KeyboardEvent) => setHeld(event.metaKey || event.ctrlKey);
    const release = () => setHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", release);
    };
  }, []);
  return held;
}
