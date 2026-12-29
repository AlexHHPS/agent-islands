"""Model-facing tools: identity from the session, idempotency key format, implementer choice."""
import json

from conftest import OWNER_ID, STRANGER_ID

CREATE = {"project_id": "factory-demo", "title": "Add sum", "prompt": "Add sum(a, b) with a test"}


def call(ctx, name, args=None):
    return json.loads(ctx.tools[name]["handler"](args or {}, task_id="t1"))


def test_registers_its_tools_in_one_toolset(ctx):
    assert set(ctx.tools) == {"project_list", "job_create", "job_get", "job_cancel", "artifact_list",
                              "job_list", "job_report", "capacity", "feedback_start", "feedback_status"}
    assert {t["toolset"] for t in ctx.tools.values()} == {"agent_islands_factory"}


def test_telegram_job_create_uses_sender_identity_and_message_key(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="42", chat_id="5005")
    result = call(ctx, "job_create", {**CREATE, "principal": "mallory"})
    body = factory.requests[-1]["body"]
    assert result["job"]["id"] == "JOB-1"
    assert body["idempotency_key"] == "telegram:5005:42"  # F3: message ids are unique per chat only
    assert body["source"] == {"channel": "telegram", "source_message_id": "5005:42", "principal": "owner"}
    assert body["execution"] == {}
    assert body["base_commit"] is None
    assert ctx.state.get("origins") == {"JOB-1": "5005"}


def test_same_message_twice_is_one_job(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="43", chat_id="5005")
    first, second = call(ctx, "job_create", CREATE), call(ctx, "job_create", CREATE)
    assert first["job"]["id"] == second["job"]["id"]
    assert factory.job_rows() == 1


def test_codex_implementer_is_sent(ctx, factory, hermes):
    hermes.cli_turn()
    result = call(ctx, "job_create", {**CREATE, "implementer": "codex"})
    assert result["job"]["implementer"] == "codex"
    assert factory.requests[-1]["body"]["execution"] == {"implementer": "codex"}


def test_vibe_and_hermes_implementers_are_offered_and_sent(ctx, factory, hermes):
    hermes.cli_turn()
    offered = ctx.tools["job_create"]["schema"]["parameters"]["properties"]["implementer"]["enum"]
    assert offered == ["claude-code", "codex", "pi", "vibe", "hermes", "perplexity"]
    for number, implementer in enumerate(("vibe", "hermes", "perplexity")):
        result = call(ctx, "job_create", {**CREATE, "title": f"Add sum {number}", "implementer": implementer})
        assert result["job"]["implementer"] == implementer
        assert factory.requests[-1]["body"]["execution"] == {"implementer": implementer}
    refused = call(ctx, "job_create", {**CREATE, "implementer": "bash"})
    assert refused["error"]["message"] == "implementer must be one of claude-code, codex, pi, vibe, hermes, perplexity."


def test_cli_key_is_local_and_distinct_per_request(ctx, factory, hermes):
    hermes.cli_turn("sess-9")
    call(ctx, "job_create", CREATE)
    call(ctx, "job_create", {**CREATE, "title": "Add mul"})
    keys = [r["body"]["idempotency_key"] for r in factory.requests]
    assert all(k.startswith("local:sess-9-") for k in keys) and keys[0] != keys[1]
    assert factory.requests[0]["body"]["source"]["principal"] == "owner"


def test_job_create_schema_offers_an_optional_profile(ctx):
    parameters = ctx.tools["job_create"]["schema"]["parameters"]
    assert parameters["properties"]["profile"]["type"] == "string" and "profile" not in parameters["required"]
    assert "Omit for the project's default" in parameters["properties"]["profile"]["description"]


def test_a_chosen_profile_is_sent_and_an_omitted_one_is_not(ctx, factory, hermes):
    hermes.cli_turn(session_id="sess-9")
    result = call(ctx, "job_create", {**CREATE, "profile": "claude-work"})
    assert result["job"]["profile"] == "claude-work"
    assert factory.requests[-1]["body"]["execution"] == {"profile": "claude-work"}
    call(ctx, "job_create", {**CREATE, "title": "Add mul"})
    assert factory.requests[-1]["body"]["execution"] == {}
    assert factory.job_rows() == 2


def test_a_malformed_profile_is_rejected_without_request(ctx, factory, hermes):
    hermes.cli_turn()
    for profile in ("Claude Work", "../x", 7):
        assert call(ctx, "job_create", {**CREATE, "profile": profile})["error"]["code"] == "bad_request"
    assert factory.requests == []


def test_project_list_shows_the_default_profile_and_those_available(ctx, factory, hermes):
    hermes.cli_turn()
    project = call(ctx, "project_list")["projects"][0]
    assert project["profile"] == "claude-work"
    assert [p["id"] for p in project["profiles"]] == ["claude-work", "codex-work"]


def test_unknown_implementer_is_rejected_without_request(ctx, factory, hermes):
    hermes.cli_turn()
    assert call(ctx, "job_create", {**CREATE, "implementer": "bash"})["error"]["code"] == "bad_request"
    assert factory.requests == []


def test_unlinked_sender_cannot_use_any_tool(ctx, factory, hermes):
    hermes.telegram_turn(STRANGER_ID, message_id="44", chat_id=STRANGER_ID)
    for name, args in (("project_list", {}), ("job_create", CREATE), ("job_get", {"job_id": "JOB-1"}),
                       ("job_cancel", {"job_id": "JOB-1"}), ("artifact_list", {"job_id": "JOB-1"}),
                       ("job_list", {}), ("job_report", {"job_id": "JOB-1"}), ("capacity", {})):
        assert call(ctx, name, args)["error"]["code"] == "not_linked"
    assert factory.requests == []


def test_cron_turns_are_not_the_owner(ctx, factory, hermes):
    hermes.vars = {"HERMES_CRON_SESSION": "1"}
    assert call(ctx, "project_list")["error"]["code"] == "not_linked"


def test_factory_errors_are_returned_as_tool_errors(ctx, factory, hermes):
    hermes.cli_turn()
    assert call(ctx, "job_create", {**CREATE, "project_id": "nope"})["error"] == {
        "code": "unknown_project", "message": "Unknown project."}
    assert call(ctx, "job_get", {"job_id": "JOB-99"})["error"]["code"] == "not_found"
    assert call(ctx, "job_get", {"job_id": "JOB-1/../../x"})["error"]["code"] == "bad_request"


def test_read_tools_return_factory_data(ctx, factory, hermes):
    hermes.cli_turn()
    call(ctx, "job_create", CREATE)
    factory.artifacts["JOB-1"] = [{"path": "manifest.json", "sha256": "a" * 64, "bytes": 10}]
    assert call(ctx, "project_list")["projects"][0]["id"] == "factory-demo"
    assert call(ctx, "job_get", {"job_id": "JOB-1"})["job"]["state"] == "queued"
    assert call(ctx, "artifact_list", {"job_id": "JOB-1"})["artifacts"][0]["path"] == "manifest.json"
    assert call(ctx, "job_cancel", {"job_id": "JOB-1"})["job"]["state"] == "cancelled"


def test_same_message_id_in_two_chats_is_two_jobs(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="7", chat_id="5005")
    first = call(ctx, "job_create", CREATE)
    hermes.telegram_turn(OWNER_ID, message_id="7", chat_id="6006")
    second = call(ctx, "job_create", CREATE)
    assert first["job"]["id"] != second["job"]["id"] and factory.job_rows() == 2
    assert "already_created" not in second


def test_a_repeated_message_says_it_already_created_that_job(ctx, factory, hermes):
    hermes.telegram_turn(OWNER_ID, message_id="45", chat_id="5005")
    first = call(ctx, "job_create", CREATE)
    second = call(ctx, "job_create", {**CREATE, "title": "Add mul"})
    assert set(first) == {"job"}
    assert second["already_created"] is True and second["job"]["id"] == first["job"]["id"]
    assert second["message"] == "This message already created JOB-1; another job needs a new message."
    assert factory.job_rows() == 1


def test_cancel_waits_longer_than_other_requests(ctx, factory, hermes, plugin, monkeypatch):
    monkeypatch.setattr(plugin.client, "TIMEOUT_S", 0.2)
    hermes.cli_turn()
    call(ctx, "job_create", CREATE)
    factory.delays = {"/v1/jobs/JOB-1": 0.6, "/v1/jobs/JOB-1/cancel": 0.6}
    assert call(ctx, "job_get", {"job_id": "JOB-1"})["error"]["code"] == "factory_unreachable"
    assert call(ctx, "job_cancel", {"job_id": "JOB-1"})["job"]["state"] == "cancelled"
