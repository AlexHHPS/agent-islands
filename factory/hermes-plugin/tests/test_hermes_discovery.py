"""The plugin through Hermes' real discovery path (needs Hermes' own Python; skipped elsewhere).

Copied into a temp HERMES_HOME, enabled in its config.yaml and loaded by the process plugin manager,
as the conformance suite in hermes-agent does. Uses Hermes' real session and gate readers.
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import shutil
from types import SimpleNamespace

import pytest

from conftest import OWNER_ID, PLUGIN_DIR, STRANGER_ID

plugins = pytest.importorskip("hermes_cli.plugins", reason="Hermes is not importable from this Python")
PLUGIN = "agent-islands-factory"


@pytest.fixture
def hermes_home(tmp_path, monkeypatch, factory):
    import hermes_yaml as yaml

    home = tmp_path / "hermes-home"
    shutil.copytree(PLUGIN_DIR, home / "plugins" / PLUGIN, ignore=shutil.ignore_patterns("tests", "__pycache__"))
    config = {"plugins": {"enabled": [PLUGIN],
                          "entries": {PLUGIN: {"settings": {"identity_links": {f"telegram:{OWNER_ID}": "owner"}}}}}}
    (home / "config.yaml").write_text(yaml.safe_dump(config), encoding="utf-8")
    bundled = tmp_path / "no-bundled-plugins"
    bundled.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("HERMES_BUNDLED_PLUGINS", str(bundled))
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", f"{OWNER_ID},{STRANGER_ID}")
    for name in ("HERMES_SESSION_PLATFORM", "HERMES_SESSION_SOURCE", "HERMES_SESSION_ACTOR_ID",
                 "HERMES_SESSION_MESSAGE_ID", "HERMES_SESSION_CHAT_ID", "HERMES_CRON_SESSION"):
        monkeypatch.delenv(name, raising=False)
    plugins._reset_plugin_managers_for_tests()
    plugins.discover_plugins()
    yield plugins.get_plugin_manager()
    plugins._reset_plugin_managers_for_tests()


def test_loads_enabled_without_error(hermes_home):
    [row] = [p for p in hermes_home.list_plugins() if p["name"] == PLUGIN]
    assert row["enabled"] is True and not row.get("error"), row


def test_commands_register_and_builtin_status_is_untouched(hermes_home):
    from hermes_cli.commands import resolve_command

    commands = plugins.get_plugin_commands()
    assert {"jobs", "cancel", "artifacts"} <= set(commands)
    assert resolve_command("status") is not None and "status" not in commands


def _project_list_in(bind=None, delegated=False):
    """project_list through Hermes' dispatch, in a fresh context that binds what a turn would."""
    from agent.delegation_context import delegated_child_context
    from gateway.session_context import set_session_vars
    from tools import calls

    def run():
        if bind is not None:
            set_session_vars(**bind)
        if delegated:
            with delegated_child_context():
                return calls.handle_function_call("project_list", {}, task_id="t1", session_id="s1",
                                                  tool_call_id="c1")
        return calls.handle_function_call("project_list", {}, task_id="t1", session_id="s1", tool_call_id="c1")

    return json.loads(contextvars.copy_context().run(run))


# What tui_gateway.server._set_session_context binds for a "hermes chat -Q -q" session (source "oneshot").
ONESHOT_TURN = {"source": "oneshot", "session_key": "k1", "session_id": "s1", "cron_session": ""}


def test_tool_answers_through_hermes_dispatch(hermes_home, factory):
    out = _project_list_in(ONESHOT_TURN)
    assert out["projects"][0]["id"] == "factory-demo"
    assert factory.token not in json.dumps(out)


def test_tool_refuses_without_a_bound_local_turn(hermes_home, factory, monkeypatch):
    monkeypatch.setenv("HERMES_SESSION_SOURCE", "cli")  # the process environment never counts
    assert _project_list_in()["error"]["code"] == "not_linked"
    assert _project_list_in({"cron_session": "1"})["error"]["code"] == "not_linked"
    assert _project_list_in(ONESHOT_TURN, delegated=True)["error"]["code"] == "not_linked"
    assert factory.requests == []


def test_command_identity_comes_from_the_gateway_source(hermes_home, factory):
    from gateway.config import Platform
    from gateway.session import SessionSource
    from hermes_cli.plugin_command_dispatch import invoke_plugin_command

    handler = plugins.get_plugin_command_handler("jobs")
    owner = SessionSource(platform=Platform.TELEGRAM, chat_id=OWNER_ID, user_id=OWNER_ID, message_id="3")
    stranger = SessionSource(platform=Platform.TELEGRAM, chat_id=STRANGER_ID, user_id=STRANGER_ID, message_id="4")
    assert invoke_plugin_command(handler, "", platform="telegram", source=owner, session_id="s",
                                 session_key="k") == "There are no factory jobs yet."
    assert invoke_plugin_command(handler, OWNER_ID, platform="telegram", source=stranger, session_id="s",
                                 session_key="k") == "This account is not linked to the factory."
    assert [r["path"] for r in factory.requests] == ["/v1/jobs"]


def test_telegram_factory_wires_a_real_ptb_handler(hermes_home):
    telegram_ext = pytest.importorskip("telegram.ext")
    [(factory, name)] = hermes_home.get_platform_handler_factories("telegram")
    app = telegram_ext.ApplicationBuilder().token("0:test").build()
    adapter = SimpleNamespace(config=SimpleNamespace(home_channel=None))

    async def wire():
        factory(app, adapter)
        await asyncio.sleep(0)

    asyncio.run(wire())
    [handler] = app.handlers[0]
    assert isinstance(handler, telegram_ext.MessageHandler)
    assert handler.filters.pattern.match("/status JOB-12")
    assert not handler.filters.pattern.match("/status")
