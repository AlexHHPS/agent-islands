"""External entry: a client credential, closed operations, and nothing runs before the owner accepts."""
import asyncio
import json
import time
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
    assert listed["projects"] == [{"id": "factory-demo", "name": "factory-demo",
                                   "harnesses": ["claude-code", "codex", "pi", "vibe", "hermes"],
                                   "implementer": "claude-code",
                                   "implementers": ["claude-code", "codex", "vibe"]}]  # no profile names
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(choose_profile=True, profile="claude-work"))[0] == 400
    assert plugin.ingress_config.load().client("instinct").choose_profile is False  # only ingress.json sets it
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    door.decide_text("R-1", True)
    sent = [r["body"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert sent[0]["execution"] == {"implementer": "claude-code"}  # the factory applies the project's default


def test_a_client_the_owner_allowed_chooses_a_profile(plugin, factory, entry):
    door, _, said = make(plugin)
    entry.settings["clients"]["instinct"]["choose_profile"] = True
    entry.save()
    factory.allowed_profiles = ["claude-work", "codex-work"]
    _, listed = door.handle("GET", "/v1/projects", entry.auth(), b"")
    assert listed["projects"][0]["implementers"] == ["claude-code", "codex", "vibe"]
    assert listed["projects"][0]["profile"] == "claude-work"
    assert listed["projects"][0]["profiles"] == [{"id": "claude-work", "name": "Work", "harness": "claude-code"},
                                                 {"id": "codex-work", "name": "Codex work", "harness": "codex"}]
    assert "profiles" not in door.handle("GET", "/v1/projects", entry.auth("muse"), b"")[1]["projects"][0]
    assert door.handle("POST", "/v1/requests", entry.auth("muse"), entry.body(profile="claude-work"))[0] == 400
    for refused in ({"profile": "Not An Id"}, {"profile": 7}, {"profile": "codex-work"}, {"profile": "claude-gone"},
                    {"profile": "claude-work", "implementer": "vibe"}):
        status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body(**refused))
        assert status == 400 and reply["error"]["code"] == "invalid_request" and "profile" in reply["error"]["message"]
    factory.allowed_profiles = ["codex-work"]  # the project's allow-list still decides
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(profile="claude-work"))[0] == 400
    assert said == [] and factory.job_rows() == 0
    factory.allowed_profiles = None
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(profile="claude-work"))[0] == 202
    assert said[0].splitlines()[0] == "R-1 · instinct · claude-code job in factory-demo · profile claude-work"
    assert door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="req-105", profile=None))[0] == 202
    assert door.decide_text("R-1", True) == "R-1 accepted: JOB-1 is queued."
    door.decide_text("R-2", True)
    sent = [r["body"]["execution"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert sent == [{"implementer": "claude-code", "profile": "claude-work"}, {"implementer": "claude-code"}]
    door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="req-106", profile="claude-work"))
    del entry.settings["clients"]["instinct"]["choose_profile"]  # taken back while the request waits
    entry.save()
    assert door.decide_text("R-3", True) == "R-3 cannot start: its client may no longer choose a profile."
    assert factory.job_rows() == 2


def test_a_request_without_an_implementer_runs_on_the_projects_own(plugin, factory, entry):
    door, _, _ = make(plugin)
    factory.implementer = "codex"
    status, _ = door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert status == 202
    door.decide_text("R-1", True)
    created = [r["body"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert created[-1]["execution"] == {"implementer": "codex"}


def test_a_profile_the_factory_refuses_at_start_leaves_the_request_waiting(plugin, factory, entry, tmp_path, monkeypatch):
    door, _, _ = make(plugin)
    entry.settings["clients"]["instinct"]["choose_profile"] = True
    entry.with_jev(tmp_path, monkeypatch, plugin)
    refusal = (400, {"error": {"code": "invalid_request", "message": "The project does not allow the claude-work profile."}}, {})
    monkeypatch.setattr(factory, "_create", lambda body: refusal)
    status, reply = door.handle("POST", "/v1/requests", entry.auth(), entry.body(profile="claude-work"))
    assert status == 202 and reply["request"]["status"] == "pending_approval" and factory.job_rows() == 0


def test_the_owner_sets_who_may_choose_a_profile(plugin, entry, monkeypatch, capsys):
    import importlib.util
    spec = importlib.util.spec_from_file_location("ingress_admin_under_test", plugin.__path__[0] + "/ingress_admin.py")
    admin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(admin)
    monkeypatch.setattr(admin, "HOME", entry.file.parent)
    chooses = lambda name: plugin.ingress_config.load().client(name).choose_profile
    assert admin.main(["add", "fresh", "--project", "factory-demo"]) == 0 and chooses("fresh") is False
    assert admin.main(["profiles", "fresh"]) == 0 and chooses("fresh") is True and chooses("instinct") is False
    assert admin.main(["list"]) == 0 and "fresh\tprojects=factory-demo\temail=-\tprofile=its choice" in capsys.readouterr().out
    assert admin.main(["profiles", "fresh", "--off"]) == 0 and chooses("fresh") is False
    assert admin.main(["profiles", "nobody"]) == 2
    assert admin.main(["add", "other", "--project", "factory-demo", "--choose-profile"]) == 0 and chooses("other") is True
    assert entry.file.stat().st_mode & 0o777 == 0o600


def test_accepting_creates_one_job_for_the_client_principal(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    assert door.decide_text("R-1", True) == "R-1 accepted: JOB-1 is queued."
    assert door.decide_text("R-1", True) == "R-1 is no longer waiting (approved)."
    sent = [r["body"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert len(sent) == 1 and sent[0]["source"] == {"channel": "ingress", "source_message_id": "instinct:req-104",
                                                    "principal": "instinct"}
    assert sent[0]["prompt"].endswith("Acceptance criteria:\n- Show only unassigned tasks")
    factory.jobs["JOB-1"].update(state="ready_for_review", result_sha="abc1234", changed=True, review="accepted")
    _, reply = door.handle("GET", "/v1/requests/req-104", entry.auth(), b"")
    assert reply["request"] == {"request_id": "req-104", "status": "ready_for_review", "project_id": "factory-demo",
                                "title": "Add the Unassigned filter", "job_id": "JOB-1", "risk": None,
                                "result_sha": "abc1234", "reason": None, "changed": True, "review": "accepted"}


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


def test_a_request_continues_an_earlier_result(plugin, factory, entry):
    door, _, said = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())

    def more(who="instinct", **changes):
        fields = {"request_id": "req-105", "continues": "req-104", **changes}
        return door.handle("POST", "/v1/requests", entry.auth(who), entry.body(**fields))

    assert more()[0] == 409  # nothing ran yet
    door.decide_text("R-1", True)
    assert more()[1]["error"]["code"] == "not_ready"
    factory.jobs["JOB-1"].update(state="ready_for_review", result_sha="a" * 40)
    assert more(continues="req-999")[0] == 404 and more(continues="../x")[0] == 400 and more(continues=7)[0] == 400
    assert more(who="muse")[0] == 404  # another client's result cannot be built on
    status, reply = more()
    assert status == 202 and reply["request"]["continues"] == "req-104"
    assert said[-1].startswith("R-2 · instinct · claude-code job in factory-demo · continues req-104\n")
    door.decide_text("R-2", True)
    started = [r["body"]["base_commit"] for r in factory.requests if r["method"] == "POST" and r["path"] == "/v1/jobs"]
    assert started == [None, "a" * 40]


def test_a_client_lists_its_requests_and_reads_the_capacity(plugin, factory, entry):
    door, _, _ = make(plugin)
    door.handle("POST", "/v1/requests", entry.auth(), entry.body())
    door.handle("POST", "/v1/requests", entry.auth(), entry.body(request_id="req-105"))
    door.handle("POST", "/v1/requests", entry.auth("muse"), entry.body(request_id="m-1"))
    door.decide_text("R-1", True)
    listed = door.handle("GET", "/v1/requests", entry.auth(), b"")[1]["requests"]
    assert [(r["request_id"], r["status"], r["job_id"]) for r in listed] == [
        ("req-105", "pending_approval", None), ("req-104", "queued", "JOB-1")]
    assert listed[0]["created_at"] and "continues" not in listed[0]
    factory.usage = [{"harness": "codex", "profile": "codex-work", "left_percent": 12, "resets_at": "2026-12-20T08:00:00.000Z"},
                     {"harness": "codex", "profile": "codex-personal", "left_percent": 80, "resets_at": None,
                      "windows": [{"window": "5h", "left_percent": 95, "resets_at": None, "secret": "x"},
                                  {"window": "week", "left_percent": 80, "resets_at": None}], "as_of": "2026-12-15T10:00:00.000Z"},
                     {"harness": "codex", "profile": None, "left_percent": None, "resets_at": None}]
    status, capacity = door.handle("GET", "/v1/capacity", entry.auth(), b"")
    assert status == 200 and capacity["jobs"] == {"active": 0, "queued": 1}
    assert capacity["implementers"]["codex"] == {
        "state": "available", "usage_reported": True, "left_percent": 80, "resets_at": None, "as_of": "2026-12-15T10:00:00.000Z",
        "windows": [{"window": "5h", "left_percent": 95, "resets_at": None}, {"window": "week", "left_percent": 80, "resets_at": None}]}
    assert capacity["implementers"]["hermes"] == {"state": "missing", "usage_reported": False, "left_percent": None,
                                                  "resets_at": None, "windows": [], "as_of": None}
    assert "codex-work" not in json.dumps(capacity)  # no client learns which accounts exist
    assert door.handle("GET", "/v1/capacity", "", b"")[0] == 401


def test_a_waiting_read_returns_when_the_request_changes(plugin, factory, entry, monkeypatch):
    pytest.importorskip("aiohttp")
    from aiohttp import web
    monkeypatch.setattr(plugin.ingress_http, "WAIT_POLL_S", 0.05)
    door, _, _ = make(plugin)

    def call(path):
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Authorization": entry.auth()})
        started = time.monotonic()
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.loads(response.read()), time.monotonic() - started

    async def scenario():
        nonlocal port
        runner = web.AppRunner(plugin.ingress_http.application(door), access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        try:
            door.handle("POST", "/v1/requests", entry.auth(), entry.body())
            known = (await asyncio.to_thread(call, "/v1/requests"))[0]["etag"]
            one = asyncio.create_task(asyncio.to_thread(call, "/v1/requests/req-104?wait=8&status=pending_approval"))
            every = asyncio.create_task(asyncio.to_thread(call, f"/v1/requests?wait=8&etag={known}"))
            await asyncio.sleep(0.4)
            assert not one.done() and not every.done()
            door.decide_text("R-1", True)
            return [await one, await every,
                    await asyncio.to_thread(call, "/v1/requests/req-104?wait=8&status=running"),  # already differs
                    await asyncio.to_thread(call, "/v1/requests/req-104?wait=0.3&status=queued"),  # gives up
                    await asyncio.to_thread(call, "/v1/requests/req-104?wait=nan&status=queued")]
        finally:
            await runner.cleanup()

    port = 0
    one, every, differs, gave_up, invalid = asyncio.run(scenario())
    assert one[0]["request"]["status"] == "queued" and 0.3 < one[1] < 5
    assert every[0]["requests"][0]["status"] == "queued" and every[1] < 5
    assert differs[1] < 1 and gave_up[0]["request"]["status"] == "queued" and 0.25 < gave_up[1] < 3
    assert invalid[1] < 1
    assert plugin.ingress.wait_seconds("/v1/requests?wait=9999") == plugin.ingress.MAX_WAIT_S
    assert not plugin.ingress.held("POST", "/v1/requests?etag=x", 200, {"etag": "x"})
