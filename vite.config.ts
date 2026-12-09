import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const root = new URL(".", import.meta.url).pathname;

/** The host's HTTP port, when `bun run dev` runs beside a `cargo run` host. */
function hostPort(): string {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.M4CODE_HOST_PORT ?? "8734";
}

const host = `http://127.0.0.1:${hostPort()}`;

export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [["babel-plugin-react-compiler", {}]],
      },
    }),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": `${root}src`,
    },
  },
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  server: {
    port: 1420,
    strictPort: true,
    // Rust's build output and the bundle are not the client's source; watching them exhausts the inotify budget.
    watch: { ignored: ["**/src-tauri/target/**", "**/target/**", "**/dist/**"] },
    proxy: {
      "/ws": { target: host, ws: true },
      "/attachments": { target: host },
      "/pair": { target: host },
      "/.well-known": { target: host },
    },
  },
  build: {
    outDir: "dist",
  },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
