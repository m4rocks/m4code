# Web spike

Step 1 of [docs/design/remote.md](../../docs/design/remote.md). It draws a fake m4code thread with the app's GPUI and gpui-kit versions, natively and in a browser. It is not part of the app build and has its own `Cargo.lock` and `target/`.

## Run it

Natively:

```sh
cargo run --example native
```

In a browser, which needs nightly Rust with `rust-src` and the `wasm32-unknown-unknown` target, plus `wasm-bindgen-cli` at the version in `Cargo.lock`:

```sh
rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version =0.2.130 --locked
./build.sh
python3 -I serve.py 8787
```

Then open `http://127.0.0.1:8787` in a browser with WebGPU or WebGL2.

## Findings

- GPUI's web scheduler depends on `wasm_thread`, so the browser build needs nightly Rust, `-Z build-std`, wasm atomics and shared memory. `build.sh` sets the flags.
- Shared memory needs cross-origin isolation, so the page must be served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. `serve.py` adds both headers. The public address needs them too.
- The browser has no system fonts. The app must bundle its fonts and register them before the first window opens. GPUI's default `.SystemUIFont` resolves only through a fixed fallback list, so the bundled UI font must be on that list. Noto Sans is.
- `gpui-component` builds without tree-sitter on wasm. Code blocks show without highlighting.
- The release build is 19.5 MB, or 6.0 MB gzipped. `wasm-opt -Oz` brings it to 14.4 MB, or 5.3 MB gzipped.
- With WebGPU in headless Chrome, the spike drew the header, the user messages and gpui-kit's markdown view, including inline code and a code block. The console showed no errors.

The fonts in `fonts/` come from cosmic-text and are under the SIL Open Font License. Their license files are next to them.
