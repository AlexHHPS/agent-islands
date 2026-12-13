"""Who is asking: a principal from the platform's sender id, never from message text."""
from __future__ import annotations

from typing import Mapping, Optional

# Session sources Hermes binds for the owner's own local clients: the classic CLI ("cli"), finite
# "hermes chat -q"/"-z" runs ("oneshot"), the TUI ("tui") and the Desktop ("gui"/"desktop"). "local" is
# not one: the gateway also names a Telegram chat's detached conversation with it.
LOCAL_SURFACES = frozenset({"cli", "oneshot", "tui", "gui", "desktop"})
LOCAL_PRINCIPAL = "owner"


def channel_for(surface: str) -> Optional[str]:
    """The job source channel for a surface: ``local``, ``telegram``, or None when unsupported."""
    surface = (surface or "").strip().lower()
    if surface in LOCAL_SURFACES:
        return "local"
    return "telegram" if surface == "telegram" else None


def resolve_principal(surface: str, sender_id: object, allowed_users_csv: str,
                      links: Mapping[str, str]) -> Optional[str]:
    """The linked principal, or None. A Telegram sender must be listed in TELEGRAM_ALLOWED_USERS
    (a wildcard does not count) and linked as ``telegram:<id>`` in identity_links."""
    channel = channel_for(surface)
    if channel == "local":
        return LOCAL_PRINCIPAL
    if channel != "telegram":
        return None
    sender = str(sender_id or "").strip()
    if not sender.isdigit():
        return None
    allowed = {uid.strip() for uid in (allowed_users_csv or "").split(",") if uid.strip()}
    if sender not in allowed:
        return None
    principal = links.get(f"telegram:{sender}") if isinstance(links, Mapping) else None
    return principal if isinstance(principal, str) and principal else None
