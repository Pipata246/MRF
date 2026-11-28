#!/usr/bin/env python3
"""Probe SSH auth for Champion Halden. Do not commit."""
from __future__ import annotations

import paramiko
import socket

HOST = "5.35.85.78"
USER = "root"
PASS = "7~eGmXWY3!br"


def main() -> None:
    print("pass_repr", repr(PASS), "len", len(PASS))

    sock = socket.create_connection((HOST, 22), 15)
    t = paramiko.Transport(sock)
    t.start_client(timeout=20)
    print("banner", t.remote_version)
    try:
        t.auth_none(USER)
    except paramiko.BadAuthenticationType as e:
        print("allowed_types", e.allowed_types)
    except Exception as e:
        print("auth_none", type(e).__name__, e)

    # password
    try:
        t.auth_password(USER, PASS)
        print("password: OK")
    except Exception as e:
        print("password: FAIL", type(e).__name__, e)

    # fresh transport for keyboard-interactive
    sock2 = socket.create_connection((HOST, 22), 15)
    t2 = paramiko.Transport(sock2)
    t2.start_client(timeout=20)

    def handler(title, instructions, prompt_list):
        print("ki prompts", title, instructions, prompt_list)
        return [PASS for _p in prompt_list]

    try:
        t2.auth_interactive(USER, handler)
        print("keyboard-interactive: OK")
    except Exception as e:
        print("keyboard-interactive: FAIL", type(e).__name__, e)

    # SSHClient with both
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        c.connect(
            HOST,
            username=USER,
            password=PASS,
            timeout=30,
            allow_agent=False,
            look_for_keys=False,
            auth_timeout=30,
        )
        print("SSHClient: OK")
        _i, o, e = c.exec_command("whoami; hostname")
        print(o.read().decode())
        c.close()
    except Exception as e:
        print("SSHClient: FAIL", type(e).__name__, e)

    try:
        t.close()
    except Exception:
        pass
    try:
        t2.close()
    except Exception:
        pass


if __name__ == "__main__":
    main()
