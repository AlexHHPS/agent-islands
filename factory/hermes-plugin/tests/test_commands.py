"""Deterministic slash commands with fake Telegram/CLI callers."""
from types import SimpleNamespace

from conftest import OWNER_ID, STRANGER_ID


def telegram_source(user_id: str, chat_id: str = "", message_id: str = "7"):
    return SimpleNamespace(user_id=user_id, chat_id=chat_id or user_id, message_id=message_id)


def run(ctx, name: str, raw_args: str = "", platform: str = "telegram", source=None):
    return ctx.commands[name]["handler"](raw_args, platform=platform, source=source)


def seed_job(factory, state="ready_for_review", implementer="codex", artifacts=2):
    factory.jobs["JOB-1"] = {"id": "JOB-1", "state": state, "implementer": implementer}
    factory.artifacts["JOB-1"] = [{"path": f"a{i}.txt", "sha256": "0" * 64, "bytes": 1} for i in range(artifacts)]


def test_registers_its_commands_without_shadowing_builtin_status_or_approve(ctx):
    assert set(ctx.commands) == {"jobs", "cancel", "artifacts", "requests", "accept", "decline"}


def test_owner_lists_jobs_from_telegram(ctx, factory):
    seed_job(factory)
    assert run(ctx, "jobs", source=telegram_source(OWNER_ID)) == "JOB-1 · ready for review · codex"
    assert factory.requests[-1]["path"] == "/v1/jobs"


def test_local_cli_session_is_the_owner(ctx, factory):
    seed_job(factory, artifacts=1)
    assert run(ctx, "artifacts", "JOB-1", platform="cli") == "JOB-1 has 1 artifact."


def test_unlinked_telegram_user_is_refused_without_any_request(ctx, factory):
    seed_job(factory)
    for name, args in (("jobs", ""), ("cancel", "JOB-1"), ("artifacts", "JOB-1")):
        assert run(ctx, name, args, source=telegram_source(STRANGER_ID)) == "This account is not linked to the factory."
    assert factory.requests == []
    assert factory.jobs["JOB-1"]["state"] == "ready_for_review"


def test_linked_but_not_allowlisted_user_is_refused(ctx, factory, hermes):
    hermes.gates["TELEGRAM_ALLOWED_USERS"] = STRANGER_ID
    assert run(ctx, "jobs", source=telegram_source(OWNER_ID)) == "This account is not linked to the factory."
    assert factory.requests == []


def test_wildcard_allowlist_does_not_link_anyone(ctx, factory, hermes):
    hermes.gates["TELEGRAM_ALLOWED_USERS"] = "*"
    assert run(ctx, "jobs", source=telegram_source(OWNER_ID)) == "This account is not linked to the factory."


def test_owner_id_typed_in_message_text_is_ignored(ctx, factory):
    seed_job(factory)
    reply = run(ctx, "cancel", f"JOB-1 {OWNER_ID}", source=telegram_source(STRANGER_ID))
    assert reply == "This account is not linked to the factory."
    assert factory.requests == []


def test_gateway_command_without_source_fails_closed(ctx, factory):
    assert run(ctx, "jobs", platform="telegram", source=None) == "This account is not linked to the factory."
    assert factory.requests == []


def test_other_platforms_are_refused(ctx, factory):
    assert run(ctx, "jobs", platform="discord", source=telegram_source(OWNER_ID)) == \
        "This account is not linked to the factory."


def test_cancel_reports_the_state_the_factory_returned(ctx, factory):
    seed_job(factory, state="implementing")
    assert run(ctx, "cancel", "JOB-1", source=telegram_source(OWNER_ID)) == "JOB-1 is now cancelled."
    assert factory.requests[-1]["method"] == "POST"


def test_bad_job_argument_gets_usage_and_no_request(ctx, factory):
    assert run(ctx, "cancel", "../../v1/projects", source=telegram_source(OWNER_ID)) == "Usage: /cancel JOB-<n>"
    assert factory.requests == []


def test_factory_down_is_reported_plainly(ctx, factory, monkeypatch):
    monkeypatch.setenv("AI_FACTORY_URL", "http://127.0.0.1:9")
    assert run(ctx, "jobs", platform="cli") == "The factory is not reachable."
