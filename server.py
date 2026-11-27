"""Small LAN web server for the home karaoke app."""
from __future__ import annotations

import argparse
import http.server
import ssl
from pathlib import Path

BASE = Path(__file__).resolve().parent
ROOT = BASE / "public"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the home karaoke app on your local network.")
    parser.add_argument("--host", default="0.0.0.0", help="Network interface to bind (default: all interfaces)")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--cert", type=Path, help="TLS certificate PEM (needed for microphone access from another PC)")
    parser.add_argument("--key", type=Path, help="TLS private key PEM")
    args = parser.parse_args()
    server = http.server.ThreadingHTTPServer((args.host, args.port), Handler)
    scheme = "http"
    if args.cert or args.key:
        if not args.cert or not args.key:
            parser.error("--cert and --key must be supplied together")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = "https"
    print(f"Home Karaoke: {scheme}://{args.host}:{args.port}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
