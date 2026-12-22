import { defineConfig, lazyPlugins } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Decoded, or a space in the checkout's path (m4code's worktrees sit under "Application Support") stays `%20` and
// every `@/` import fails to resolve.
const root = decodeURIComponent(new URL(".", import.meta.url).pathname);

/** The host's HTTP port, when `vp run dev` runs beside a `cargo run` host. */
function hostPort(): string {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.M4CODE_HOST_PORT ?? "8734";
}

const host = `http://127.0.0.1:${hostPort()}`;

export default defineConfig({
  // The ESLint setup, carried over to Oxlint: the recommended TypeScript rules, the React compiler's rules, and Tauri
  // kept behind src/platform. `scripts/` is host-side Node and `src/protocol` is generated, so neither is linted.
  lint: {
    plugins: ["oxc", "typescript", "unicorn"],
    categories: {
      correctness: "warn",
    },
    env: {
      builtin: true,
    },
    ignorePatterns: ["dist", "node_modules", "src-tauri", "scripts", "src/protocol"],
    rules: {
      "no-array-constructor": "error",
      "no-unused-expressions": "error",
      "no-unused-vars": "error",
      "typescript/ban-ts-comment": "error",
      "typescript/no-duplicate-enum-values": "error",
      "typescript/no-empty-object-type": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-extra-non-null-assertion": "error",
      "typescript/no-misused-new": "error",
      "typescript/no-namespace": "error",
      "typescript/no-non-null-asserted-optional-chain": "error",
      "typescript/no-require-imports": "error",
      "typescript/no-this-alias": "error",
      "typescript/no-unnecessary-type-constraint": "error",
      "typescript/no-unsafe-declaration-merging": "error",
      "typescript/no-unsafe-function-type": "error",
      "typescript/no-wrapper-object-types": "error",
      "typescript/prefer-as-const": "error",
      "typescript/prefer-namespace-keyword": "error",
      "typescript/triple-slash-reference": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
        rules: {
          "constructor-super": "off",
          "getter-return": "off",
          "no-class-assign": "off",
          "no-const-assign": "off",
          "no-dupe-class-members": "off",
          "no-dupe-keys": "off",
          "no-func-assign": "off",
          "no-import-assign": "off",
          "no-new-native-nonconstructor": "off",
          "no-obj-calls": "off",
          "no-redeclare": "off",
          "no-setter-return": "off",
          "no-this-before-super": "off",
          "no-undef": "off",
          "no-unreachable": "off",
          "no-unsafe-negation": "off",
          "no-var": "error",
          "no-with": "off",
          "prefer-const": "error",
          "prefer-rest-params": "error",
          "prefer-spread": "error",
        },
      },
      {
        files: ["**/*.{ts,tsx}"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["@tauri-apps/*", "@tauri-apps/*/*"],
                  message:
                    "Import Tauri only from src/platform/tauri/. The rest of the app goes through src/platform.",
                },
              ],
            },
          ],
          "react/rules-of-hooks": "error",
          "react/exhaustive-deps": "warn",
          "react/static-components": "error",
          "react/use-memo": "error",
          "react/preserve-manual-memoization": "error",
          "react/incompatible-library": "warn",
          "react/immutability": "error",
          "react/globals": "error",
          "react/refs": "error",
          "react/set-state-in-effect": "error",
          "react/error-boundaries": "error",
          "react/purity": "error",
          "react/set-state-in-render": "error",
          "react/unsupported-syntax": "warn",
        },
        plugins: ["react"],
      },
      {
        files: ["src/platform/tauri/**/*.ts"],
        rules: {
          "no-restricted-imports": "off",
        },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
  plugins: lazyPlugins(() => [
    react({
      babel: {
        plugins: [["babel-plugin-react-compiler", {}]],
      },
    }),
    tailwindcss(),
  ]),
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
      "/files/image": { target: host },
      "/pair": { target: host },
      "/.well-known": { target: host },
    },
  },
  build: {
    outDir: "dist",
  },
  // The highlighter's worker loads each grammar when it is first needed, which only a module worker can.
  worker: { format: "es" },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "src-tauri/src/harness/claude/sdk/**/*.test.ts"],
  },
});
