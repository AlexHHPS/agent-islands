"""Outbox delivery: factory notifications to Telegram, each sent once and acked only after sending.

Durable state (the plugin's ``ctx.state``): ``outbox.cursor`` is the last acked notification id,
``outbox.sent`` the ids already sent whose ack has not been confirmed yet (re-acked, never re-sent),
``deliveries`` the platform message id of the most recent sends (ids only, no text), and ``origins`` the Telegram chat each job was created from.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, Awaitable, Callable, Mapping, Optional

from . import client, ingress, mailer

logger = logging.getLogger(__name__)

ORIGINS_KEPT = 500
DELIVERIES_KEPT = 50


def notification_text(note: Mapping[str, Any]) -> str:
    """State, job id and artifact count only: never code, logs or paths."""
    count = int(note.get("artifact_count") or 0)
    artifacts = "1 artifact" if count == 1 else f"{count} artifacts"
    state = str(note.get("state") or "unknown").replace("_", " ")
    return f"{note.get('job_id')} is {state}, with {artifacts}."


class Origins:
    """Job id -> Telegram chat id, bounded to the most recent jobs."""

    def __init__(self, state: Any):
        self._state = state

    def remember(self, job_id: str, chat_id: str) -> None:
        origins = {k: v for k, v in (self._state.get("origins") or {}).items() if k != job_id}
        origins[job_id] = chat_id
        self._state.set("origins", dict(list(origins.items())[-ORIGINS_KEPT:]))

    def chat_for(self, job_id: str) -> Optional[str]:
        return (self._state.get("origins") or {}).get(job_id)


class Outbox:
    """``send(chat_id, text)`` is the platform send: falsy on failure, else True or the platform message id;
    ``home_chat()`` is the fallback destination."""

    def __init__(self, state: Any, send: Callable[[str, str], Awaitable[bool]],
                 home_chat: Callable[[], Optional[str]]):
        self._state, self._send, self._home_chat = state, send, home_chat
        self._origins, self._mail = Origins(state), mailer.Queue(state)

    def _load(self) -> tuple[int, set[int]]:
        box = self._state.get("outbox") or {}
        return int(box.get("cursor") or 0), {int(i) for i in box.get("sent") or ()}

    def _save(self, cursor: int, sent: set[int]) -> None:
        self._state.set("outbox", {"cursor": cursor, "sent": sorted(i for i in sent if i > cursor)})

    async def deliver_once(self) -> int:
        """Deliver pending notifications in id order; returns how many were sent this round."""
        cursor, sent = self._load()
        data = await asyncio.to_thread(client.request, "GET", f"/v1/notifications?after={cursor}")
        delivered = 0
        for note in sorted(data.get("notifications", []), key=lambda n: int(n["id"])):
            note_id = int(note["id"])
            if note_id <= cursor:
                continue
            if note_id not in sent and self._quiet(note):
                sent.add(note_id)
                self._queue_mail(note)
                self._save(cursor, sent)
            if note_id not in sent:
                chat_id = self._origins.chat_for(str(note.get("job_id"))) or self._home_chat()
                if not chat_id:
                    logger.warning("factory outbox: no Telegram destination for notification %s", note_id)
                    break
                result = await self._send(str(chat_id), notification_text(note))
                if not result:
                    logger.warning("factory outbox: send failed for notification %s; retrying later", note_id)
                    break
                sent.add(note_id)
                delivered += 1
                self._queue_mail(note)
                self._record(note, None if result is True else str(result))
                self._save(cursor, sent)
            await asyncio.to_thread(client.request, "POST", f"/v1/notifications/{note_id}/ack")
            cursor = note_id
            self._save(cursor, sent)
        return delivered

    def _quiet(self, note: Mapping[str, Any]) -> bool:
        """A client's low or medium risk job goes back to that client only; the owner is not messaged."""
        if note.get("channel") != ingress.CHANNEL:
            return False
        request = ingress.Requests(self._state).find(*ingress.split_source(str(note.get("source_message_id"))))
        return bool(request) and request.get("risk") in ingress.QUIET

    def _queue_mail(self, note: Mapping[str, Any]) -> None:
        """A job an external client asked for is also reported to that client by mail."""
        if note.get("channel") != ingress.CHANNEL:
            return
        client_id, request_id = ingress.split_source(str(note.get("source_message_id")))
        self._mail.add({"client": client_id, "request_id": request_id, "job_id": str(note.get("job_id")),
                        "state": str(note.get("state"))})

    async def mail_once(self) -> int:
        """Send the queued mail; a failed message stays queued for a later round."""
        sent = 0
        for item in self._mail.items():
            result = await asyncio.to_thread(mailer.deliver, item)
            self._mail.settle(item, retry=result is False)
            sent += 1 if result else 0
        return sent

    def _record(self, note: Mapping[str, Any], message_id: Optional[str]) -> None:
        entry = {"notification_id": int(note["id"]), "job_id": str(note.get("job_id")),
                 "state": str(note.get("state")), "message_id": message_id}
        kept = list(self._state.get("deliveries") or [])[-(DELIVERIES_KEPT - 1):]
        self._state.set("deliveries", kept + [entry])

    async def run(self, interval_s: float) -> None:
        while True:
            try:
                await self.deliver_once()
                await self.mail_once()
            except client.FactoryError as exc:
                logger.warning("factory outbox: %s", exc.code)
            except Exception as exc:  # one bad round must not end the poller; CancelledError is no Exception
                logger.warning("factory outbox: delivery round failed (%s)", type(exc).__name__)
            await asyncio.sleep(interval_s)
