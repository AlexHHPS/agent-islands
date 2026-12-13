"""Who a tool call acts for: the owner only on a local client's bound session, never by default."""
import json

import pytest

from conftest import OWNER_ID

CREATE = {"project_id": "factory-demo", "title": "Add sum", "prompt": "Add sum(a, b) with a test"}


def call(ctx, name, args=None):
    return json.loads(ctx.tools[name]["handler"](args or {}, task_id="t1"))


@pytest.mark.parametrize("source", ["oneshot", "cli", "tui", "gui", "desktop"])
def test_local_client_turns_act_for_the_owner(ctx, factory, hermes, source):
    hermes.cli_turn(source=source)
    assert call(ctx, "job_create", CREATE)["job"]["id"] == "JOB-1"
    assert factory.requests[-1]["body"]["source"] == {
        "channel": "local", "source_message_id": factory.requests[-1]["body"]["source"]["source_message_id"],
        "principal": "owner"}


@pytest.mark.parametrize("bound", [
    {},  # a thread or task that inherited no turn context
    {"HERMES_SESSION_PLATFORM": "", "HERMES_SESSION_SOURCE": "", "HERMES_CRON_SESSION": ""},
    {"HERMES_SESSION_PLATFORM": "", "HERMES_SESSION_SOURCE": "oneshot", "HERMES_CRON_SESSION": "1"},
    {"HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_ACTOR_ID": OWNER_ID},  # a detached chat's turn
    {"HERMES_SESSION_PLATFORM": "api_server", "HERMES_SESSION_SOURCE": "cli"},
    {"HERMES_SESSION_PLATFORM": "discord", "HERMES_SESSION_ACTOR_ID": OWNER_ID},
    {"HERMES_SESSION_SOURCE": "local"},
    {"HERMES_SESSION_SOURCE": "tool"},
    {"HERMES_SESSION_SOURCE": "acp"},
    {"HERMES_SESSION_SOURCE": "kanban"},
])
def test_turns_without_a_local_signal_are_refused(ctx, factory, hermes, bound):
    hermes.vars = bound
    assert call(ctx, "project_list")["error"]["code"] == "not_linked"
    assert call(ctx, "job_create", CREATE)["error"]["code"] == "not_linked"
    assert factory.requests == []


def test_a_delegated_child_of_an_owner_turn_is_refused(ctx, factory, hermes):
    hermes.cli_turn()
    hermes.delegated = True
    assert call(ctx, "job_create", CREATE)["error"]["code"] == "not_linked"
    assert factory.requests == []
