#!/usr/bin/env python3
from __future__ import annotations

import paramiko

HOST = "5.35.85.78"
USER = "root"
PASS = "5JC%S85Y2xkR"

CLIENTS = [
    "android",
    "ios",
    "tv_embedded",
    "mweb",
    "web_safari",
    "android_music",
]


def main() -> None:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, username=USER, password=PASS, timeout=30, allow_agent=False, look_for_keys=False)

    def run(cmd: str, timeout: int = 90) -> int:
        print(">>", cmd[:180])
        _i, stdout, stderr = c.exec_command(cmd, timeout=timeout)
        out = stdout.read().decode("utf-8", "replace")
        err = stderr.read().decode("utf-8", "replace")
        code = stdout.channel.recv_exit_status()
        text = (out + "\n" + err)[-1200:]
        print(text)
        print("exit", code)
        return code

    for client in CLIENTS:
        print("\n===", client, "===")
        run(
            "yt-dlp 'ytsearch1:Daft Punk Get Lucky' "
            f"--extractor-args 'youtube:player_client={client}' "
            "-f 'bestaudio/best' --no-playlist --no-warnings "
            "-j --skip-download 2>&1 | head -c 500; echo"
        )
    c.close()


if __name__ == "__main__":
    main()
