"""Runs the fake-game browser tests in headless Chrome and prints PASS / FAIL lines.

Usage, from the kahoot-bot folder:
    python3 -I tests/browser/run.py              # all modes
    python3 -I tests/browser/run.py found ai     # some modes
    python3 -I tests/browser/run.py --shots DIR  # also save screenshots

Set CHROME to the browser's path if it isn't in the usual macOS place. Chrome runs
with a throwaway profile, so your own profile is never touched.
"""

import functools
import html
import http.server
import os
import re
import subprocess
import sys
import tempfile
import threading

EXTENSION = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
MODES = ["found", "ai", "late", "aifirst", "nohighlight", "shapes", "noframes", "layout"]
# The France question in "found" mode: the answer is up, the boxes have just appeared.
SHOTS = {"answer": ("found", 11200), "aifirst": ("aifirst", 3950), "layout": ("layout", 400)}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def chrome(profile, url, *flags):
    return subprocess.run(
        [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
         "--disable-extensions", f"--user-data-dir={profile}", "--window-size=1280,900", *flags, url],
        capture_output=True, text=True, timeout=300,
    )


def main(argv):
    shots_dir = None
    if "--shots" in argv:
        i = argv.index("--shots")
        shots_dir = os.path.abspath(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    modes = argv or MODES

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(QuietHandler, directory=EXTENSION))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}/tests/browser/index.html"

    passed = failed = 0
    with tempfile.TemporaryDirectory() as profile:
        for mode in modes:
            out = chrome(profile, f"{base}?mode={mode}", "--virtual-time-budget=90000", "--dump-dom")
            match = re.search(r'<pre id="results">(.*?)</pre>', out.stdout, re.S)
            lines = html.unescape(match.group(1)).strip().splitlines() if match else []
            if not lines:
                lines = [f"FAIL [{mode}] no results (Chrome said: {out.stderr.strip()[-300:]})"]
            for line in lines:
                print(line)
                passed += line.startswith("PASS")
                failed += not line.startswith("PASS")
        if shots_dir:
            os.makedirs(shots_dir, exist_ok=True)
            for name, (mode, budget) in SHOTS.items():
                path = os.path.join(shots_dir, f"{name}.png")
                chrome(profile, f"{base}?mode={mode}&still", f"--virtual-time-budget={budget}", f"--screenshot={path}")
                print(f"screenshot: {path}")
    server.shutdown()
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
