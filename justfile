# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# ---- App (Rust + GPUI) ----------------------------------------------------------------------------

# Build the app.
build:
    cargo build --locked

# Run the app.
run:
    cargo run --locked

# Rust unit tests for the app.
test-app:
    cargo test --locked

# The ignored headless tests, which drive real agent CLIs. They start m4code's MCP server from the app binary, so build it first.
test-headless: build
    cargo test --locked -- --ignored --test-threads=1 app::headless

# Render Home or Settings to target/screenshots/<scenario>.png without opening a desktop window.
screenshot $M4CODE_SCREENSHOT_SCENARIO="home":
    cargo test --locked --features screenshots --bin m4code screenshots::capture -- --exact --ignored --test-threads=1 --nocapture

# Check lints without changing files.
lint:
    cargo clippy --locked --all-targets -- -D warnings

# ---- Mod (Claude Code plugin in mod/) -------------------------------------------------------------

# Tests for the mod: the *.test.ts files in mod/hooks. Needs the `claude` CLI on PATH.
test-mod:
    claude plugin test mod

# ---- Everything -----------------------------------------------------------------------------------

# Every test: the app and the mod.
test: test-app test-mod

# What CI checks, plus the mod.
ci: build test-app test-mod
