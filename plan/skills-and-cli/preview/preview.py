"""Run in an authorized Bud terminal. Each CLI call has its own receipt."""
import argparse
import http.client
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit


def command(*args):
    result = subprocess.run(["bud", "web-view", *args, "--json"], capture_output=True)
    if result.returncode:
        sys.stderr.buffer.write(result.stderr)
        raise SystemExit(result.returncode)
    return json.loads(result.stdout)


def check(port):
    if not 1 <= port <= 65535:
        raise ValueError("Invalid port")
    row = command("list", "--port", str(port))
    if (row.get("action") != "list" or row.get("next_after", False) is not None
            or not isinstance(row.get("proxied_sites"), list)
            or row.get("transport", {}).get("available") is not True):
        raise ValueError("Incomplete port inventory")
    return {"port": port, "saved": row["proxied_sites"], "request_id": row["request_id"]}


def show(url, marker):
    page = urlsplit(url)
    if (page.scheme != "http" or page.hostname not in ("localhost", "127.0.0.1", "::1")
            or not page.port or page.username is not None or not marker):
        raise ValueError("Use an exact loopback HTTP URL with a port and a known marker")
    inventory = check(page.port)
    connection = http.client.HTTPConnection(page.hostname, page.port, timeout=5)
    try:
        connection.request("GET", (page.path or "/") + ("?" + page.query if page.query else ""))
        response = connection.getresponse()
        if response.status != 200 or marker.encode() not in response.read(1024 * 1024):
            raise ValueError("Unexpected page. No view opened")
    finally:
        connection.close()
    return {**command("open", url), "before": inventory}


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    sub.add_parser("check")
    attach = sub.add_parser("show")
    attach.add_argument("url")
    attach.add_argument("--expect", required=True)
    args = parser.parse_args()
    if args.mode == "show":
        print(json.dumps(show(args.url, args.expect)))
    else:
        data = sys.stdin.read(4097)
        if len(data) > 4096:
            parser.error("Input too large")
        ports = [int(p) for p in data.split()]
        if not 1 <= len(ports) <= 32:
            parser.error("Supply 1–32 ports on stdin")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(check, ports))
        print(json.dumps(results))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, OSError, http.client.HTTPException) as error:
        sys.exit(str(error))
