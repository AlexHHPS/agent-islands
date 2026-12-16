"""Who is asking: a principal from the platform's sender id, never from message text."""
from __future__ import annotations

import re
from typing import Mapping, Optional

# Session sources Hermes binds for the owner's own local clients: the classic CLI ("cli"), finite
# "hermes chat -q"/"-z" runs ("oneshot"), the TUI ("tui") and the Desktop ("gui"/"desktop"). "local" is
# not one: the gateway also names a Telegram chat's detached conversation with it.
LOCAL_SURFACES = frozenset({"cli", "oneshot", "tui", "gui", "desktop"})
LOCAL_PRINCIPAL = "owner"
# Gateway platforms whose sessions may create jobs: a Telegram sender, or a trusted agent delegating over A2A.
JOB_PLATFORMS = frozenset({"telegram", "a2a"})
PLATFORM_RE = re.compile(r"^[a-z][a-z0-9_]{1,30}$")


def channel_for(surface: str) -> Optional[str]:
    """The job source channel for a surface: ``local``, ``telegram``, ``a2a``, or None when unsupported."""
    surface = (surface or "").strip().lower()
    if surface in LOCAL_SURFACES:
        return "local"
    return surface if surface in JOB_PLATFORMS else None


def resolve_principal(surface: str, sender_id: object, allowed_users_csv: str,
                      links: Mapping[str, str]) -> Optional[str]:
    """The linked principal, or None. A messaging sender must be listed in its platform's allowlist
    (``<PLATFORM>_ALLOWED_USERS``; a wildcard does not count) and linked as ``<platform>:<id>`` in
    identity_links. An A2A peer follows the same rule: its name must be in the trusted peers list and linked
    as ``a2a:<peer>``. The gateway's own "local" platform is no messaging platform and is never linked."""
    if channel_for(surface) == "local":
        return LOCAL_PRINCIPAL
    platform = (surface or "").strip().lower()
    sender = str(sender_id or "").strip()
    if platform == "local" or not PLATFORM_RE.match(platform) or not sender or sender == "*":
        return None
    if platform == "telegram" and not sender.isdigit():
        return None
    allowed = {uid.strip() for uid in (allowed_users_csv or "").split(",") if uid.strip()}
    if sender not in allowed:
        return None
    principal = links.get(f"{platform}:{sender}") if isinstance(links, Mapping) else None
    return principal if isinstance(principal, str) and principal else None
