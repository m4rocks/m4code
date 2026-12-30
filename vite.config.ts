import { defineConfig, lazyPlugins } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Decoded, or a space in the checkout's path (m4code's worktrees sit under "Application Support") stays `%20` and
// every `@/` import fails to resolve.
const root = decodeURIComponent(new URL(".", import.meta.url).pathname);

/** The host's HTTP port, when `vp run dev` runs beside a `node host/main.ts --host` host. */
function hostPort(): string {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.M4CODE_HOST_PORT ?? "8734";
}

const host = `http://127.0.0.1:${hostPort()}`;

/**
 * What the desktop build writes into its bundles. Each is written even when unset, so a running app cannot be switched
 * to another build's identity or update feed by its environment.
 */
function buildConstants(): Record<string, string> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const names = ["M4CODE_RELEASE", "M4CODE_VERSION", "M4CODE_FLAVOR", "M4CODE_UPDATE_ENDPOINT", "M4CODE_UPDATE_KEY"];
  return Object.fromEntries(names.map((name) => [`process.env.${name}`, JSON.stringify(env[name] ?? "")]));
}

/** Electron and a plain Node start these without `node_modules`, apart from the terminal module, which is native. */
const desktop = {
  outDir: "out",
  platform: "node" as const,
  target: "node24",
  clean: false,
  dts: false,
  define: buildConstants(),
  // Drop dead and redundant syntax and whitespace without renaming identifiers, so stack traces still name the code.
  minify: { compress: { keepNames: { function: true, class: true } }, mangle: false, codegen: true },
  deps: { neverBundle: ["node-pty", "electron"], alwaysBundle: [/^(?!node-pty|electron)/] },
};

export default defineConfig({
  // The ESLint setup, carried over to Oxlint: the recommended TypeScript rules and the React compiler's rules.
  // `scripts/` is host-side Node and `src/protocol` is hand-edited wire types, so neither is linted.
  lint: {
    plugins: ["oxc", "typescript", "unicorn"],
    categories: {
      correctness: "error",
    },
    env: {
      builtin: true,
    },
    ignorePatterns: ["dist", "node_modules", "scripts", "src/protocol", "host/lsp/typescript-language-server.mjs", "host/harness/claude/helper.mjs"],
    rules: {
      "no-array-constructor": "error",
      "no-unused-expressions": "error",
      "no-unused-vars": "error",
      "typescript/ban-ts-comment": "error",
      // A promise nobody waits for loses its error.
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      "typescript/only-throw-error": "error",
      "typescript/prefer-promise-reject-errors": "error",
      "typescript/return-await": ["error", "error-handling-correctness-only"],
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
        // Tests patch prototypes and run the service worker as text.
        files: ["**/*.test.{ts,tsx}"],
        rules: {
          "typescript/unbound-method": "off",
          "typescript/no-implied-eval": "off",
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
    react({ compiler: true }),
    tailwindcss(),
  ]),
  resolve: {
    alias: {
      "@": `${root}src`,
    },
    dedupe: ["lucide-react", "react", "react-dom"],
  },
  clearScreen: false,
  envPrefix: ["VITE_"],
  server: {
    port: 1420,
    strictPort: true,
    // The bundle is not the client's source; watching it exhausts the inotify budget.
    watch: { ignored: ["**/dist/**"] },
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
    // Keep initial boot to a small set of parallel, SW-cached bundles without pulling lazy panes into entry chunks.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", priority: 30, test: /\/node_modules\/(?:\.pnpm\/)?(?:react|react-dom|scheduler|zustand|react-compiler-runtime)(?:@|\/)/ },
            { name: "composer-editor", priority: 25, test: /\/node_modules\/(?:\.pnpm\/)?(?:@tiptap|prosemirror-)(?:@|\/)/ },
            { name: "markdown", priority: 25, test: /\/node_modules\/(?:\.pnpm\/)?(?:react-markdown|remark-gfm|micromark|mdast-|hast-|unified|vfile|unist-)(?:@|\/)/ },
            { name: "ui-vendor", priority: 20, test: /\/node_modules\/(?:\.pnpm\/)?(?:@radix-ui|radix-ui|@tanstack|@dnd-kit|@floating-ui|lucide-react|sonner|vaul|clsx|tailwind-merge|class-variance-authority)(?:@|\/)/ },
            { name: "runtime", priority: 15, test: /\/src\/runtime\/[^/]+\.ts$/ },
          ],
        },
      },
    },
  },
  // The highlighter's worker loads each grammar when it is first needed, which only a module worker can.
  worker: { format: "es" },
  // The host, the desktop shell and the window's preload, which a sandboxed window only takes as CommonJS.
  pack: [
    {
      ...desktop,
      entry: { host: "host/main.ts" },
      format: "esm",
      // Run as files beside the host: by the user's Node, and by the editor's language server.
      copy: ["host/harness/claude/helper.mjs", "host/lsp/typescript-language-server.mjs"],
    },
    { ...desktop, entry: { main: "electron/main.ts" }, format: "esm" },
    { ...desktop, entry: { preload: "electron/preload.ts" }, format: "cjs" },
  ],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "happy-dom",
          // One DOM per worker with a fresh module graph per file: a quarter of the time `forks` takes.
          pool: "vmThreads",
          include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
          exclude: ["src/**/*.browser.test.tsx"],
        },
      },
      {
        // The host and the desktop shell: plain Node, real files and processes.
        extends: true,
        test: { name: "host", environment: "node", testTimeout: 20_000, include: ["host/**/*.test.ts", "electron/**/*.test.ts", "build/**/*.test.ts", "scripts/**/*.test.ts"] },
      },
      {
        // What only a real browser can show: layout, scrolling and focus.
        extends: true,
        // The highlighter's worker is found too late for Vite's first scan. On a cold cache, as in CI, pre-bundling it
        // mid-run reloads the page and loses the test frames that were starting.
        optimizeDeps: {
          include: ["shiki/core", "shiki/engine/javascript", "shiki/langs", "shiki/dist/themes/github-dark.mjs", "shiki/dist/themes/github-light.mjs"],
        },
        test: {
          name: "browser",
          // A loaded runner can take more than the default minute to start a test frame.
          env: { VITEST_BROWSER_IFRAME_TIMEOUT: "180000" },
          include: ["src/**/*.browser.test.tsx"],
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            screenshotFailures: false,
            // Wide enough for the desktop layout; Vitest starts at phone size.
            viewport: { width: 1280, height: 860 },
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});
