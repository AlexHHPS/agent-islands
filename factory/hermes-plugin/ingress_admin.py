#!/usr/bin/env python3
"""Owner's tool for the external entry: add or remove a client, set the outgoing mail account.

    ingress_admin.py add instinct --email inbox@example.com --project factory-demo
    ingress_admin.py profiles instinct      (lets the client choose the profile of its jobs; "--off" takes it back)
    ingress_admin.py remove instinct
    ingress_admin.py smtp --host smtp.example.com --port 587 --user me@example.com --from me@example.com
    ingress_admin.py risk            (asks for the TypeSafe key; "risk --off" turns it off)
    ingress_admin.py list

"add" prints the client's credential once; only its SHA-256 is stored. The mail password is read from
and the TypeSafe key are read from the terminal, never from the command line. With "risk" set, Jev
classifies each request: low and medium run at once, major runs and tells the owner, critical (or no
confident answer) waits for the owner. Without it, every request waits. A client may name a profile only
after "profiles <client>" (or "add --choose-profile"); the project's allow-list still applies.
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import re
import secrets
import sys
from pathlib import Path

HOME = Path(os.environ.get("FACTORY_HOME") or Path.home() / "Library" / "Application Support" / "Agent Islands" / "factory")
CLIENT_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,31}$")


def _read(file: Path, default: dict) -> dict:
    return json.loads(file.read_text(encoding="utf-8")) if file.exists() else default


def _write(file: Path, data: dict) -> None:
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1)
        handle.write("\n")
    os.chmod(file, 0o600)


def _set_principal(client_id: str, present: bool) -> None:
    """The factory accepts a client as a job's principal only while projects.json names it."""
    file = HOME / "projects.json"
    registry = _read(file, {"projects": []})
    others = [p for p in registry.get("principals", []) if p != client_id]
    _write(file, {**registry, "principals": others + [client_id] if present else others})


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add")
    add.add_argument("client")
    add.add_argument("--email", default="")
    add.add_argument("--project", action="append", required=True)
    add.add_argument("--choose-profile", action="store_true")
    profiles = commands.add_parser("profiles")
    profiles.add_argument("client")
    profiles.add_argument("--off", action="store_true")
    commands.add_parser("remove").add_argument("client")
    smtp = commands.add_parser("smtp")
    smtp.add_argument("--host", required=True)
    smtp.add_argument("--port", type=int, default=587)
    smtp.add_argument("--user", default="")
    smtp.add_argument("--from", dest="sender", required=True)
    jev = commands.add_parser("risk")
    jev.add_argument("--min-confidence", type=float, default=0.6)
    jev.add_argument("--off", action="store_true")
    commands.add_parser("list")
    args = parser.parse_args(argv)

    file = HOME / "ingress.json"
    settings = _read(file, {"port": 8788, "clients": {}})
    clients = dict(settings.get("clients") or {})
    if args.command == "list":
        for client_id, entry in clients.items():
            print(f"{client_id}\tprojects={','.join(entry['projects'])}\temail={entry.get('email') or '-'}"
                  f"\tprofile={'its choice' if entry.get('choose_profile') is True else 'project default'}")
        print(f"mail: {'set' if settings.get('smtp') else 'not set'}")
        print(f"risk: {'Jev' if settings.get('risk') else 'off (every request waits for the owner)'}")
        return 0
    if args.command == "risk":
        if args.off:
            _write(file, {k: v for k, v in settings.items() if k != "risk"})
            print("Risk assessment off: every request waits for the owner.")
            return 0
        key_file = HOME / "jev-key"
        fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(getpass.getpass("TypeSafe API key: ").strip() + "\n")
        _write(file, {**settings, "risk": {"key_file": str(key_file), "min_confidence": args.min_confidence}})
        print("Jev risk assessment on.")
        return 0
    if args.command == "smtp":
        password = getpass.getpass("Mail password (empty for none): ") if args.user else ""
        _write(file, {**settings, "smtp": {"host": args.host, "port": args.port, "user": args.user,
                                           "password": password, "from": args.sender}})
        print("Mail account saved.")
        return 0
    if not CLIENT_ID_RE.match(args.client):
        print("The client id must be 2-32 lowercase letters, digits or '-'.", file=sys.stderr)
        return 2
    if args.command == "remove":
        clients.pop(args.client, None)
        _write(file, {**settings, "clients": clients})
        _set_principal(args.client, False)
        print(f"{args.client} removed; its credential no longer works.")
        return 0
    if args.command == "profiles":
        if args.client not in clients:
            print(f"{args.client} is not a registered client.", file=sys.stderr)
            return 2
        entry = {k: v for k, v in clients[args.client].items() if k != "choose_profile"}
        _write(file, {**settings, "clients": {**clients, args.client: entry if args.off else {**entry, "choose_profile": True}}})
        print(f"{args.client} uses each project's default profile." if args.off
              else f"{args.client} may choose the profile of its jobs, within each project's allowed profiles.")
        return 0
    credential = secrets.token_urlsafe(32)
    clients[args.client] = {"token_sha256": hashlib.sha256(credential.encode("utf-8")).hexdigest(),
                            "projects": args.project, "email": args.email,
                            **({"choose_profile": True} if args.choose_profile else {})}
    _write(file, {**settings, "clients": clients})
    _set_principal(args.client, True)
    print(f"Credential for {args.client} (shown once):\n{credential}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
