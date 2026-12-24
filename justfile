# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# Install the dependencies. Needs the `vp` CLI (https://viteplus.dev).
setup:
    vp install --frozen-lockfile

# The desktop app with live reload (Vite on :1420 and the Electron window). It runs as "m4code Dev" with its own
# app id, data folder and link scheme, so it never takes over an installed m4code.
dev:
    vp run desktop

# The host alone, for a browser or a paired device. Extra arguments go to the host, e.g. `just host --port 8734`.
host *args:
    node host/main.ts --host {{args}}

# The web client against a host on port 8734 (`just host --port 8734` in another terminal).
web:
    vp run dev

# A desktop build, unpackaged, in release/.
build:
    node build/package.mjs --dir

# Lint (types included), the unit/host/browser tests, the host import rules, and the contract suite.
check: lint test host-edges contract

lint:
    vp run lint

test:
    vp run test

# The host import/layering rules.
host-edges:
    node scripts/host-edges.ts

# Black-box contract tests: a real TypeScript host against the fake ACP agent, over the wire.
contract:
    vp test run --config tests/contract/vitest.config.ts

# Bundle the Claude Agent SDK Node helper the host runs Claude through, into host/harness/claude/helper.mjs.
claude-sdk:
    vp run build:claude-sdk

# Vendor typescript-language-server's self-contained CLI, minified, which the host runs with Node for the editor.
lsp-server version="6.1.0":
    #!/usr/bin/env bash
    set -euo pipefail
    work="$(mktemp -d)"
    (cd "$work" && npm pack "typescript-language-server@{{version}}" --silent >/dev/null && tar -xzf typescript-language-server-*.tgz)
    node_modules/.bin/esbuild "$work/package/lib/cli.mjs" --minify --keep-names --format=esm --platform=node \
        --target=node20 --legal-comments=none --allow-overwrite \
        --outfile=host/lsp/typescript-language-server.mjs
    cp "$work/package/LICENSE" host/lsp/typescript-language-server.LICENSE
    rm -rf "$work"
