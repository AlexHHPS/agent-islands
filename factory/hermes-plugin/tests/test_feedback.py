"""feedback_start and feedback_status: a session opened on the owner's Mac, and the job its notes become."""
import json

from conftest import OWNER_ID, PEER

START = {"project_id": "factory-demo", "platform": "ios", "device": "iPhone 17", "app": "com.example.trips"}


def call(ctx, name, args=None):
    return json.loads(ctx.tools[name]["handler"](args or {}, task_id="t1"))


def test_a_trusted_peer_opens_a_session_as_its_principal(ctx, factory, hermes):
    ctx.settings["identity_links"] = {f"a2a:{PEER}": "muse"}
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    result = call(ctx, "feedback_start", {**START, "principal": "mallory", "url": "  "})
    request = factory.requests[-1]
    assert (request["method"], request["path"]) == ("POST", "/v1/feedback-sessions")
    assert request["body"] == {**START, "source": {"channel": "a2a", "source_message_id": "ctx-9:msg-1", "principal": "muse"}}
    assert result["session"]["state"] == "open" and result["session"]["job_id"] is None
    assert "feedback_status" in result["message"]


def test_the_session_reports_the_job_and_remembers_the_telegram_chat(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="42", chat_id="5005")
    session_id = call(ctx, "feedback_start", {"project_id": "factory-demo", "platform": "web",
                                              "url": "https://trips.example/app"})["session"]["id"]
    assert factory.requests[-1]["body"]["source"] == {"channel": "telegram", "source_message_id": "5005:42",
                                                      "principal": "owner"}
    assert call(ctx, "feedback_status", {"session_id": session_id})["session"]["state"] == "open"
    assert ctx.state.get("origins") is None
    factory.feedback_sessions[session_id].update(state="sent", job_id="JOB-7")
    assert call(ctx, "feedback_status", {"session_id": session_id})["session"] == {
        "id": session_id, "project_id": "factory-demo", "platform": "web", "state": "sent", "job_id": "JOB-7"}
    assert ctx.state.get("origins") == {"JOB-7": "5005"}  # the result is announced where the session was asked for


def test_what_cannot_open_a_session_never_reaches_the_app(ctx, factory, hermes):
    hermes.cli_turn()
    for args, message in (({"platform": "ios"}, "project_id is required."),
                          ({"project_id": "factory-demo", "platform": "tv"}, "platform must be one of web, ios, android."),
                          ({"project_id": "factory-demo", "platform": "web"},
                           "A web feedback session needs the url of the page to open.")):
        assert call(ctx, "feedback_start", args)["error"] == {"code": "bad_request", "message": message}
    assert call(ctx, "feedback_status", {"session_id": "../jobs"})["error"]["code"] == "bad_request"
    assert factory.requests == []
    assert call(ctx, "feedback_status", {"session_id": "00000000-0000-4000-8000-000000000009"})["error"]["code"] == "not_found"


def test_a_closed_app_is_said_plainly(ctx, factory, hermes):
    hermes.cli_turn()
    factory.app_open = False
    assert call(ctx, "feedback_start", START)["error"] == {"code": "app_unavailable",
                                                          "message": "Agent Islands is not open on this Mac."}


def test_the_caller_can_say_who_makes_the_changes(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="43", chat_id="5005")
    call(ctx, "feedback_start", {**START, "implementer": "codex", "profile": "codex-personal"})
    assert factory.requests[-1]["body"]["execution"] == {"implementer": "codex", "profile": "codex-personal"}
    call(ctx, "feedback_start", {**START, "device": "iPhone 16"})
    assert "execution" not in factory.requests[-1]["body"]
    assert call(ctx, "feedback_start", {**START, "implementer": "copilot"})["error"]["code"] == "bad_request"
    assert call(ctx, "feedback_start", {**START, "profile": "../x"})["error"]["code"] == "bad_request"
