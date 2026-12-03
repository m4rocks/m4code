#!/bin/sh
# Builds the spike for the browser into dist/. GPUI's web scheduler uses wasm threads,
# so this needs nightly Rust with shared memory and a rebuilt std.
set -eu
cd "$(dirname "$0")"
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals \
 -C link-arg=--shared-memory -C link-arg=--max-memory=1073741824 -C link-arg=--import-memory \
 -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size \
 -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base" \
  cargo +nightly build --lib --target wasm32-unknown-unknown --release -Z build-std=std,panic_abort
wasm-bindgen --target web --out-dir dist target/wasm32-unknown-unknown/release/m4code_web_spike.wasm
cp index.html dist/
