"""Local fixtures only. Run with python3 spikes/web-view-connection.py."""
from contextlib import ExitStack, closing
import os
import platform
import socket
import ssl
import statistics
import subprocess
import tempfile
import threading
import time


def listen(stack, host="127.0.0.1", port=0):
    sock = stack.enter_context(socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET))
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    sock.listen(64)
    sock.settimeout(3)
    return sock


def observe():
    with ExitStack() as stack:
        endpoints = [listen(stack) for _ in range(32)]
        peer = listen(stack, "::1", endpoints[0].getsockname()[1])
        for server in [endpoints[0], peer]:
            with closing(socket.create_connection(server.getsockname()[:2], 2)) as client:
                with server.accept()[0] as accepted:
                    assert accepted.getpeername() == client.getsockname()
        samples = []
        for _ in range(10):
            start = time.monotonic()
            for server in endpoints:
                socket.create_connection(server.getsockname(), 2).close()
            samples.append((time.monotonic() - start) * 1000)
            for server in endpoints:
                with server.accept()[0] as accepted:
                    assert accepted.recv(1) == b""
        print("32 connects, median %.2f ms, 32 empty accepts per round" % statistics.median(samples))


def check_fixture_socket(server):
    # Restrict the check to this fixture's own PID and listening descriptor.
    if platform.system() == "Darwin":
        output = subprocess.check_output([
            "lsof", "-nP", "-a", "-p", str(os.getpid()), "-d", str(server.fileno()), "-Fpn"
        ], text=True)
        assert "p" + str(os.getpid()) in output.splitlines()
        assert "n127.0.0.1:" + str(server.getsockname()[1]) in output.splitlines()
    elif platform.system() == "Linux":
        assert os.readlink("/proc/self/fd/" + str(server.fileno())).startswith("socket:[")


def same_process_replacement():
    # The fixture owns both listeners. A process lookup, even if perfect,
    # cannot distinguish two apps hosted by a single runtime.
    with ExitStack() as stack:
        first = listen(stack)
        address = first.getsockname()
        check_fixture_socket(first)
        original = (os.getpid(), os.getcwd(), address)
        pooled = stack.enter_context(socket.create_connection(address, 2))
        established = stack.enter_context(first.accept()[0])
        first.close()
        second = listen(stack, *address)
        check_fixture_socket(second)
        assert original == (os.getpid(), os.getcwd(), second.getsockname())
        fresh = stack.enter_context(socket.create_connection(address, 2))
        replacement = stack.enter_context(second.accept()[0])
        assert pooled.getpeername() == fresh.getpeername()
        for client, server, marker in [(pooled, established, b"old"), (fresh, replacement, b"new")]:
            client.sendall(marker)
            assert server.recv(3) == marker
        # Cancellation before sending application data.
        with socket.create_connection(address, 2):
            pending = stack.enter_context(second.accept()[0])
        assert pending.recv(1) == b""
        print("same process and address, reused socket reached original, new socket reached replacement")


def credentials(directory, name):
    key = os.path.join(directory, name + ".key")
    cert = os.path.join(directory, name + ".pem")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-keyout", key, "-out", cert],
                   check=True, stderr=subprocess.PIPE)
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert, key)
    return server, cert


def verify(marker, approved, replacement, cert):
    # Both apps have the same process, executable, directory and endpoint.
    with ExitStack() as stack:
        first = listen(stack)
        address = first.getsockname()
        first.close()
        second = listen(stack, *address)
        client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        client.load_verify_locations(cafile=cert)
        for server_context, expected in [(replacement, b""), (approved, marker)]:
            received = []
            def serve():
                with second.accept()[0] as conn:
                    conn.settimeout(2)
                    try:
                        with server_context.wrap_socket(conn, server_side=True) as stream:
                            received.append(stream.recv(4096))
                    except ssl.SSLError:
                        received.append(b"")

            worker = threading.Thread(target=serve)
            worker.start()
            try:
                with socket.create_connection(address, 2) as sock:
                    assert sock.getpeername() == address
                    with client.wrap_socket(sock, server_hostname="localhost") as stream:
                        stream.sendall(marker)
            except ssl.SSLCertVerificationError:
                assert not expected
            worker.join(3)
            assert received == [expected], received


if __name__ == "__main__":
    print(platform.system(), platform.machine())
    observe()
    same_process_replacement()
    with tempfile.TemporaryDirectory() as root:
        original, certificate = credentials(root, "one")
        other, _ = credentials(root, "two")
        for message in [b"POST /fixture HTTP/1.1\r\nContent-Length: 4\r\n\r\nTEST",
                        b"GET /fixture HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"]:
            verify(message, original, other, certificate)
            print(message.split()[0].decode(), "approved received marker, replacement received none")
