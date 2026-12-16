import { useEffect, useState } from "react";

import { api } from "@/runtime/api";

/** A host image or an unsaved SVG draft. The URL lives only as long as this view of the file. */
export function useImageFile(path: string | null, hostId?: string | null, revision = 0, draft?: string) {
  const [loaded, setLoaded] = useState<{
    path: string;
    hostId?: string | null;
    url: string | null;
    size: number;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (path === null) return;
    let cancelled = false;
    let url: string | null = null;
    const image = draft === undefined
      ? api.downloadImageFile(path, hostId)
      : Promise.resolve(new Blob([draft], { type: "image/svg+xml" }));
    void image.then((blob) => {
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      setLoaded({ path, hostId, url, size: blob.size });
    }).catch((error: unknown) => {
      if (!cancelled) setLoaded({ path, hostId, url: null, size: 0, error: String(error) });
    });
    return () => {
      cancelled = true;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [path, hostId, revision, draft]);

  return loaded?.path === path && loaded.hostId === hostId ? loaded : null;
}
