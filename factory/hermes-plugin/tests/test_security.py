"""Token handling, local-only factory URL, redirects, and no shell anywhere in the plugin."""
import asyncio
import json
import logging
import re
from types import SimpleNamespace

from conftest import OWNER_ID, PLUGIN_DIR

CREATE = {"project_id": "factory-demo", "title": "Add sum", "prompt": "Add sum(a, b) with a test"}


def test_token_is_sent_as_header_and_never_shown(ctx, factory, hermes, plugin, caplog):
    caplog.set_level(logging.DEBUG)
    hermes.cli_turn()
    outputs = [ctx.tools[name]["handler"](args, task_id="t") for name, args in (
        ("project_list", {}), ("job_create", CREATE), ("job_get", {"job_id": "JOB-1"}),
        ("job_get", {"job_id": "JOB-404"}), ("artifact_list", {"job_id": "JOB-1"}))]
    source = SimpleNamespace(user_id=OWNER_ID, chat_id=OWNER_ID, message_id="1")
    outputs += [ctx.commands[n]["handler"](a, platform="telegram", source=source)
                for n, a in (("jobs", ""), ("artifacts", "JOB-1"), ("cancel", "JOB-1"))]
    factory.notifications = [{"id": 1, "job_id": "JOB-1", "state": "cancelled", "artifact_count": 0}]
    sent = []

    async def send(chat_id, text):
        sent.append(text)
        return True

    asyncio.run(plugin.outbox.Outbox(ctx.state, send, lambda: "9001").deliver_once())
    assert all(r["headers"]["Authorization"] == f"Bearer {factory.token}" for r in factory.requests)
    everything = "\n".join(outputs + sent + [caplog.text, json.dumps(ctx.state.data)])
    assert factory.token not in everything


def test_wrong_token_is_reported_without_echoing_it(ctx, factory, hermes, tmp_path, monkeypatch):
    bad = tmp_path / "bad-token"
    bad.write_text("not-the-token-value")
    monkeypatch.setenv("AI_FACTORY_TOKEN_FILE", str(bad))
    hermes.cli_turn()
    result = ctx.tools["project_list"]["handler"]({}, task_id="t")
    assert json.loads(result)["error"]["code"] == "unauthorized"
    assert "not-the-token-value" not in result and factory.token not in result


def test_token_is_read_on_every_call(ctx, factory, hermes, tmp_path, monkeypatch):
    hermes.cli_turn()
    missing = tmp_path / "absent"
    monkeypatch.setenv("AI_FACTORY_TOKEN_FILE", str(missing))
    assert json.loads(ctx.tools["project_list"]["handler"]({}))["error"]["code"] == "token_missing"
    missing.write_text(factory.token)
    assert "projects" in json.loads(ctx.tools["project_list"]["handler"]({}))


def test_non_local_factory_url_is_refused_before_sending_the_token(ctx, hermes, monkeypatch):
    hermes.cli_turn()
    for url in ("http://example.com:8787", "https://127.0.0.1:8787", "http://127.0.0.1.example.com"):
        monkeypatch.setenv("AI_FACTORY_URL", url)
        assert json.loads(ctx.tools["project_list"]["handler"]({}))["error"]["code"] == "bad_factory_url"


def test_redirects_are_not_followed(ctx, factory, hermes):
    hermes.cli_turn()
    factory.redirect_paths.add("/v1/projects")
    assert json.loads(ctx.tools["project_list"]["handler"]({}))["error"]["code"] == "redirect_refused"
    assert [r["path"] for r in factory.requests] == ["/v1/projects"]


SHELL = re.compile(r"\b(subprocess|os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|pty|shlex|"
                   r"create_subprocess_\w+|commands\.getoutput)\b")


def test_plugin_source_has_no_shell():
    sources = sorted(p for p in PLUGIN_DIR.glob("*.py"))
    assert sources, "plugin modules not found"
    hits = [f"{p.name}:{n}" for p in sources for n, line in enumerate(p.read_text().splitlines(), 1)
            if SHELL.search(line)]
    assert hits == []


def test_no_shell_check_catches_a_shell_call(tmp_path):
    sample = "import subprocess\nsubprocess.run(['ls'])\n"
    assert SHELL.search(sample)
