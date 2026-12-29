"""Serves the oscilloscope to this computer only and lists the calibration files.

Run it with "Start Oscilloscope.bat", or: python server.py [--no-browser]
"""
import json
import sys
import webbrowser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MICS = ROOT / "Microphones"
PORT = 8642
URL = f"http://localhost:{PORT}/"


def calibrations():
    """Every .txt file in Microphones/<microphone name>/."""
    return [
        {"mic": f.parent.name, "file": f.name, "text": f.read_text("utf-8", "replace")}
        for f in sorted(MICS.glob("*/*.txt"))
    ]


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/api/calibrations":
            return super().do_GET()
        body = json.dumps(calibrations()).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(ThreadingHTTPServer):
    # On Windows, address reuse would let two copies share the port unnoticed.
    allow_reuse_address = False
    # The default queue of 5 can drop files when the browser asks for them all at once.
    request_queue_size = 128


if __name__ == "__main__":
    show = "--no-browser" not in sys.argv
    try:
        server = Server(("127.0.0.1", PORT), partial(Handler, directory=ROOT / "app"))
    except OSError:
        print(f"Port {PORT} is in use, so the oscilloscope is probably already running: {URL}")
        if show:
            webbrowser.open(URL)
        sys.exit(0 if show else 1)
    print(f"Oscilloscope running at {URL}\nClose this window to stop it.")
    if show:
        webbrowser.open(URL)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
