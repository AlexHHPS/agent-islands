"""Local settings of the external entry: its clients, its port and the outgoing mail account.

One JSON file next to the factory token, readable by the owner only. It is read on every request, so
removing a client revokes it at once. Clients are stored with the SHA-256 of their credential.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Optional

from . import client

logger = logging.getLogger(__name__)

DEFAULT_FILE = client.DEFAULT_TOKEN_FILE.parent / "ingress.json"
DEFAULT_PORT = 8788
CLIENT_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,31}$")
BEARER_RE = re.compile(r"^Bearer (\S{20,200})$")


@dataclass(frozen=True)
class Client:
    id: str
    token_sha256: str
    projects: tuple[str, ...]
    email: str
    # Set by the owner with ingress_admin.py only: whether this client may name the profile of its jobs.
    choose_profile: bool = False


@dataclass(frozen=True)
class Smtp:
    host: str
    port: int
    user: str
    password: str
    sender: str


@dataclass(frozen=True)
class Risk:
    """How to ask Jev: the file that holds the TypeSafe key, and the least confidence that counts."""
    key_file: str
    min_confidence: float


@dataclass(frozen=True)
class Settings:
    port: int
    clients: tuple[Client, ...]
    smtp: Optional[Smtp]
    risk: Optional[Risk] = None

    def client(self, client_id: str) -> Optional[Client]:
        return next((c for c in self.clients if c.id == client_id), None)

    def authenticate(self, authorization: str) -> Optional[Client]:
        """The client whose credential the header carries; every client is compared, in constant time."""
        match = BEARER_RE.match(authorization or "")
        digest = hashlib.sha256(match.group(1).encode("utf-8")).hexdigest() if match else ""
        found = None
        for candidate in self.clients:
            if hmac.compare_digest(candidate.token_sha256, digest):
                found = candidate
        return found


def path() -> Path:
    return Path(os.environ.get("AI_FACTORY_INGRESS_FILE") or DEFAULT_FILE)


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _client(client_id: str, raw: Mapping[str, Any]) -> Optional[Client]:
    digest, projects = _text(raw.get("token_sha256")), raw.get("projects")
    if not CLIENT_ID_RE.match(client_id) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        return None
    if not isinstance(projects, list) or not all(_text(p) for p in projects):
        return None
    return Client(client_id, digest, tuple(projects), _text(raw.get("email")), raw.get("choose_profile") is True)


def _smtp(raw: Any) -> Optional[Smtp]:
    if not isinstance(raw, Mapping) or not _text(raw.get("host")) or not _text(raw.get("from")):
        return None
    return Smtp(_text(raw["host"]), int(raw.get("port") or 587), _text(raw.get("user")),
                str(raw.get("password") or ""), _text(raw["from"]))


def _risk(raw: Any) -> Optional[Risk]:
    if not isinstance(raw, Mapping) or not _text(raw.get("key_file")):
        return None
    return Risk(_text(raw["key_file"]), float(raw.get("min_confidence", 0.6)))


def load() -> Optional[Settings]:
    """The settings, or None when the entry is not set up. A file other users can read is refused."""
    file = path()
    try:
        if stat.S_IMODE(file.stat().st_mode) & 0o077:
            logger.warning("factory ingress: %s must be readable by its owner only", file.name)
            return None
        raw = json.loads(file.read_text(encoding="utf-8"))
        clients = [_client(str(cid), entry) for cid, entry in (raw.get("clients") or {}).items()]
        if None in clients:
            logger.warning("factory ingress: %s has an invalid client entry", file.name)
            return None
        return Settings(int(raw.get("port") or DEFAULT_PORT), tuple(clients), _smtp(raw.get("smtp")),
                        _risk(raw.get("risk")))
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError, TypeError):
        logger.warning("factory ingress: %s cannot be read", file.name)
        return None
