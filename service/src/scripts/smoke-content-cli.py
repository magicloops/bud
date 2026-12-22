"""Exercise the installed content CLI and raw publication boundaries in a live terminal."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import time
import uuid


def call(operation, args, *, acknowledge=True, lose_reply=False):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(10)
        client.connect(os.environ["BUD_CLI_SOCKET"])
        payload = json.dumps(dict(version=13, operation=operation, args=args)).encode()
        client.sendall(struct.pack(">I", len(payload)) + payload)
        with client.makefile("rb") as stream:
            def receive():
                size, = struct.unpack(">I", stream.read(4))
                assert 0 < size <= 256 * 1024
                return json.loads(stream.read(size))

            if operation == "content.publish":
                request_id = receive()["request_id"]
                if not acknowledge:
                    client.sendall(b"\x00")
                    assert receive()["code"] == "DENIED"
                    return
                client.sendall(b"\x01")
                if lose_reply:
                    # A durable effect with an unread response body.
                    assert len(stream.read(4)) == 4
                    return request_id
                result = receive()
                assert result["request_id"] == request_id
                return result
            return receive()


def change(path, data):
    return dict(path=path, content_base64=base64.b64encode(data).decode(), executable=False)


def content(*args, cwd=None, exit_code=0, offline=False):
    env = os.environ.copy()
    if offline:
        env.pop("BUD_CLI_SOCKET", None)
    proc = subprocess.run(["bud", "content", "--json", *args], cwd=cwd,
                          env=env, capture_output=True, text=True, timeout=30)
    assert proc.returncode == exit_code, (args, proc.returncode, proc.stderr)
    if exit_code:
        assert not proc.stdout
        return json.loads(proc.stderr.splitlines()[-1])
    return json.loads(proc.stdout)


# The WebSocket restart mode runs this in a different terminal of the same Bud.
saved = Path(sys.argv[1]).parent / "retained-content.json"
if saved.exists():
    prior = json.loads(saved.read_text())
    assert content("read")["commit"] == prior["head"]
    assert "+draft" in content("diff", cwd=prior["draft"], offline=True)["changes"][0]["diff"]
    assert content("publish", "-m", "Wrong terminal", cwd=prior["draft"], exit_code=3)["code"] == "DENIED"
time.sleep(1)
with ThreadPoolExecutor(2) as pool:
    one, two = list(pool.map(lambda _: content("checkout"), range(2)))
a, b = Path(one["draft"]), Path(two["draft"])
assert a.is_absolute() and a != b and one["commit"] == two["commit"]
if one["commit"] is None:
    assert not list(a.iterdir()) and not list(b.iterdir())
(a / "BUD.md").write_text("first " + uuid.uuid4().hex)
(b / "BUD.md").write_text("second")
assert content("status", cwd=b, offline=True)["changes"][0]["path"] == "BUD.md"
assert "+second" in content("diff", cwd=b, offline=True)["changes"][0]["diff"]
first = content("publish", "-m", "First", cwd=a)
assert first["request_id"] and content("status", cwd=a)["changes"] == []
stale = content("publish", "-m", "Second", cwd=b, exit_code=1)
assert stale["code"] == "stale_parent" and stale["head"] == first["commit"]
assert (b / "BUD.md").read_text() == "second"
assert content("status", cwd=b)["pending_request_id"] is None
time.sleep(1)

initial = call("content.read", {})["result"]
head = initial["commit"]
# A full MiB with maximum JSON escaping, including a codepoint split across pages.
skill = b"---\nname: sample\ndescription: Read a sample\n---\n" + uuid.uuid4().hex.encode()
source = b"\x01" * (128 * 1024 - 1) + "🌲".encode()
source = source.ljust(256 * 1024, b"\x01")
batch = [change("skills/sample/SKILL.md", skill)]
batch += [change("skills/sample/" + str(i), source) for i in range(3)]
batch.append(change("skills/sample/3", source[:-len(skill)]))
args = dict(expected_context=initial["context_id"], summary="Smoke publication", expected_parent=head, changes=batch)
call("content.publish", args, acknowledge=False)
reply = call("content.publish", args)
commit = reply["result"]["commit"]
receipt = json.loads(subprocess.check_output(["bud", "receipt", reply["request_id"], "--json"]))
assert receipt["state"] == "completed"
conflict = call("content.publish", args)
assert conflict["code"] == "stale_parent" and conflict["head"] == commit

listing = call("content.read", {"hold": True})["result"]
assert listing["commit"] == commit
later = dict(expected_context=initial["context_id"], summary="Lost reply", expected_parent=commit,
             changes=[change("BUD.md", uuid.uuid4().hex.encode())])
lost = call("content.publish", later, lose_reply=True)
receipt = json.loads(subprocess.check_output(["bud", "receipt", lost, "--json"]))
assert receipt["state"] == "completed" and receipt["request_id"] == lost
assert call("content.read", {})["result"]["commit"] != commit
entry = next(item for item in listing["files"] if item["path"] == "skills/sample/0")
data = bytearray()
while True:
    part = call("content.read", dict(commit=commit, path=entry["path"], offset=len(data)))["result"]
    assert part["offset"] == len(data) and part["commit"] == commit
    data.extend(base64.b64decode(part["content_base64"], validate=True))
    if part["next_offset"] is None:
        break
    assert part["next_offset"] == len(data)
assert data == source and hashlib.sha256(data).hexdigest() == entry["sha256"]
deadline = time.monotonic() + 15
while listing["mirror_state"] != "ready":
    assert time.monotonic() < deadline, listing["mirror_state"]
    time.sleep(0.5)
    listing = call("content.read", {"commit": commit})["result"]
with open(os.path.join(listing["root"], entry["path"]), "rb") as pinned:
    assert pinned.read() == data
time.sleep(1)
raw = subprocess.check_output(["bud", "content", "read", entry["path"], "--commit", commit])
assert raw == data
file = content("read", entry["path"], "--commit", commit)
assert file["commit"] == commit and file["content"].encode() == data
assert content("edit", "-m", "Empty", "--", "true")["unchanged"]
failed = content("edit", "-m", "Fail", "--", "sh", "-c", "echo draft > BUD.md; exit 7", exit_code=1)
assert (Path(failed["draft"]) / "BUD.md").read_text() == "draft\n"
interrupted = content("edit", "-m", "Signal", "--", "sh", "-c", "echo stop > BUD.md; kill -TERM $$", exit_code=1)
assert (Path(interrupted["draft"]) / "BUD.md").read_text() == "stop\n"
assert content("read", "BUD.md")["content"] not in ("draft\n", "stop\n")
time.sleep(1)
# Only the result goes to stdout. The child receives literal argv, including flags.
editor = r"""import pathlib,sys,subprocess,uuid
assert sys.argv[1:] == ['--json', '--version', '$test']
print('child output')
pathlib.Path('BUD.md').write_text('hello')
pathlib.Path('skills/sample/0').chmod(0o700)
pathlib.Path('skills/sample/1').unlink()
root = pathlib.Path('skills/local-check')
root.mkdir(exist_ok=True)
value = uuid.uuid4().hex
(root / 'SKILL.md').write_text('---\nname: local-check\ndescription: Run a check\n---\nRun check.sh for ' + value)
script = root / 'check.sh'
script.write_text('#!/bin/sh\necho ' + value + '\n')
script.chmod(0o700)
assert subprocess.check_output([str(script)]).decode().strip() == value
assert 'check.sh' in subprocess.check_output(['bud', 'content', 'status'], cwd=root).decode()"""
result = content("edit", "-m", "Update", "--", "python3", "-c", editor, "--json", "--version", "$test")
assert result["change_count"] == 5 and "draft" not in result
current = content("read")
assert current["commit"] == result["commit"]
assert next(item for item in current["files"] if item["path"] == entry["path"])["executable"]
assert next(item for item in current["files"] if item["path"] == "skills/local-check/check.sh")["executable"]
assert not any(item["path"] == "skills/sample/1" for item in current["files"])
assert subprocess.check_output("bud content read BUD.md | cat", shell=True) == b"hello"

# Ask the smoke gateway to finish this turn and start another while the child lives.
signal_path = sys.argv[1]
wait = """import pathlib,sys,time
assert pathlib.Path('skills/local-check/check.sh').stat().st_mode & 0o100
pathlib.Path('BUD.md').write_text('late')
marker = pathlib.Path(sys.argv[1])
marker.touch()
until = time.monotonic() + 10
while marker.exists():
    assert time.monotonic() < until
    time.sleep(.05)
"""
late = content("edit", "-m", "Late", "--", "python3", "-c", wait, signal_path, exit_code=3)
assert late["code"] == "DENIED"
assert content("read", "BUD.md")["content"] == "hello"
assert "+late" in content("diff", cwd=late["draft"])["changes"][0]["diff"]
assert content("publish", "-m", "Reviewed", cwd=late["draft"])["parent"] == result["commit"]
assert content("read", "BUD.md")["content"] == "late"
saved.write_text(json.dumps(dict(draft=failed["draft"], head=content("read")["commit"])))
print(json.dumps(dict(commit=commit, verified=True)))
