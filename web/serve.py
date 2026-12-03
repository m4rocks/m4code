"""Serves web/dist/ with the cross-origin isolation headers that wasm shared memory needs."""
import functools
import http.server
import pathlib
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
dist = pathlib.Path(__file__).parent / "dist"
handler = functools.partial(Handler, directory=str(dist))
http.server.ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
