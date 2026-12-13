"""Telegram wiring: "/status JOB-<n>" ahead of the built-in /status, and the poller on adapter.send."""
import asyncio
import re
import sys
import types
from types import SimpleNamespace

import pytest

from conftest import OWNER_ID, STRANGER_ID


class Application:
    def __init__(self):
        self.handlers = []

    def add_handler(self, handler):
        self.handlers.append(handler)


class Adapter:
    def __init__(self, home="9001"):
        self.sent = []
        self.config = SimpleNamespace(home_channel=SimpleNamespace(chat_id=home) if home else None)

    async def send(self, chat_id, content, reply_to=None, metadata=None):
        self.sent.append({"chat_id": chat_id, "content": content, "reply_to": reply_to})
        return SimpleNamespace(success=True, message_id="900")


@pytest.fixture
def ptb(monkeypatch):
    """Stand-in for python-telegram-bot's MessageHandler and filters.Regex."""
    ext = types.ModuleType("telegram.ext")
    ext.MessageHandler = lambda flt, callback: SimpleNamespace(filter=flt, callback=callback)
    ext.filters = SimpleNamespace(Regex=lambda pattern: re.compile(pattern))
    monkeypatch.setitem(sys.modules, "telegram", types.ModuleType("telegram"))
    monkeypatch.setitem(sys.modules, "telegram.ext", ext)


def update(text, user_id, chat_id="5005", message_id=31):
    return SimpleNamespace(effective_message=SimpleNamespace(text=text, chat_id=int(chat_id), message_id=message_id),
                           effective_user=SimpleNamespace(id=int(user_id)))


async def dispatch(app, upd):
    handler = next((h for h in app.handlers if h.filter.search(upd.effective_message.text)), None)
    if handler is not None:
        await handler.callback(upd, None)
    return handler is not None


def wire(ctx, app, adapter):
    for factory in ctx.platform_handlers["telegram"]:
        factory(app, adapter)


def test_status_with_job_reaches_the_owner(ctx, factory, ptb):
    factory.jobs["JOB-3"] = {"id": "JOB-3", "state": "ready_for_review", "implementer": "codex"}
    factory.artifacts["JOB-3"] = [{"path": "m.json", "sha256": "0" * 64, "bytes": 1}]
    app, adapter = Application(), Adapter()

    async def scenario():
        wire(ctx, app, adapter)
        handled = await dispatch(app, update("/status JOB-3", OWNER_ID))
        for task in ctx.tasks:
            task.cancel()
        return handled

    assert asyncio.run(scenario())
    assert adapter.sent[0] == {"chat_id": "5005", "content": "JOB-3 is ready for review on codex, with 1 artifact.",
                               "reply_to": "31"}


def test_bare_status_is_left_to_hermes(ctx, ptb):
    app, adapter = Application(), Adapter()

    async def scenario():
        wire(ctx, app, adapter)
        results = [await dispatch(app, update(t, OWNER_ID)) for t in ("/status", "/status please", "/jobs")]
        for task in ctx.tasks:
            task.cancel()
        return results

    assert asyncio.run(scenario()) == [False, False, False]


def test_status_from_unlinked_user_is_refused(ctx, factory, ptb):
    app, adapter = Application(), Adapter()

    async def scenario():
        wire(ctx, app, adapter)
        await dispatch(app, update(f"/status JOB-1", STRANGER_ID))
        for task in ctx.tasks:
            task.cancel()

    asyncio.run(scenario())
    assert adapter.sent[0]["content"] == "This account is not linked to the factory."
    assert [r for r in factory.requests if not r["path"].startswith("/v1/notifications")] == []


def test_poller_sends_through_the_adapter_and_acks(ctx, factory, ptb):
    factory.notifications = [{"id": 1, "job_id": "JOB-1", "state": "ready_for_review", "channel": "local",
                              "source_message_id": "x", "artifact_count": 2, "created_at": "t"}]
    app, adapter = Application(), Adapter(home="9001")

    async def scenario():
        wire(ctx, app, adapter)
        for _ in range(100):
            if factory.acked:
                break
            await asyncio.sleep(0.02)
        wire(ctx, app, adapter)  # a reconnect replaces the poller and the listener instead of adding more
        await asyncio.sleep(0.05)
        running = sorted(t.get_name().split(":")[1] for t in ctx.tasks if not t.done())
        for task in ctx.tasks:
            task.cancel()
        return running

    assert asyncio.run(scenario()) == ["ingress", "outbox"]
    assert adapter.sent == [{"chat_id": "9001", "content": "JOB-1 is ready for review, with 2 artifacts.",
                             "reply_to": None}]
    assert factory.acked == [1]
