/** Lazy sonner toast wrapper so runtime modules do not pull sonner into the initial bundle. */
export const lazyToast = {
  error: (title: string, options?: { description?: string; id?: string; action?: { label: string; onClick: () => void } }) =>
    void import("sonner").then(({ toast }) => toast.error(title, options)),
  info: (title: string) =>
    void import("sonner").then(({ toast }) => toast.info(title)),
  message: (title: string) =>
    void import("sonner").then(({ toast }) => toast.message(title)),
};
