/** Lazy sonner toast wrapper so runtime modules do not pull sonner into the initial bundle. */
interface ToastOptions {
  description?: string;
  id?: string;
  action?: { label: string; onClick: () => void };
}

export const lazyToast = {
  error: (title: string, options?: ToastOptions) =>
    void import("sonner").then(({ toast }) => toast.error(title, options)),
  info: (title: string, options?: ToastOptions) =>
    void import("sonner").then(({ toast }) => toast.info(title, options)),
  message: (title: string) =>
    void import("sonner").then(({ toast }) => toast.message(title)),
};
