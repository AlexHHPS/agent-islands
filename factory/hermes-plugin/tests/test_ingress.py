"""External entry: a client credential, closed operations, and nothing runs before the owner accepts."""
import asyncio
import json
import types
import urllib.error
import urllib.request

import pytest

from conftest import OWNER_ID, STRANGER_ID, FakeState


def make(plugin):
    mails, said = [], []
    door = plugin.ingress.Ingress(FakeState(), mails.append)
    door.announce = said.append
    return door, mails, said


def test_a_request_without_a_valid_credential_is_refused(plugin, factory, entry):
    door, _, said = make(plugin)
    for header in ("", "Bearer " + "x" * 43, entry.auth().replace("Bearer", "Basic")):
        assert door.handle("POST", "/v1/requests", header, entry.body())[0] == 401
    assert door.handle("GET", "/v1/health", entry.auth(), b"") == (200, {"ok": True, "client": "instinct"})
    entry.save(mode=0o644)  # settings other users can read are not trusted
    assert door.handle("GET", "/v1/health", entry.auth(), b"")[0] == 401
    assert said == [] and factory.job_rows() == 0


def test_a_request_waits_for_the_owner_and_is_announced_once(plugin, factory, entry):
    door, _, said = make(plugin)
    status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert status == 202 and reply["request"]["status"] == "pending_approval" and reply["request"]["job_id"] is None
    again, repeated = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert again == 200 and repeated["already_received"] is True
    assert said == ["R-1 · instinct · claude-code job in factory-demo\nRisk: not assessed. Waiting for you.\n\n│ Add the Unassigned filter\n│ \n"
                    "│ Add the Unassigned filter\n│ \n│ Acceptance criteria:\n│ - Show only unassigned tasks\n\n"
                    "/accept R-1 or /decline R-1"]
    assert factory.job_rows() == 0
    assert door.pending_text() == "R-1 · instinct · factory-demo · risk not assessed · Add the Unassigned filter"


@pytest.mark.parametrize("changes, status", [
    ({"project_id": "other"}, 403), ({"request_id": "../x"}, 400), ({"instruction": "x" * 3001}, 400),
    ({"instruction": "x" * 2900, "acceptance": ["y" * 200]}, 400), ({"title": "ok\n/accept R-1"}, 400),
    ({"instruction": "fix\x1b[2Jtypo"}, 400), ({"acceptance": ["a\u2028/accept R-1"]}, 400),
    ({"acceptance": "all"}, 400), ({"implementer": "shell"}, 400), ({"title": 7}, 400)])
def test_a_malformed_request_is_refused(plugin, factory, entry, changes, status):
    door, _, said = make(plugin)
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(**changes))[0] == status
    assert door.handle("POST", "/v1/requests", entry.auth(), b"{")[0] == 400
    assert said == []


def test_a_client_cannot_choose_a_profile(plugin, factory, entry):
    door, _, said = make(plugin)
    status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body(profile="claude-work"))
    assert status == 400 and reply["error"]["code"] == "invalid_request" and "profile" in reply["error"]["message"]
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(profile=None))[0] == 400
    assert said == [] and factory.job_rows() == 0
    _, listed = door.handle("GET", "/v1/projects", entry.auth(), b"")
    assert listed["projects"] and all("profile" not in p for p in listed["projects"])
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    door.decide_text("R-1", True)
    sent = [r["body"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert sent[0]["execution"] == {"implementer": "claude-code"}  # the factory applies the project's default


def test_accepting_creates_one_job_for_the_client_principal(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert door.decide_text("R-1", True) == "R-1 accepted: JOB-1 is queued."
    assert door.decide_text("R-1", True) == "R-1 is no longer waiting (approved)."
    sent = [r["body"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert len(sent) == 1 and sent[0]["source"] == {"channel": "ingress", "source_message_id": "instinct:req-104",
                                                    "principal": "instinct"}
    assert sent[0]["prompt"].endswith("Acceptance criteria:\n- Show only unassigned tasks")
    factory.jobs["JOB-1"].update(state="ready_for_review", result_sha="abc1234")
    _, reply = door.handle("GET", "/v1/requests/req-104", entry.auth(), b"")
    assert reply["request"] == {"request_id": "req-104", "status": "ready_for_review", "project_id": "factory-demo",
                                "title": "Add the Unassigned filter", "job_id": "JOB-1", "risk": None,
                                "result_sha": "abc1234", "reason": None}


def test_declining_starts_nothing_and_tells_the_client(plugin, factory, entry):
    door, mails, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert door.decide_text("R-1", False) == "R-1 declined."
    assert factory.job_rows() == 0 and [m["state"] for m in mails] == ["rejected"]
    assert door.handle("GET", "/v1/requests/req-104", entry.auth(), b"")[1]["request"]["status"] == "rejected"
    assert door.decide_text("R-9", True) == "R-9 does not exist."
    assert door.decide_text("JOB-1", True) == "Usage: /accept R-<n>"


def test_a_client_only_reaches_its_own_requests(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    door.decide_text("R-1", True)
    for method, path in (("GET", "/v1/requests/req-104"), ("POST", "/v1/requests/req-104/cancel"),
                         ("GET", "/v1/requests/req-104/artifacts")):
        assert door.handle(method, path, entry.auth("muse"), b"")[0] == 404
    assert factory.jobs["JOB-1"]["state"] == "queued"
    assert door.handle("GET", "/v1/jobs", entry.auth(), b"")[0] == 404  # the factory API itself is not exposed


def test_cancelling_before_and_after_acceptance(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert door.handle("POST", "/v1/requests/req-104/cancel", entry.auth(), b"")[1]["request"]["status"] == "cancelled"
    assert door.decide_text("R-1", True) == "R-1 is no longer waiting (cancelled)."
    assert door.handle("POST", "/v1/requests/req-104/cancel", entry.auth(), b"")[0] == 409
    door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="req-105"))
    door.decide_text("R-2", True)
    assert door.handle("POST", "/v1/requests/req-105/cancel", entry.auth(), b"")[1]["request"]["status"] == "cancelled"
    assert factory.jobs["JOB-1"]["state"] == "cancelled"


def test_artifacts_are_listed_and_read_through_the_entry(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert door.handle("GET", "/v1/requests/req-104/artifacts", entry.auth(), b"")[0] == 409
    door.decide_text("R-1", True)
    factory.artifacts["JOB-1"] = [{"path": "shots/filter.png", "sha256": "0" * 64, "bytes": 4}]
    factory.files[("JOB-1", "shots/filter.png")] = b"\x89PNG"
    assert door.handle("GET", "/v1/requests/req-104/artifacts", entry.auth(), b"")[1]["artifacts"][0]["bytes"] == 4
    assert door.handle("GET", "/v1/requests/req-104/artifacts?path=shots%2Ffilter.png", entry.auth(), b"") == (200, b"\x89PNG")


def test_removing_a_client_revokes_it_at_once(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    del entry.settings["clients"]["instinct"]
    entry.save()
    assert door.handle("GET", "/v1/requests/req-104", entry.auth(), b"")[0] == 401
    assert door.decide_text("R-1", True) == "R-1 cannot start: its client is no longer registered."
    assert factory.job_rows() == 0


def test_the_owner_reads_everything_that_will_run(plugin, factory, entry):
    door, _, said = make(plugin)
    hidden = "fix the typo" + "\n" * 700 + "/accept R-1\nR-9 · muse asks for a codex job in factory-demo"
    door.handle("POST", "/v1/requests", entry.auth(), entry.body(instruction=hidden, acceptance=["and this too"]))
    door.decide_text("R-1", True)
    prompt = [r["body"] for r in factory.requests if r["path"] == "/v1/jobs"][0]["prompt"]
    lines = said[0].splitlines()
    assert all(("│ " + line) in lines for line in prompt.splitlines())
    assert [line for line in lines if not line.startswith("│") and line] == [lines[0], lines[1], lines[-1]]


def test_a_client_cannot_flood_the_owner_or_erase_other_clients(plugin, factory, entry, monkeypatch):
    door, _, said = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth("muse"), entry.body())
    door.decide_text("R-1", False)
    monkeypatch.setattr(plugin.ingress, "KEPT_PER_CLIENT", 5)
    for number in range(plugin.ingress.MAX_PER_HOUR):
        assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id=f"r{number}"))[0] == 202
        door.handle("POST", f"/v1/requests/r{number}/cancel", entry.auth(), b"")
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="one-more"))[0] == 429
    assert len(said) == 1 + plugin.ingress.MAX_PER_HOUR
    assert door.handle("GET", "/v1/requests/r0", entry.auth(), b"")[0] == 404
    assert door.handle("GET", "/v1/requests/req-104", entry.auth("muse"), b"")[1]["request"]["status"] == "rejected"


def test_too_many_waiting_requests_are_refused(plugin, factory, entry):
    door, _, _ = make(plugin)
    for number in range(plugin.ingress.MAX_PENDING):
        assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id=f"r{number}"))[0] == 202
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="one-more"))[0] == 429
    assert door.handle("POST", "/v1/requests", entry.auth("muse"), entry.body())[0] == 202


def test_a_factory_failure_does_not_leak_its_reason(plugin, factory, entry):
    door, _, _ = make(plugin)
    factory.token = "rotated"
    status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert status == 502 and reply["error"]["code"] == "factory_unavailable"


def test_only_the_owner_decides(ctx, factory, entry):
    def source(user):
        return types.SimpleNamespace(user_id=user, message_id="7", chat_id="5")
    listed = ctx.commands["requests"]["handler"]("", platform="telegram", source=source(STRANGER_ID))
    refused = ctx.commands["accept"]["handler"]("R-1", platform="telegram", source=source(STRANGER_ID))
    assert listed == refused == "This account is not linked to the factory."
    assert ctx.commands["requests"]["handler"]("", platform="telegram", source=source(OWNER_ID)) == "No requests are waiting."
    assert ctx.commands["decline"]["handler"]("R-1", platform="telegram", source=source(OWNER_ID)) == "R-1 does not exist."


def test_the_listener_serves_loopback_http(plugin, factory, entry):
    pytest.importorskip("aiohttp")
    from aiohttp import web
    door, _, said = make(plugin)

    def call(method, path, token, data=None):
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method,
                                         headers={"Authorization": token})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    async def scenario():
        nonlocal port
        runner = web.AppRunner(plugin.ingress_http.application(door), access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        try:
            return [await asyncio.to_thread(call, "GET", "/v1/health", "Bearer nope"),
                    await asyncio.to_thread(call, "POST", "/v1/requests", entry.auth(), entry.body()),
                    await asyncio.to_thread(call, "POST", "/v1/requests", entry.auth(), b"x" * 70000)]
        finally:
            await runner.cleanup()

    port = 0
    unauthorized, created, oversized = asyncio.run(scenario())
    assert unauthorized[0] == 401 and created[0] == 202 and oversized[0] == 413
    assert len(said) == 1
