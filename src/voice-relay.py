"""One connected IPv4 UDP peer on a private, non-PTY SSH channel (Linux)."""

import ipaddress
import os
import select
import socket
import sys
import time

MAX_PAYLOAD = 4096
IDLE = 180


def target(host, port):
    ip = ipaddress.IPv4Address(host)
    if (str(ip) != host or not ip.is_global or ip.is_multicast or ip.is_reserved
            or ip.is_loopback or ip.is_link_local or ip.is_unspecified
            or ip in ipaddress.IPv4Network("192.0.0.0/24")):
        raise ValueError("Invalid voice address")
    if not 4 <= len(port) <= 5 or any(c not in "0123456789" for c in port):
        raise ValueError("Invalid voice port")
    number = int(port)
    if not 1024 <= number <= 65535:
        raise ValueError("Invalid voice port")
    return str(ip), number


def drop_privileges():
    if os.geteuid() == 0:
        import pwd
        account = pwd.getpwnam("nobody")
        if account.pw_uid <= 0 or account.pw_gid <= 0:
            raise PermissionError("Invalid unprivileged user")
        os.setgroups([])
        os.setgid(account.pw_gid)
        os.setuid(account.pw_uid)
        if os.geteuid() != account.pw_uid or os.getegid() != account.pw_gid:
            raise PermissionError("Cannot drop privileges")


def pump(peer):
    # Keep at most one frame queued per direction. Never wait on a blocked
    # stdout write while SSH is closing, or extend the timeout on partial input.
    os.set_blocking(0, False)
    os.set_blocking(1, False)
    peer.setblocking(False)
    incoming = bytearray()
    needed = 2
    outgoing = b"\x00\x00"  # Ready. No connection or payload metadata.
    deadline = time.monotonic() + IDLE
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        readable, writable, _ = select.select(
            [0] if outgoing else [0, peer], [1] if outgoing else [], [], remaining)
        if 1 in writable:
            try:
                written = os.write(1, outgoing)
                if written == 0:
                    return
                outgoing = outgoing[written:]
            except BlockingIOError:
                pass
        if 0 in readable:
            try:
                chunk = os.read(0, needed - len(incoming))
            except BlockingIOError:
                continue
            if not chunk:
                return
            incoming.extend(chunk)
            if len(incoming) == 2:
                size = int.from_bytes(incoming, "big")
                if not 1 <= size <= MAX_PAYLOAD:
                    raise ValueError("Invalid input frame")
                needed = size + 2
            if len(incoming) == needed:
                packet = incoming[2:]
                incoming.clear()
                needed = 2
                try:
                    if peer.send(packet) != len(packet):
                        raise OSError("Incomplete UDP write")
                    deadline = time.monotonic() + IDLE
                except BlockingIOError:
                    pass  # Drop a congested voice packet instead of queuing it.
        if peer in readable:
            try:
                packet = peer.recv(MAX_PAYLOAD + 1)
            except BlockingIOError:
                continue
            if 1 <= len(packet) <= MAX_PAYLOAD:
                outgoing = len(packet).to_bytes(2, "big") + packet
                deadline = time.monotonic() + IDLE


def main(args):
    if len(args) != 2:
        return 2
    try:
        endpoint = target(*args)
        drop_privileges()
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as peer:
            peer.connect(endpoint)
            pump(peer)
    except ValueError:
        return 2
    except (OSError, KeyError, KeyboardInterrupt):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
