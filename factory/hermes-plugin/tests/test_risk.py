"""Jev's level decides: low and medium run, major runs and tells the owner, anything else waits."""
import asyncio
import types

import pytest

from conftest import FakeState
from test_ingress import make


@pytest.fixture
def jev(entry, tmp_path, monkeypatch, plugin):
    server = entry.with_jev(tmp_path, monkeypatch, plugin)
    yield entry.jev
    server.shutdown()
    server.server_close()


@pytest.mark.parametrize("level", ["low", "medium"])
def test_low_and_medium_run_without_asking_or_telling_the_owner(plugin, factory, entry, jev, level):
    jev["level"] = level
    door, _, said = make(plugin)
    status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert status == 202 and reply["request"]["job_id"] == "JOB-1" and reply["request"]["risk"] == level
    assert said == [] and factory.job_rows() == 1
    sent = jev["calls"][0]
    assert sent["authorization"] == "Bearer typesafe-key-for-tests" and sent["body"]["model"] == "jev-1.13.0"
    assert set(sent["body"]["state"]) == {"client", "project_id", "implementer", "title", "prompt"}
    assert list(sent["body"]["questions"]["risk"]["criteria"]) == ["low", "medium", "major", "critical"]


def test_major_runs_and_the_owner_is_told(plugin, factory, entry, jev):
    jev["level"] = "major"
    door, _, said = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert factory.job_rows() == 1 and len(said) == 1
    assert said[0].splitlines()[1] == "Risk: major. Started as JOB-1; /cancel JOB-1 stops it."
    assert "/accept" not in said[0]


def test_critical_waits_for_the_owner(plugin, factory, entry, jev):
    jev["level"] = "critical"
    door, _, said = make(plugin)
    _, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert reply["request"]["status"] == "pending_approval" and reply["request"]["risk"] == "critical"
    assert factory.job_rows() == 0 and said[0].splitlines()[1] == "Risk: critical. Waiting for you."
    assert door.decide_text("R-1", True) == "R-1 accepted: JOB-1 is queued."


@pytest.mark.parametrize("changes", [{"confidence": 0.3}, {"level": "harmless"}, {"status": 500},
                                     {"confidence": True}, {"confidence": 7}])
def test_without_a_confident_answer_the_request_waits(plugin, factory, entry, jev, changes):
    jev.update(changes)
    door, _, said = make(plugin)
    _, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert reply["request"]["status"] == "pending_approval" and reply["request"]["risk"] is None
    assert factory.job_rows() == 0 and "Risk: not assessed. Waiting for you." in said[0]


def test_a_missing_key_or_a_factory_failure_also_waits(plugin, factory, entry, jev):
    door, _, said = make(plugin)
    factory.redirect_paths.add("/v1/jobs")  # assessed as low, but the factory cannot start it
    _, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert reply["request"]["status"] == "pending_approval" and "Risk: low. Waiting for you." in said[0]
    entry.settings["risk"]["key_file"] = "/nonexistent/jev-key"
    entry.save()
    _, second = door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="req-105"))
    assert second["request"]["risk"] is None and len(said) == 2 and len(jev["calls"]) == 1


async def _ok(chat_id, text):
    return True


def test_only_major_and_critical_jobs_reach_the_owners_chat(plugin, factory, entry, jev, monkeypatch):
    state = FakeState()
    door = plugin.ingress.Ingress(state, lambda item: None)
    door.announce = lambda text: None
    for request_id, level in (("quiet", "medium"), ("loud", "major")):
        jev["level"] = level
        door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id=request_id))
    factory.notifications = [
        {"id": n, "job_id": f"JOB-{n}", "state": "ready_for_review", "channel": "ingress",
         "source_message_id": f"instinct:{request_id}", "artifact_count": 1, "created_at": "t"}
        for n, request_id in ((1, "quiet"), (2, "loud"))]
    sent = []

    async def send(chat_id, text):
        sent.append(text)
        return True
    box = plugin.outbox.Outbox(state, send, lambda: "9001")
    assert asyncio.run(box.deliver_once()) == 1
    assert sent == ["JOB-2 is ready for review, with 1 artifact."] and factory.acked == [1, 2]
    assert [item["job_id"] for item in plugin.mailer.Queue(state).items()] == ["JOB-1", "JOB-2"]


def test_the_owner_decides_from_any_linked_channel(ctx, factory, entry, hermes):
    accept = ctx.commands["accept"]["handler"]
    ctx.settings["identity_links"]["whatsapp:34600111222"] = "owner"
    sender = types.SimpleNamespace(user_id="34600111222", message_id="1", chat_id="c")
    assert accept("R-9", platform="whatsapp", source=sender) == "This account is not linked to the factory."
    hermes.gates["WHATSAPP_ALLOWED_USERS"] = "34600111222"
    assert accept("R-9", platform="whatsapp", source=sender) == "R-9 does not exist."
    stranger = types.SimpleNamespace(user_id="34699999999", message_id="1", chat_id="c")
    assert accept("R-9", platform="whatsapp", source=stranger) == "This account is not linked to the factory."
    hermes.vars = {"HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_CHAT_ID": "local-ab12",
                   "HERMES_SESSION_KEY": "agent:main:local:dm:local-ab12"}
    assert accept("R-9", platform="local", source=None) == "R-9 does not exist."
    local = types.SimpleNamespace(user_id=None, message_id=None, chat_id="local-ab12")
    assert accept("R-9", platform="local", source=local) == "R-9 does not exist."
    hermes.vars = {"HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_CHAT_ID": "local-ab12",
                   "HERMES_SESSION_KEY": "agent:main:detached:xyz"}
    assert accept("R-9", platform="local", source=local) == "This account is not linked to the factory."
    hermes.vars = {"HERMES_CRON_SESSION": "1"}
    assert accept("R-9", platform="cli", source=None) == "This account is not linked to the factory."
