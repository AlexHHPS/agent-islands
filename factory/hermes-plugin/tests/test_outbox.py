"""Outbox: each notification is sent once, acked only after sending, and routed to its origin chat."""
import asyncio
import logging

import pytest

from conftest import FakeState


def note(note_id, job_id="JOB-1", state="ready_for_review", artifacts=3, channel="local"):
    return {"id": note_id, "job_id": job_id, "state": state, "channel": channel, "source_message_id": "m",
            "artifact_count": artifacts, "created_at": "2026-12-13T00:00:00Z"}


class Sender:
    def __init__(self, ok=True):
        self.sent, self.ok = [], ok

    async def __call__(self, chat_id, text):
        self.sent.append((chat_id, text))
        return self.ok


def make(plugin, state=None, ok=True, home="9001"):
    sender = Sender(ok)
    return plugin.outbox.Outbox(state or FakeState(), sender, lambda: home), sender


def test_ready_for_review_is_delivered_once_and_acked(plugin, factory):
    factory.notifications = [note(1), note(2, job_id="JOB-2", state="failed", artifacts=1)]
    box, sender = make(plugin)
    assert asyncio.run(box.deliver_once()) == 2
    assert sender.sent == [("9001", "JOB-1 is ready for review, with 3 artifacts."),
                           ("9001", "JOB-2 is failed, with 1 artifact.")]
    assert factory.acked == [1, 2]
    assert asyncio.run(box.deliver_once()) == 0
    assert len(sender.sent) == 2


def test_failed_ack_is_retried_without_sending_again(plugin, factory):
    factory.notifications = [note(1)]
    factory.fail_ack_once = True
    box, sender = make(plugin)
    try:
        asyncio.run(box.deliver_once())
    except plugin.client.FactoryError as exc:
        assert exc.status == 500
    assert factory.acked == [] and len(sender.sent) == 1
    asyncio.run(box.deliver_once())
    assert factory.acked == [1] and len(sender.sent) == 1


def test_failed_send_is_not_acked(plugin, factory):
    factory.notifications = [note(1)]
    box, sender = make(plugin, ok=False)
    assert asyncio.run(box.deliver_once()) == 0
    assert factory.acked == [] and len(sender.sent) == 1


def test_delivered_state_survives_a_restart(plugin, factory):
    state = FakeState()
    factory.notifications = [note(1)]
    first, _ = make(plugin, state)
    asyncio.run(first.deliver_once())
    factory.acked.clear()  # the factory lost the ack: the id must not be sent again by a new poller
    second, sender = make(plugin, state)
    asyncio.run(second.deliver_once())
    assert sender.sent == []


def test_telegram_job_goes_back_to_its_chat(plugin, factory):
    state = FakeState()
    plugin.outbox.Origins(state).remember("JOB-7", "5005")
    factory.notifications = [note(1, job_id="JOB-7", channel="telegram")]
    box, sender = make(plugin, state)
    asyncio.run(box.deliver_once())
    assert sender.sent[0][0] == "5005"


def test_without_destination_nothing_is_sent_or_acked(plugin, factory):
    factory.notifications = [note(1)]
    box, sender = make(plugin, home=None)
    assert asyncio.run(box.deliver_once()) == 0
    assert sender.sent == [] and factory.acked == []


def test_message_has_no_code_or_paths(plugin):
    text = plugin.outbox.notification_text({**note(1), "diff": "print('x')", "log": "/tmp/x.log"})
    assert text == "JOB-1 is ready for review, with 3 artifacts."


def test_delivery_records_the_platform_message_id_and_no_text(plugin, factory):
    state = FakeState()
    factory.notifications = [note(1), note(2, job_id="JOB-2")]
    box, sender = make(plugin, state, ok="4321")
    asyncio.run(box.deliver_once())
    assert state.get("deliveries") == [
        {"notification_id": 1, "job_id": "JOB-1", "state": "ready_for_review", "message_id": "4321"},
        {"notification_id": 2, "job_id": "JOB-2", "state": "ready_for_review", "message_id": "4321"}]


def test_poller_survives_an_unexpected_error_and_logs_no_text(plugin, factory, caplog):
    caplog.set_level(logging.WARNING)
    factory.notifications = [note(1)]
    calls = []

    async def send(chat_id, text):
        calls.append(text)
        if len(calls) == 1:
            raise RuntimeError(f"adapter broke while sending {text}")
        return True

    async def scenario():
        task = asyncio.ensure_future(plugin.outbox.Outbox(FakeState(), send, lambda: "9001").run(0.01))
        for _ in range(200):
            if factory.acked:
                break
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert len(calls) == 2 and factory.acked == [1]
    assert "RuntimeError" in caplog.text and "ready for review" not in caplog.text
    assert factory.token not in caplog.text
