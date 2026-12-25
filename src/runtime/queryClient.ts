import { QueryClient } from "@tanstack/react-query";

/** Shared React Query client, loaded alongside `Shell` / `SetupWizard` rather than the entry chunk. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false },
  },
});
