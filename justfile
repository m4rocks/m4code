# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# Install the web client's dependencies. Needs the `vp` CLI (https://viteplus.dev).
setup:
    vp install --frozen-lockfile

# The desktop app with live reload (Vite on :1420 and the Tauri window). It runs as "m4code Dev" with its own
# identifier, data folder and link scheme, so it never takes over an installed m4code.
dev:
    vp exec tauri dev --config src-tauri/tauri.dev.conf.json

# The host alone, for a browser or a paired device. Extra arguments go to the host, e.g. `just host --port 8734`.
[working-directory: 'src-tauri']
host *args:
    cargo run --locked --no-default-features -- --host {{args}}

# The web client against a host on port 8734 (`just host --port 8734` in another terminal).
web:
    vp run dev

# A debug build of the desktop bundle.
build:
    vp exec tauri build --debug

# A release build of the desktop bundle.
release:
    vp exec tauri build

# A release AppImage, for installing m4code on this Linux machine. It lands in
# src-tauri/target/release/bundle/appimage/.
appimage:
    vp exec tauri build --bundles appimage

# Regenerate the TypeScript protocol types from the Rust ones.
[working-directory: 'src-tauri']
protocol:
    cargo test --locked --no-default-features --lib ts_export -- --ignored -q

# Fail when the committed protocol types differ from what the Rust types generate.
protocol-drift: protocol
    git diff --exit-code -- src/protocol

# Rust lints and tests without the window, which is how CI runs them.
[working-directory: 'src-tauri']
rust:
    cargo clippy --locked --no-default-features --all-targets -- -D warnings
    cargo test --locked --no-default-features

# Clippy on the desktop shell too (needs the WebKitGTK dev packages on Linux).
[working-directory: 'src-tauri']
rust-gui:
    cargo clippy --locked --all-targets -- -D warnings

# Web client checks. Linting checks the types too; the layout tests need `vp exec playwright install chromium-headless-shell`.
web-check:
    vp run lint
    vp run test

# The scripted host demo: send, approve, answer, checkpoints, kill and restart, no duplicate prompt.
demo: host-build
    node scripts/rpc.ts

# The headless host and the fake agent, which the demo drives.
[working-directory: 'src-tauri']
host-build:
    cargo build --locked --no-default-features

# Everything CI checks.
check: rust web-check protocol-drift demo
    node scripts/module-edges.ts

# Bundle the Claude Agent SDK Node helper embedded in the Rust host.
claude-sdk:
    vp run build:claude-sdk

# Vendor typescript-language-server's self-contained CLI, minified, which the host embeds and runs with Node for the
# editor.
lsp-server version="6.1.0":
    #!/usr/bin/env bash
    set -euo pipefail
    work="$(mktemp -d)"
    (cd "$work" && npm pack "typescript-language-server@{{version}}" --silent >/dev/null && tar -xzf typescript-language-server-*.tgz)
    node_modules/.bin/esbuild "$work/package/lib/cli.mjs" --minify --keep-names --format=esm --platform=node \
        --target=node20 --legal-comments=none --allow-overwrite \
        --outfile=src-tauri/src/host/lsp/typescript-language-server.mjs
    cp "$work/package/LICENSE" src-tauri/src/host/lsp/typescript-language-server.LICENSE
    rm -rf "$work"
